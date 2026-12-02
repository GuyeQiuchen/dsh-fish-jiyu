/**
 * 回合后工具输出小切。
 *
 * 只处理刚结束回合里「成功、明确退出码 0、体积大、且工具允许」的 tool/result。
 * 失败、写入/编辑/呈现、未知结果一律保留；原文仍在会话日志，按 seq 回取。
 *
 * 这是鲫鱼引擎内部模块，不注册 ctx.compaction，不写 compaction/summary。
 * mode=off 时完全不动作；shadow 只计算不写；on 才真正替换。
 */
import { estimateEntryTokens } from './compiler/tokens.js'
import { sessionEvents } from './engine/session-compat.js'

export const TOOL_PRUNE_DEFAULTS = {
  mode: 'off',
  minTokens: 1500,
  maxResultsPerTurn: 12,
  maxTokensPerTurn: 30000,
  keepTurns: 0,
  // 只切这些工具；写成前缀时匹配 mcp__phone__*。
  tools: ['bash', 'web_fetch', 'web_search', 'mcp__phone__screen', 'mcp__phone__collect', 'mcp__phone__scroll'],
  // 即使名称再像，也永不切这些工具。
  protectedTools: ['write', 'edit', 'present', 'read', 'grep', 'glob', 'todo_write', 'ask_user_question', 'skill'],
  // bash 里这些命令通常是“读证据”，先不切；只切跑脚本/网络/构建类的大输出。
  protectedCommands: ['sed', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'ls', 'git diff', 'git show', 'npm test', 'pnpm test', 'node --test'],
  minSaved: 800,
  minSavedRatio: 0.35,
  minPrefixShare: 0.5,
  // 旧屏过期通道：当前回合读到了新屏时，更早的屏幕即使不大也可切。
  staleScreens: false,
  staleScreenMinTokens: 200,
  // bash 按“在干什么”分：查询/脚本输出可以比普通大输出更早切。
  bashQueryMinTokens: 1500,
  queryCommands: ['node', 'python3', 'python', 'gh', 'curl', 'wget', 'npm view', 'npm info', 'pnpm view'],
}

const PROTECTED_PREFIXES = ['mem_', 'schedule_', 'job_', 'chat_', 'subagent']

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 合并配置，数组按用户值覆盖；不改变默认对象。 */
export function resolveToolPruneConfig(config = {}) {
  return {
    ...TOOL_PRUNE_DEFAULTS,
    ...config,
    tools: Array.isArray(config.tools) && config.tools.length > 0 ? [...config.tools] : [...TOOL_PRUNE_DEFAULTS.tools],
    protectedTools: Array.isArray(config.protectedTools) && config.protectedTools.length > 0 ? [...config.protectedTools] : [...TOOL_PRUNE_DEFAULTS.protectedTools],
    protectedCommands: Array.isArray(config.protectedCommands) && config.protectedCommands.length > 0 ? [...config.protectedCommands] : [...TOOL_PRUNE_DEFAULTS.protectedCommands],
    queryCommands: Array.isArray(config.queryCommands) && config.queryCommands.length > 0 ? [...config.queryCommands] : [...TOOL_PRUNE_DEFAULTS.queryCommands],
  }
}

function matchesTool(name, patterns) {
  const value = String(name ?? '')
  return patterns.some((pattern) => {
    const p = String(pattern ?? '')
    return p.endsWith('*') ? value.startsWith(p.slice(0, -1)) : value === p
  })
}

/** 工具名是否允许小切。 */
export function isPrunableTool(name, config = TOOL_PRUNE_DEFAULTS) {
  const value = String(name ?? '')
  if (value === '') return false
  const resolved = resolveToolPruneConfig(config)
  if (matchesTool(value, resolved.protectedTools)) return false
  if (PROTECTED_PREFIXES.some((prefix) => value.startsWith(prefix))) return false
  return matchesTool(value, resolved.tools)
}

function contentText(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/** 带图/附件/音频的结果一律不切；摘要只保留文本会把这些块丢掉。 */
function hasRichContent(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.some((block) => block?.type !== undefined && block.type !== 'text')
}

function commandOf(argumentsText) {
  try {
    const parsed = JSON.parse(String(argumentsText ?? ''))
    return typeof parsed?.command === 'string' ? parsed.command : ''
  } catch {
    return ''
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isProtectedCommand(command, patterns) {
  const body = String(command ?? '').trim()
  if (body === '') return false
  return patterns.some((pattern) => {
    const p = String(pattern ?? '')
    if (p === '') return false
    if (p.includes(' ')) return body.includes(p)
    try {
      return new RegExp(`(^|[\\s;&|])${escapeRegExp(p)}(?=\\s|$)`).test(body)
    } catch {
      return body.includes(p)
    }
  })
}

/** 工具名是否属于“读手机屏幕”这一类。 */
const PHONE_READ_TOOLS = new Set(['mcp__phone__screen', 'mcp__phone__scroll', 'mcp__phone__collect'])

/** 把 bash 命令按连接符拆成段，便于判断“这一段在干什么”。 */
function commandSegments(command) {
  return String(command ?? '')
    .split(/&&|\|\||;|\n/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

/** bash 分类：read（读证据，保护）、query（查询/脚本，可更早切）、run（其他）。 */
export function classifyBashCommand(command, config = TOOL_PRUNE_DEFAULTS) {
  const resolved = resolveToolPruneConfig(config)
  if (isProtectedCommand(command, resolved.protectedCommands)) return 'read'
  const patterns = resolved.queryCommands.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  for (const segment of commandSegments(command)) {
    // 去掉开头的环境变量赋值和 sudo，再看第一个词。
    const body = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*/, '').replace(/^sudo\s+/, '')
    if (patterns.some((pattern) => body === pattern || body.startsWith(`${pattern} `))) return 'query'
  }
  return 'run'
}

/**
 * 收集“旧屏”：当前回合读到新屏后，更早的 screen/scroll/collect 结果即使不大也可切。
 * 只在当前回合确实有手机读屏结果时触发，避免每轮扫全日志。
 */
export function collectStaleScreenResults(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  if (resolved.staleScreens !== true) return []
  const targetTurn = Number(turn)
  if (!Number.isInteger(targetTurn)) return []
  const all = sessionEvents(session)
  const byId = callInfo(all)
  const surface = Array.isArray(session?.surface?.nodes) ? new Set(session.surface.nodes) : null
  const reads = []
  let currentTurnHasRead = false
  for (const event of all) {
    if (event?.type !== 'tool/result') continue
    const message = event?.data?.message
    const call = byId.get(String(message?.toolCallId ?? ''))
    if (call === undefined || !PHONE_READ_TOOLS.has(call.name)) continue
    if (message?.isError === true) continue
    if (hasRichContent(message)) continue
    const text = contentText(message)
    if (text.trim() === '') continue
    const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
    if (tokens < numberOr(resolved.staleScreenMinTokens, TOOL_PRUNE_DEFAULTS.staleScreenMinTokens)) continue
    if (surface !== null && !surface.has(event.seq)) continue
    reads.push({ seq: event.seq, turn: Number(event?.data?.turn), toolName: call.name, message, tokens, event })
    if (Number(event?.data?.turn) === targetTurn) currentTurnHasRead = true
  }
  if (!currentTurnHasRead || reads.length < 2) return []
  reads.sort((a, b) => a.seq - b.seq)
  const latest = reads.at(-1)
  return reads.filter((item) => item.seq < latest.seq).slice(-24).map((item) => {
    const digest = digestText({ seq: item.seq, toolName: item.toolName, exitCode: 0, tokens: item.tokens, reason: 'stale-screen', newerSeq: latest.seq })
    const digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(digest)))
    return {
      seq: item.seq,
      turn: item.turn,
      toolName: item.toolName,
      callId: '',
      exitCode: undefined,
      tokens: item.tokens,
      digest,
      digestTokens,
      saved: item.tokens - digestTokens,
      event: item.event,
      reason: 'stale-screen',
      newerSeq: latest.seq,
    }
  })
}

function callInfo(events) {
  const byId = new Map()
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    for (const block of event.data?.message?.content ?? []) {
      if (block?.type !== 'tool-call' || typeof block.id !== 'string') continue
      byId.set(block.id, { name: String(block.name ?? ''), arguments: String(block.arguments ?? ''), command: commandOf(block.arguments), seq: event.seq })
    }
  }
  return byId
}

/** 估算一条结果被切成摘要后的节省 token。 */
export function digestText(candidate) {
  const status = candidate?.exitCode === 0 ? ' · exit 0' : ''
  const tokens = Math.max(0, Math.round(Number(candidate?.tokens ?? 0)))
  const stale = candidate?.reason === 'stale-screen' ? ` · 旧屏，已被 seq ${candidate?.newerSeq ?? 0} 取代` : ''
  return `[tool] ${candidate?.toolName || 'tool'} · ok${status} · seq ${candidate?.seq ?? 0} · 输出 ${tokens} tokens，已裁${stale}`
}

/**
 * 收益门槛：省得不够多、或切点太靠前时，整轮不切。
 * 目的是避免“省了 token，但尾巴重算更贵”。
 * @param coverage - savedTotal / tailTokens / prefixShare
 * @param config - 已解析的小切配置
 * @returns 是否允许真正替换
 */
export function toolPruneGainOk(coverage = {}, config = TOOL_PRUNE_DEFAULTS) {
  const resolved = resolveToolPruneConfig(config)
  const saved = Math.max(0, Number(coverage.savedTotal ?? 0))
  const tail = Math.max(0, Number(coverage.tailTokens ?? 0))
  const prefixShare = Number(coverage.prefixShare ?? 0)
  if (saved < Number(resolved.minSaved ?? 0)) return false
  if (tail > 0 && saved < Number(resolved.minSavedRatio ?? 0) * tail) return false
  if (prefixShare < Number(resolved.minPrefixShare ?? 0)) return false
  return true
}

/** 从日志里收集某个回合内可考虑裁的 tool/result。 */
export function collectTurnToolResults(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  const fromSeq = Number.isInteger(range?.fromSeq) ? range.fromSeq : null
  const toSeq = Number.isInteger(range?.toSeq) ? range.toSeq : null
  let events
  if (fromSeq !== null && toSeq !== null && fromSeq <= toSeq && typeof session?.eventAt === 'function') {
    // 只扫本回合：不随整个会话日志增长。
    events = []
    for (let seq = fromSeq; seq <= toSeq; seq += 1) {
      const event = session.eventAt(seq)
      if (event !== undefined && event !== null) events.push(event)
    }
  } else {
    events = sessionEvents(session)
  }
  const byId = callInfo(events)
  const targetTurn = Number(turn)
  const surface = Array.isArray(session?.surface?.nodes) ? new Set(session.surface.nodes) : null
  const out = []
  for (const event of events) {
    if (event?.type !== 'tool/result') continue
    if (Number(event.data?.turn) !== targetTurn) continue
    if (surface !== null && !surface.has(event.seq)) continue
    const message = event.data?.message
    const callId = String(message?.toolCallId ?? '')
    const call = byId.get(callId)
    if (call === undefined) continue
    if (!isPrunableTool(call.name, resolved)) continue
    if (message?.isError === true) continue
    if (hasRichContent(message)) continue
    const exitCode = event.data?.meta?.['dsh-go/companion-result']?.exitCode
    if (exitCode !== undefined && Number(exitCode) !== 0) continue
    if (call.name === 'bash' && exitCode === undefined) continue
    const commandClass = call.name === 'bash' ? classifyBashCommand(call.command, resolved) : undefined
    if (commandClass === 'read') continue
    const text = contentText(message)
    if (text.trim() === '') continue
    const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
    const minTokens = commandClass === 'query'
      ? numberOr(resolved.bashQueryMinTokens, TOOL_PRUNE_DEFAULTS.bashQueryMinTokens)
      : numberOr(resolved.minTokens, TOOL_PRUNE_DEFAULTS.minTokens)
    if (tokens < minTokens) continue
    const digest = digestText({ seq: event.seq, toolName: call.name, exitCode, tokens })
    const digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(digest)))
    out.push({
      seq: event.seq,
      turn: targetTurn,
      toolName: call.name,
      callId,
      ...(commandClass === undefined ? {} : { commandClass }),
      exitCode: exitCode === undefined ? undefined : Number(exitCode),
      tokens,
      digest,
      digestTokens,
      saved: tokens - digestTokens,
      event,
    })
  }
  return out
}

/**
 * 选择本回合要裁的结果。按节省从大到小装预算，再按 seq 升序返回。
 * 只有确实省 token、且每轮预算不超时才选。
 */
export function selectTurnPrunings(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  const candidates = collectTurnToolResults(session, turn, resolved, range)
  const stale = collectStaleScreenResults(session, turn, resolved, range)
  if (stale.length > 0) {
    const seen = new Set(candidates.map((item) => item.seq))
    for (const item of stale) if (!seen.has(item.seq)) { candidates.push(item); seen.add(item.seq) }
  }
  const maxResults = Math.max(1, Math.floor(numberOr(resolved.maxResultsPerTurn, TOOL_PRUNE_DEFAULTS.maxResultsPerTurn)))
  const maxTokens = Math.max(1, Math.floor(numberOr(resolved.maxTokensPerTurn, TOOL_PRUNE_DEFAULTS.maxTokensPerTurn)))
  const selected = []
  let savedTotal = 0
  for (const candidate of [...candidates].sort((a, b) => b.saved - a.saved || a.seq - b.seq)) {
    if (selected.length >= maxResults) break
    if (candidate.saved <= 0) continue
    if (savedTotal + candidate.saved > maxTokens) continue
    selected.push(candidate)
    savedTotal += candidate.saved
  }
  selected.sort((a, b) => a.seq - b.seq)
  return { candidates, selected, savedTotal, maxResults, maxTokens }
}

function appendReplacement(session, candidate) {
  const original = candidate.event
  const message = original.data?.message
  if (message === null || typeof message !== 'object') throw new Error('tool/result has no message')
  if (typeof session?.surface?.nodes?.includes !== 'function' || !session.surface.nodes.includes(candidate.seq)) {
    throw new Error(`seq ${candidate.seq} is not on the current surface`)
  }
  const data = {
    ...original.data,
    message: {
      ...message,
      content: [{ type: 'text', text: candidate.digest }],
    },
  }
  return session.append('tool/result', data, {
    surfaceOp: { op: 'replace', startSeq: candidate.seq, endSeq: candidate.seq },
    sourceEventSeqs: [candidate.seq],
  })
}

/**
 * 执行选中的替换。单条失败只跳过该条，不影响其他替换。
 * @returns `{pruned, failed, savedTokens}`。
 */
export function applyPrunings(session, selected) {
  const pruned = []
  const failed = []
  let savedTokens = 0
  for (const candidate of Array.isArray(selected) ? selected : []) {
    try {
      const replacement = appendReplacement(session, candidate)
      pruned.push({ ...candidate, replacementSeq: replacement.seq })
      savedTokens += candidate.saved
    } catch (error) {
      failed.push({ seq: candidate.seq, reason: String(error?.message ?? error) })
    }
  }
  return { pruned, failed, savedTokens }
}
