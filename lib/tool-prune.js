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
  // 2026-12-04：默认开。
  // 依据：本地 on 下连续 5 次真实应用（applied ≥ 1）、failed 全空、会话无 corruption；
  // 溯那边也已验证 on 不出问题。1.4.0 的写入位置 bug 已在 1.4.1 修到 agent/turn-stopping。
  // 不想用就配 toolPrune: { mode: 'off' }。
  mode: 'on',
  minTokens: 1500,
  maxResultsPerTurn: 12,
  maxTokensPerTurn: 30000,
  keepTurns: 0,
  // 只切这些工具；写成前缀时匹配 mcp__phone__*。
  // 2026-12-05：加入 read / grep——它们才是最大最冷的一类（本机实测 read 中位 6,328 token）。
  tools: ['bash', 'pwsh', 'web_fetch', 'web_search', 'read', 'grep', 'mcp__phone__screen', 'mcp__phone__collect', 'mcp__phone__scroll'],
  // 按工具覆盖 minTokens：read/grep 门槛 6,000。
  // 依据（2026-12-05 实测本机 23 次 read）：5,559–17,179 全是 /tmp 转储，
  // 4,509 以下才是源码和文档；6,000 正好卡在这条线中间，回放切中 10 条、省 9.5 万 token。
  // 门槛再高到 8,000 就几乎什么都切不到（中位数 6,328）。
  minTokensByTool: { read: 6000, grep: 6000 },
  // 即使名称再像，也永不切这些工具。
  protectedTools: ['write', 'edit', 'present', 'glob', 'todo_write', 'ask_user_question', 'skill'],
  // bash 里这些命令通常是“读证据”，先不切；只切跑脚本/网络/构建类的大输出。
  // 2026-12-06（主人定）：读文件类不再整体保护。依据：我读代码基本走 sed/grep，
  // 而即便结果还在上下文里，下一轮也会重新读盘上的文件——留着不构成记忆，只占窗口。
  // 本会话实测：sed/grep 类 >=800 token 的结果 101 条 / 160k token，全被这条保护挡着没切。
  fileReadCommands: ['sed', 'cat', 'head', 'tail', 'grep', 'rg', 'awk'],
  // 读文件类的门槛：3,000（比普通 bash 1,500 高，比 read 6,000 低）。
  bashFileReadMinTokens: 3000,
  protectedCommands: ['find', 'ls', 'git diff', 'git show', 'npm test', 'pnpm test', 'node --test'],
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
  // YAML 的空值（null）、空串和布尔值都不能当 0 用，否则门槛会反转。
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 合并配置，数组按用户值覆盖；不改变默认对象。
 *  非对象输入按空配置处理；空数组表示“这一类都不切”，不能回退成默认值。
 */
function positiveNumberOr(value, fallback) {
  const n = numberOr(value, fallback)
  return n > 0 ? n : fallback
}

function ratioOr(value, fallback) {
  return Math.min(1, Math.max(0, numberOr(value, fallback)))
}

export function resolveToolPruneConfig(config = {}) {
  const source = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  // 2026-12-06 修：兜底原来写死 'off'，把 TOOL_PRUNE_DEFAULTS.mode='on' 变成死代码，
  // 更新日志宣称的"默认开"从未生效。改为跟随默认对象；未知/拼错的 mode 仍按 off（见下）。
  const rawMode = String(source.mode ?? TOOL_PRUNE_DEFAULTS.mode).trim()
  return {
    ...TOOL_PRUNE_DEFAULTS,
    ...source,
    // 未知/大小写不符的 mode 一律按 off，绝不因为拼错而意外打开写入。
    mode: rawMode === 'shadow' || rawMode === 'on' ? rawMode : 'off',
    minTokens: positiveNumberOr(source.minTokens, TOOL_PRUNE_DEFAULTS.minTokens),
    minTokensByTool: { ...TOOL_PRUNE_DEFAULTS.minTokensByTool, ...(source.minTokensByTool ?? {}) },
    maxResultsPerTurn: positiveNumberOr(source.maxResultsPerTurn, TOOL_PRUNE_DEFAULTS.maxResultsPerTurn),
    maxTokensPerTurn: positiveNumberOr(source.maxTokensPerTurn, TOOL_PRUNE_DEFAULTS.maxTokensPerTurn),
    bashQueryMinTokens: positiveNumberOr(source.bashQueryMinTokens, TOOL_PRUNE_DEFAULTS.bashQueryMinTokens),
    staleScreenMinTokens: positiveNumberOr(source.staleScreenMinTokens, TOOL_PRUNE_DEFAULTS.staleScreenMinTokens),
    minSaved: Math.max(0, numberOr(source.minSaved, TOOL_PRUNE_DEFAULTS.minSaved)),
    minSavedRatio: ratioOr(source.minSavedRatio, TOOL_PRUNE_DEFAULTS.minSavedRatio),
    minPrefixShare: ratioOr(source.minPrefixShare, TOOL_PRUNE_DEFAULTS.minPrefixShare),
    tools: Array.isArray(source.tools) ? [...source.tools] : [...TOOL_PRUNE_DEFAULTS.tools],
    protectedTools: Array.isArray(source.protectedTools) ? [...source.protectedTools] : [...TOOL_PRUNE_DEFAULTS.protectedTools],
    fileReadCommands: Array.isArray(source.fileReadCommands) ? [...source.fileReadCommands] : [...TOOL_PRUNE_DEFAULTS.fileReadCommands],
    bashFileReadMinTokens: positiveNumberOr(source.bashFileReadMinTokens, TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens),
    protectedCommands: Array.isArray(source.protectedCommands) ? [...source.protectedCommands] : [...TOOL_PRUNE_DEFAULTS.protectedCommands],
    queryCommands: Array.isArray(source.queryCommands) ? [...source.queryCommands] : [...TOOL_PRUNE_DEFAULTS.queryCommands],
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

/** bash 分类：read（保护）、file（读文件，3,000 起切）、query（查询/脚本，可更早切）、run（其他）。 */
export function classifyBashCommand(command, config = TOOL_PRUNE_DEFAULTS) {
  const resolved = resolveToolPruneConfig(config)
  if (isProtectedCommand(command, resolved.protectedCommands)) return 'read'
  const patterns = resolved.queryCommands.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  const filePatterns = resolved.fileReadCommands.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  let sawFile = false
  for (const segment of commandSegments(command)) {
    // 去掉开头的环境变量赋值和 sudo，再看第一个词。
    const body = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*/, '').replace(/^sudo\s+/, '')
    if (patterns.some((pattern) => body === pattern || body.startsWith(`${pattern} `))) return 'query'
    if (filePatterns.some((pattern) => body === pattern || body.startsWith(`${pattern} `))) sawFile = true
  }
  return sawFile ? 'file' : 'run'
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
    // 旧屏通道也要遵守工具白名单；否则 tools/protectedTools 对它形同虚设。
    if (!isPrunableTool(call.name, resolved)) continue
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

/**
 * 从工具结果之后的 assistant 回复里挑一句「我当时怎么说的」，给替换行当注解。
 *
 * 2026-12-05 主人提的：切完前缀别只写 `[tool]`，要像 H 的卡片那样
 * 指向「我回答主人的那句话」——看到自己的原话，自然就想得起这段是干什么的。
 *
 * 只挑一句，且必须是原文片段，不做改写。挑不到就退回旧格式。
 * @param events - 本回合事件（按 seq 递增）。
 * @param afterSeq - 工具结果的 seq。
 * @param turn - 回合号。
 * @returns `{ seq, quote }` 或 null。
 */
export function replyQuoteAfter(events, afterSeq, turn) {
  const filler = /^(好的|好[，,]|嗯|我来看|让我|先看|马上|正在|收到|稍等|OK|Okay)/i
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    if (Number(event.seq) <= Number(afterSeq)) continue
    if (Number(event.data?.turn) !== Number(turn)) continue
    const text = (event.data?.message?.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => String(block.text ?? ''))
      .join('\n')
    for (const line of text.split('\n')) {
      const t = line.replace(/^[#>*\-\s]+/, '').trim()
      if (t.length < 8) continue
      if (filler.test(t)) continue
      return { seq: Number(event.seq), quote: t.length > 36 ? `${t.slice(0, 35)}…` : t }
    }
  }
  return null
}

/** 一条结果被切成替换行后的文本。有「我当时的原话」就写成箭头指向它。 */
export function digestText(candidate) {
  const seq = candidate?.seq ?? 0
  const tool = candidate?.toolName || 'tool'
  const stale = candidate?.reason === 'stale-screen' ? ` · 旧屏，已被 seq ${candidate?.newerSeq ?? 0} 取代` : ''
  if (typeof candidate?.quote === 'string' && candidate.quote !== '') {
    const to = candidate?.answerSeq ? `答 ${candidate.answerSeq}` : '答'
    return `[已切] ${tool} → ${to}「${candidate.quote}」· 原文 seq ${seq}${stale}`
  }
  const status = candidate?.exitCode === 0 ? ' · exit 0' : ''
  const tokens = Math.max(0, Math.round(Number(candidate?.tokens ?? 0)))
  return `[tool] ${tool} · ok${status} · seq ${seq} · 输出 ${tokens} tokens，已裁${stale}`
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
  const saved = Math.max(0, numberOr(coverage.savedTotal, 0))
  const tail = Math.max(0, numberOr(coverage.tailTokens, 0))
  const prefixShare = Math.min(1, Math.max(0, numberOr(coverage.prefixShare, 0)))
  const minSaved = Math.max(0, numberOr(resolved.minSaved, TOOL_PRUNE_DEFAULTS.minSaved))
  const minSavedRatio = Math.min(1, Math.max(0, numberOr(resolved.minSavedRatio, TOOL_PRUNE_DEFAULTS.minSavedRatio)))
  const minPrefixShare = Math.min(1, Math.max(0, numberOr(resolved.minPrefixShare, TOOL_PRUNE_DEFAULTS.minPrefixShare)))
  if (saved < minSaved) return false
  if (tail > 0 && saved < minSavedRatio * tail) return false
  if (prefixShare < minPrefixShare) return false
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
    const companion = event.data?.meta?.['dsh-go/companion-result']
    // cancelled / unknown 不是成功；null 也不能被 Number(null) === 0 蒙混过去。
    if (companion?.result === 'cancelled' || companion?.result === 'unknown') continue
    const rawExit = companion?.exitCode
    let exitCode
    if (rawExit === null || rawExit === undefined || rawExit === '' || typeof rawExit === 'boolean') {
      exitCode = undefined
    } else {
      exitCode = Number(rawExit)
      if (!Number.isFinite(exitCode)) exitCode = undefined
    }
    if (exitCode !== undefined && exitCode !== 0) continue
    // 2026-12-06 修：保护规则原来只对 bash 生效，pwsh（Windows 桌面端的 shell）完全裸奔——
    // 测试输出/diff 被切、无退出码也切。把 bash 的门槛与命令分类同样套到 pwsh 上。
    const isShell = call.name === 'bash' || call.name === 'pwsh'
    if (isShell && exitCode === undefined) continue
    const commandClass = isShell ? classifyBashCommand(call.command, resolved) : undefined
    if (commandClass === 'read') continue
    const text = contentText(message)
    if (text.trim() === '') continue
    const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
    const perTool = resolved.minTokensByTool?.[call.name]
    const minTokens = numberOr(perTool, 0) > 0
      ? perTool
      : (commandClass === 'query'
        ? numberOr(resolved.bashQueryMinTokens, TOOL_PRUNE_DEFAULTS.bashQueryMinTokens)
        : commandClass === 'file'
          ? numberOr(resolved.bashFileReadMinTokens, TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens)
          : numberOr(resolved.minTokens, TOOL_PRUNE_DEFAULTS.minTokens))
    if (tokens < minTokens) continue
    const reply = replyQuoteAfter(events, event.seq, targetTurn)
    const digest = digestText({
      seq: event.seq,
      toolName: call.name,
      exitCode,
      tokens,
      ...(reply === null ? {} : { quote: reply.quote, answerSeq: reply.seq }),
    })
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
