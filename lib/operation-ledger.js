/**
 * 操作账本（2026-11-30）。
 *
 * 替代约束区：只记录本次压缩窗口里「实际做了什么」，不判断语义重要性。
 *   - 文件：写过/改过/删过哪些文件；
 *   - 命令：跑过什么，重复只计数；
 *   - 失败：哪些工具结果报错；
 *   - 产物：生成了什么文件。
 *
 * 边界：不调模型、不继承、不读旧账本；没有工具调用就返回空串。
 */
import { resultDigest } from './engine/api.js'

export const MAX_LEDGER_ROWS = 6
export const MAX_LEDGER_CHARS = 360
export const HARD_LEDGER_ROWS = 8
export const HARD_LEDGER_CHARS = 480

const FILE_KEYS = new Set([
  'file_path', 'filePath', 'path', 'target', 'target_path', 'targetPath',
  'output', 'output_path', 'outputPath', 'save_path', 'savePath', 'dest', 'destination',
])
const COMMAND_KEYS = new Set(['command', 'cmd', 'script'])
const ARTIFACT_RE = /\.(?:tgz|tar\.gz|zip|png|jpe?g|webp|gif|pdf)$/i
const WRITE_TOOL_RE = /(write|edit|patch|create|save|delete|remove|apply|present|upload|copy|move|rename)/i
const READ_TOOL_RE = /(read|cat|view|grep|search|glob|find|list)/i
const ERROR_RE = /(error|fail|exception|traceback|denied|not found|错误|失败|异常)/i
const SECRET_RE = /(token|key|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._-]+/gi
const FLAG_SECRET_RE = /(--?(?:token|key|secret|password|api[_-]?key)\s+)\S+/gi

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function textOfContent(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function parseArgs(value) {
  if (value === null || value === undefined) return {}
  if (typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function collectValues(value, keys, out = [], depth = 0) {
  if (depth > 3 || value === null || value === undefined) return out
  if (Array.isArray(value)) {
    for (const item of value) collectValues(item, keys, out, depth + 1)
    return out
  }
  if (typeof value !== 'object') return out
  for (const [key, item] of Object.entries(value)) {
    if (keys.has(key) && typeof item === 'string' && item.trim() !== '') out.push(item.trim())
    else collectValues(item, keys, out, depth + 1)
  }
  return out
}

function shortPath(value) {
  const clean = String(value ?? '').replace(/\\/g, '/').replace(/[\u0000-\u001f]/g, '').trim()
  if (clean === '') return ''
  if (/^https?:\/\//i.test(clean)) return ''
  const parts = clean.split('/').filter(Boolean)
  return clip(parts.slice(-2).join('/'), 72)
}

function sanitizeCommand(value) {
  const first = String(value ?? '').split(/\r?\n/)[0].trim()
  return clip(first.replace(BEARER_RE, '$1***').replace(SECRET_RE, '$1=***').replace(FLAG_SECRET_RE, '$1***'), 80)
}

function sanitizeDigest(value) {
  return clip(String(value ?? '').replace(BEARER_RE, '$1***').replace(SECRET_RE, '$1=***').replace(FLAG_SECRET_RE, '$1***'), 80)
}

function isArtifactPath(value) {
  return ARTIFACT_RE.test(String(value ?? '').replace(/[?#].*$/, ''))
}

function eventLookup(session) {
  if (session === null || session === undefined) return () => undefined
  if (typeof session.eventAt === 'function') {
    return (seq) => {
      const event = session.eventAt(seq)
      return event === null ? undefined : event
    }
  }
  const events = Array.isArray(session.events) ? session.events : []
  const bySeq = new Map()
  for (const event of events) if (Number.isInteger(event?.seq)) bySeq.set(event.seq, event)
  return (seq) => bySeq.get(seq)
}

function eventCall(event) {
  const data = event?.data ?? {}
  const name = String(data.name ?? data.toolName ?? data.tool?.name ?? '')
  const args = parseArgs(data.arguments ?? data.args ?? data.input ?? data.tool?.arguments)
  const callId = String(data.callId ?? data.id ?? data.tool?.callId ?? '')
  return { name, args, callId }
}

function eventResult(event) {
  const data = event?.data ?? {}
  const message = data.message ?? data
  const text = textOfContent(message.content ?? data.content)
  const digest = sanitizeDigest(resultDigest(text))
  const callId = String(message.toolCallId ?? message.source?.callId ?? data.callId ?? data.toolCallId ?? '')
  const zeroFailure = /(?:0\s*(?:fail(?:ed|ures?)?|失败)|fail(?:ed|ures?)?\s*[:=]?\s*0)/i.test(digest)
  const error = message.isError === true || data.isError === true || (ERROR_RE.test(digest) && !zeroFailure)
  return { digest, callId, error }
}

function range(seqs) {
  const list = seqs.filter((seq) => Number.isInteger(seq) && seq > 0).sort((a, b) => a - b)
  if (list.length === 0) return ''
  return list.length === 1 ? `seq ${list[0]}` : `seq ${list[0]}-${list[list.length - 1]}`
}

/**
 * 从一次压缩的待压区抽操作账本。
 * @param prepared - 已计价快照（含 shadowedSeqs / session）。
 * @param options - `{ maxRows, maxChars }`。
 * @returns `{ text, rows, stats, from, to }`；没有可记操作时 text 为空串。
 */
export function collectOperationLedger(prepared, options = {}) {
  const seqs = Array.isArray(prepared?.shadowedSeqs) ? prepared.shadowedSeqs.map(Number) : []
  const maxRows = Math.min(HARD_LEDGER_ROWS, Math.max(1, Number(options.maxRows ?? MAX_LEDGER_ROWS)))
  const maxChars = Math.min(HARD_LEDGER_CHARS, Math.max(80, Number(options.maxChars ?? MAX_LEDGER_CHARS)))
  const eventAt = eventLookup(prepared?.session)
  const calls = []
  const results = []
  for (const seq of seqs) {
    let event
    try {
      event = eventAt(seq)
    } catch {
      continue
    }
    if (event === null || event === undefined) continue
    const type = String(event.type ?? '')
    if (type === 'tool/call' || type === 'tool-call') calls.push({ seq, ...eventCall(event) })
    else if (type === 'tool/result' || type === 'tool-result') results.push({ seq, ...eventResult(event) })
  }

  const byCall = new Map()
  for (const result of results) if (result.callId !== '') byCall.set(result.callId, result)

  const files = new Map()
  const commands = new Map()
  const artifacts = new Map()
  for (const call of calls) {
    const commandValues = collectValues(call.args, COMMAND_KEYS)
    for (const value of commandValues) {
      const command = sanitizeCommand(value)
      if (command === '') continue
      const old = commands.get(command)
      const result = byCall.get(call.callId)
      commands.set(command, {
        command,
        count: (old?.count ?? 0) + 1,
        seq: old?.seq ?? call.seq,
        result: result ?? old?.result ?? null,
      })
    }
    const paths = collectValues(call.args, FILE_KEYS).map(shortPath).filter(Boolean)
    const writes = WRITE_TOOL_RE.test(call.name) && !READ_TOOL_RE.test(call.name)
    for (const file of paths) {
      if (isArtifactPath(file)) {
        if (writes && !artifacts.has(file)) artifacts.set(file, { path: file, seq: call.seq })
        continue
      }
      if (writes || call.name === '') {
        if (!files.has(file)) files.set(file, { path: file, seq: call.seq })
      }
    }
    // present 的产物路径可能没有扩展名，也单独收
    if (/present|upload/i.test(call.name)) {
      for (const file of paths) {
        if (!artifacts.has(file)) artifacts.set(file, { path: file, seq: call.seq })
      }
    }
  }

  const failures = []
  const seenFailure = new Set()
  for (const result of results) {
    if (!result.error || result.digest === '') continue
    const text = clip(result.digest, 80)
    if (seenFailure.has(text)) continue
    seenFailure.add(text)
    failures.push({ text, seq: result.seq })
    if (failures.length >= 2) break
  }

  const rows = []
  for (const failure of failures) rows.push({ kind: 'failure', text: `失败：${failure.text}（seq ${failure.seq}）`, seq: failure.seq })
  for (const artifact of [...artifacts.values()].slice(0, 2)) rows.push({ kind: 'artifact', text: `产物：${artifact.path}（seq ${artifact.seq}）`, seq: artifact.seq })
  if (files.size > 0) {
    const list = [...files.values()]
    const names = list.slice(0, 5).map((item) => item.path).join('、')
    rows.push({
      kind: 'files',
      text: `文件：${names}${list.length > 5 ? ` 等 ${list.length} 个` : ''}（${range(list.map((item) => item.seq))}）`,
      seq: list[0].seq,
    })
  }
  for (const command of commands.values()) {
    const tail = command.result?.digest ? `，最后 ${command.result.digest}` : ''
    rows.push({
      kind: 'command',
      text: `命令：${command.command}${command.count > 1 ? ` ×${command.count}` : ''}${tail}（seq ${command.result?.seq ?? command.seq}）`,
      seq: command.result?.seq ?? command.seq,
    })
  }

  const from = seqs.length > 0 ? seqs.reduce((a, b) => (a < b ? a : b)) : 0
  const to = seqs.length > 0 ? seqs.reduce((a, b) => (a > b ? a : b)) : 0
  if (rows.length === 0) {
    return { text: '', rows: [], stats: { files: 0, commands: 0, failures: 0, artifacts: 0 }, from, to }
  }

  const header = `[本次操作 · ${range(seqs)}]`
  const lines = [header]
  const renderedRows = []
  let chars = header.length
  for (const row of rows) {
    if (renderedRows.length >= maxRows) break
    if (chars + row.text.length + 3 > maxChars) break
    lines.push(`- ${row.text}`)
    renderedRows.push({ kind: row.kind, text: row.text, seq: row.seq })
    chars += row.text.length + 3
  }
  return {
    text: renderedRows.length > 0 ? lines.join('\n') : '',
    rows: renderedRows,
    stats: {
      files: files.size,
      commands: commands.size,
      failures: failures.length,
      artifacts: artifacts.size,
    },
    from,
    to,
  }
}

/** 把一段文本插到检查点最前；空串不插。 */
export function prependEntry(entries, text, seq, kind = 'ledger') {
  if (String(text ?? '') === '') return Array.isArray(entries) ? entries : []
  return [{ seq: Number(seq) || 0, kind, text: String(text) }, ...(Array.isArray(entries) ? entries : [])]
}

/** 把账本插到检查点最前；空串不插。 */
export function prependOperationLedger(entries, text, seq) {
  return prependEntry(entries, text, seq, 'ledger')
}
