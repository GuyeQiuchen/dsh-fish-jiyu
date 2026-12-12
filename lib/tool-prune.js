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
  // 2026-12-11（主人定）：新策略（event）下小切单独走一套——按**整回合合计**判定：
  // 一回合里除"我的回答"和"快照"之外的内容加起来过门槛就整刀切，失败不看体积一律切。
  // 默认 false：只有在 strategy === 'event'（或显式 eventMode: true）时才启用，
  // legacy 行为一字不动。
  eventMode: false,
  // 2026-12-11（主人定）：event 模式下不再按工具白名单挑，改成"每回合按体积一刀切"——
  // 这一回合里成功的那批内容**合计**到这个 token 数，就整刀全切（小片段也一起切）；
  // 合计不到就不切。失败无论大小都切。
  eventModeMinTokens: 2000,
  // 同一回合其余被切结果留下的占位行样式（2026-12-11 主人定：可配）。
  // 支持 {seq} {tool} {action}；默认『QAQ』（原默认『〃』太像两点、不好看）。
  placeholder: '『QAQ』',
  // off | shadow | on。2026-12-10（主人定）：对外只有 on / off 两档；
  // shadow（只算不写，看"本来会切哪些"）仅供测试与诊断，面板与文档都不暴露它，
  // 别再把它加回面板或当成用户可选项。
  //
  // 2026-12-04：默认开。
  // 依据：本地 on 下连续 5 次真实应用（applied ≥ 1）、failed 全空、会话无 corruption；
  // 溯那边也已验证 on 不出问题。1.4.0 的写入位置 bug 已在 1.4.1 修到 agent/turn-stopping。
  // 不想用就配 toolPrune: { mode: 'off' }。
  mode: 'on',
  minTokens: 1500,
  // 每回合最多切几条：只对 legacy 生效。event 模式是"整回合一刀"，
  // 多少条都换（2026-12-11 主人定：几条小片段加起来过门槛就得一起斩）。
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
  // 2026-12-10（照溯的本机补丁同步）：允许「没有退出码」的 shell 结果参与裁剪。
  // 本地子进程路径（dsh-subprocess-local）不写 meta['dsh-go/companion-result']，
  // 于是 exitCode 恒为 undefined，pwsh/bash 全被下面 `isShell && exitCode === undefined` 挡住。
  // 打开后：仅在 isError !== true 时放行；非零退出码仍然拒绝。
  // 本机实测（197 个会话日志）：无退出码的结果 74 条，中位 21 token、最大 1,955，
  // 过 1,500 门槛的只有 1 条——所以这个开关影响很小，默认关。
  allowMissingExit: false,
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
    // 显式 eventMode 优先；否则跟着策略走（strategy: 'event' 才启用）。
    eventMode: source.eventMode === true || (source.eventMode !== false && String(source.strategy ?? '') === 'event'),
    eventModeMinTokens: positiveNumberOr(source.eventModeMinTokens, TOOL_PRUNE_DEFAULTS.eventModeMinTokens),
    placeholder: String(source.placeholder ?? TOOL_PRUNE_DEFAULTS.placeholder),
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
    allowMissingExit: source.allowMissingExit === true,
    protectedCommands: Array.isArray(source.protectedCommands) ? [...source.protectedCommands] : [...TOOL_PRUNE_DEFAULTS.protectedCommands],
    queryCommands: Array.isArray(source.queryCommands) ? [...source.queryCommands] : [...TOOL_PRUNE_DEFAULTS.queryCommands],
  }
}

const EVENT_MODE_PROTECTED_TOOLS = new Set(['ask_user_question'])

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
    if (hasRichContent(message)) continue
    const text = contentText(message)
    if (text.trim() === '') { diag.emptyText += 1; continue }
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
function replyQuoteFromEvent(event, turn) {
  if (event?.type !== 'assistant/message') return null
  if (Number(event.data?.turn) !== Number(turn)) return null
  const filler = /^(好的|好[，,]|嗯|我来看|让我|先看|马上|正在|收到|稍等|OK|Okay)/i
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
  return null
}

/**
 * 这次工具调用在干什么（写给人看的那一格）。
 * 主人 2026-12-11 定的口径：改代码就写「改代码」，看网页就写「看网页」，按类型写。
 * @param toolName - 工具名。
 * @param command - shell 命令（bash/pwsh 才有）。
 * @returns 类型短语。
 */
export function classifyToolAction(toolName, command = '') {
  const name = String(toolName ?? '')
  const cmd = String(command ?? '')
  if (/^(write|edit|apply_patch|multi_edit|notebook_edit)$/.test(name)) return '改代码'
  if (/^(web_fetch|web_search)$/.test(name)) return '看网页'
  if (/^(read|grep|glob)$/.test(name)) return '读文件'
  if (name.startsWith('mcp__phone__')) return '看手机'
  if (name === 'todo_write') return '记清单'
  if (name === 'present') return '交付文件'
  if (name === 'bash' || name === 'pwsh') {
    if (/\b(node --test|npm (run )?test|pnpm (run )?test|pytest|jest|vitest)\b/.test(cmd)) return '跑测试'
    if (/\b(git (commit|push|tag|checkout|rebase|reset)|npm (i|install|publish)|pnpm (i|install|publish))\b/.test(cmd)) return '改仓库'
    if (/\b(curl|wget|gh api)\b/.test(cmd)) return '查网络'
    if (/\b(sed|cat|head|tail|less|rg|grep|awk)\b/.test(cmd)) return '读文件'
    if (/\b(npm run build|pnpm build|make|tsc|cargo build)\b/.test(cmd)) return '构建'
    return '跑命令'
  }
  return '跑工具'
}

/** 小切替换行的正文（2026-12-11 主人定的格式）。 */
export function cutLineText(candidate) {
  const seq = Number(candidate?.seq ?? 0)
  const failed = candidate?.failed === true
  const action = String(candidate?.action ?? '跑工具')
  const quote = typeof candidate?.quote === 'string' && candidate.quote !== '' ? ` · 答「${candidate.quote}」` : ''
  if (failed) return `『已切』工具失败${quote} · seq ${seq}`
  return `『已切』工具成功 · ${action}${quote} · seq ${seq}`
}

/**
 * 一回合的一刀切汇总行（2026-12-11 主人定方案 C）：
 * 第一条写「几条、什么命令、落在哪个区间、我当时怎么说的」，其余只留占位。
 * @param input - `{ from, to, okCount, failCount, actions, quote }`。
 * @returns 汇总行文本。
 */
export function cutSummaryText(input) {
  const from = Number(input?.from ?? 0)
  const to = Number(input?.to ?? from)
  const okCount = Number(input?.okCount ?? 0)
  const failCount = Number(input?.failCount ?? 0)
  const counts = []
  if (okCount > 0) counts.push(`成功 ${okCount} 条`)
  if (failCount > 0) counts.push(`失败 ${failCount} 条`)
  const actions = Array.isArray(input?.actions) ? input.actions.filter((a) => String(a ?? '') !== '') : []
  const actionText = actions.length === 0 ? '' : ` · ${actions.slice(0, 3).join('/')}${actions.length > 3 ? ' 等' : ''}`
  const quote = typeof input?.quote === 'string' && input.quote !== '' ? ` · 答「${input.quote}」` : ''
  const range = from === to ? `seq ${from}` : `seq ${from}-${to}`
  return `『已切』${counts.join('/') || '工具'}${actionText}${quote} · ${range}`
}

/**
 * 同一回合其余被切结果留下的占位行（比整行便宜十倍）。
 * 2026-12-11（主人定）：样式可配——`toolPrune.placeholder`，支持 `{seq}` `{tool}` `{action}`，
 * 默认『QAQ』。压缩收集时按模板整体识别并整条丢弃。
 */
export const CUT_PLACEHOLDER = '『QAQ』'
const CUT_PLACEHOLDER_RE_CACHE = new Map()

function cutPlaceholderRegex(template) {
  const cached = CUT_PLACEHOLDER_RE_CACHE.get(template)
  if (cached !== undefined) return cached
  const source = template
    .split(/(\{seq\}|\{tool\}|\{action\})/g)
    .map((part) => {
      if (part === '{seq}') return '\\d+'
      if (part === '{tool}') return '\\S+'
      if (part === '{action}') return '.+?'
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('')
  const re = new RegExp(`^${source}$`)
  if (CUT_PLACEHOLDER_RE_CACHE.size >= 32) CUT_PLACEHOLDER_RE_CACHE.delete(CUT_PLACEHOLDER_RE_CACHE.keys().next().value)
  CUT_PLACEHOLDER_RE_CACHE.set(template, re)
  return re
}

/** 占位行正文：把模板里的 {seq} / {tool} / {action} 换成真值。 */
export function placeholderOf(candidate, template = CUT_PLACEHOLDER) {
  const seq = Number(candidate?.seq ?? candidate?.event?.seq ?? 0)
  const tool = String(candidate?.toolName ?? candidate?.call?.name ?? 'tool')
  const action = String(candidate?.action ?? '')
  return String(template ?? CUT_PLACEHOLDER)
    .replace(/\{seq\}/g, String(seq))
    .replace(/\{tool\}/g, tool)
    .replace(/\{action\}/g, action)
}

/** 一行是不是占位行：按模板整体匹配，支持只有 `{seq}` 这类无字面前缀的配置。 */
export function isCutPlaceholder(text, template = CUT_PLACEHOLDER) {
  const value = String(text ?? '').trim()
  const tpl = String(template ?? CUT_PLACEHOLDER)
  if (value === '' || tpl === '') return false
  if (value === tpl) return true
  // 默认『QAQ』和纯字面量模板走字符串快路径，不编译/不跑正则。
  if (!tpl.includes('{')) {
    if (!value.includes('\n')) return value === tpl
    return value.split('\n').some((line) => line.trim() === tpl)
  }
  const re = cutPlaceholderRegex(tpl)
  // 编译后的工具结果可能带 `[tool]\n` 前缀；占位符本身始终是独立一行。
  return value.split('\n').some((line) => re.test(line.trim()))
}


export function replyQuoteAfter(events, afterSeq, turn) {
  for (const event of events) {
    if (Number(event?.seq) <= Number(afterSeq)) continue
    const reply = replyQuoteFromEvent(event, turn)
    if (reply !== null) return reply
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
/**
 * 上一次采集的诊断：为什么收到/没收到候选。
 * 只在日志里用（tool-prune-shadow.jsonl 的 diag 字段），不影响返回值。
 * 2026-12-11 加：小切连续两轮 candidates=0，靠它定位是"没扫到"还是"被规则挡掉"。
 */
export const lastCollectDiag = {}

export function collectTurnToolResults(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  const fromSeq = Number.isInteger(range?.fromSeq) ? range.fromSeq : null
  const toSeq = Number.isInteger(range?.toSeq) ? range.toSeq : null
  const hasRange = fromSeq !== null && toSeq !== null && fromSeq <= toSeq && typeof session?.eventAt === 'function'
  let events = []
  if (hasRange) {
    // 只扫本回合：不随整个会话日志增长。
    for (let seq = fromSeq; seq <= toSeq; seq += 1) {
      const event = session.eventAt(seq)
      if (event !== undefined && event !== null) events.push(event)
    }
  }
  // 2026-12-11 修：本机宿主不暴露 session.events / snapshotEvents()，
  // sessionEvents() 直接返回空——于是"拿不到 turnStart 时"整轮扫不到东西，
  // 小切连续两天 candidates 恒 0（日志里 scanned=0 就是这条）。
  // surface.nodes 一定在，而且就是当前窗口里的 seq：按它逐条 eventAt 取回。
  if (!hasRange && events.length === 0) {
    const nodes = session?.surface?.nodes
    if (Array.isArray(nodes) && typeof session?.eventAt === 'function') {
      const seqs = nodes
        .map((node) => Number(typeof node === 'number' ? node : node?.seq))
        .filter((seq) => Number.isInteger(seq))
        .sort((a, b) => a - b)
      for (const seq of seqs) {
        const event = session.eventAt(seq)
        if (event !== undefined && event !== null) events.push(event)
      }
    }
  }
  if (!hasRange && events.length === 0) events = sessionEvents(session)
  const byId = callInfo(events)
  const targetTurn = Number(turn)
  const surface = Array.isArray(session?.surface?.nodes)
    ? new Set(session.surface.nodes
      .map((node) => Number(typeof node === 'number' ? node : node?.seq))
      .filter((seq) => Number.isInteger(seq)))
    : null
  const candidates = []
  const diag = { scanned: events.length, inTurn: 0, noCall: 0, offSurface: 0, rich: 0, emptyText: 0, stayed: 0, surface: surface === null ? 'none' : surface.size, turn: targetTurn }
  for (const event of events) {
    if (event?.type !== 'tool/result') continue
    if (Number(event.data?.turn) !== targetTurn) continue
    diag.inTurn += 1
    if (surface !== null && !surface.has(event.seq)) { diag.offSurface += 1; continue }
    const message = event.data?.message
    const callId = String(message?.toolCallId ?? '')
    const call = byId.get(callId)
    if (call === undefined) { diag.noCall += 1; continue }
    const eventMode = resolved.eventMode === true
    // 2026-12-11（主人定）：event 模式下一刀切——不再按工具白名单挑，按体积和成败：
    //   成功且 ≥ eventModeMinTokens（默认 2000）→ 切
    //   成功但更小 → 留着
    //   失败（isError 或非零退出码）→ 一律切
    // 也就是说：一回合里除了"我的回答"和"快照/注入"之外，凡是够大的工具内容都不留。
    if (!eventMode && !isPrunableTool(call.name, resolved)) continue
    if (eventMode && EVENT_MODE_PROTECTED_TOOLS.has(call.name)) { diag.protectedTool = (diag.protectedTool ?? 0) + 1; continue }
    if (hasRichContent(message)) { diag.rich += 1; continue }
    const failedResult = message?.isError === true
    if (!eventMode && failedResult) continue
    const companion = event.data?.meta?.['dsh-go/companion-result']
    // 2026-12-11 修：dsh-go 的 companion 现在把每条 bash 都标成 result: 'unknown'，
    // 而这里原来把 'unknown' 当"不是成功"直接跳过——结果小切连续两天 candidates 恒 0。
    // 'unknown' 只表示"没判成功/失败"，不是失败：成败改由 isError / exitCode 判断。
    // 只有 'cancelled'（被取消，没有可信输出）才跳过。
    if (companion?.result === 'cancelled') continue
    const rawExit = companion?.exitCode
    let exitCode
    if (rawExit === null || rawExit === undefined || rawExit === '' || typeof rawExit === 'boolean') {
      exitCode = undefined
    } else {
      exitCode = Number(rawExit)
      if (!Number.isFinite(exitCode)) exitCode = undefined
    }
    const failedByExit = exitCode !== undefined && exitCode !== 0
    if (!eventMode && failedByExit) continue
    // 2026-12-06 修：保护规则原来只对 bash 生效，pwsh（Windows 桌面端的 shell）完全裸奔——
    // 测试输出/diff 被切、无退出码也切。把 bash 的门槛与命令分类同样套到 pwsh 上。
    const isShell = call.name === 'bash' || call.name === 'pwsh'
    // 2026-12-10：没退出码时按配置决定。失败仍然被上面的 isError 判断挡掉。
    if (!eventMode && isShell && exitCode === undefined && resolved.allowMissingExit !== true) continue
    const commandClass = isShell ? classifyBashCommand(call.command, resolved) : undefined
    if (!eventMode && commandClass === 'read') continue
    const text = contentText(message)
    if (text.trim() === '') continue
    // 2026-12-11 修（评审抓到的重入 bug）：上一批切完写回的『已切』汇总行/占位行
    // 也是 tool/result 形状，turn-stopping 二次触发时会被当成新结果再切一遍——
    // 结果是把上一批的汇总抹成占位、条数也算错（"5 条"里 2 条是它自己）。
    if (text.trim().startsWith('『已切』') || isCutPlaceholder(text, resolved.placeholder)) {
      diag.alreadyCut = (diag.alreadyCut ?? 0) + 1
      continue
    }
    const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
    if (eventMode) {
      // 2026-12-11（主人定）：门槛按「一整回合」算，不是单条结果。
      // 一回合里除"我的回答"和"快照"之外的内容加起来超过 eventModeMinTokens → 全切，
      // 哪怕每条都只有几十几百 token，也一起斩。
      // 失败（isError / 非零退出码）不看体积，一律切。
      candidates.push({
        event, callId, call, exitCode, commandClass, tokens,
        failed: failedResult || failedByExit,
        action: classifyToolAction(call.name, call.command),
        text,
      })
      continue
    }
    const perTool = resolved.minTokensByTool?.[call.name]
    const minTokens = numberOr(perTool, 0) > 0
      ? perTool
      : (commandClass === 'query'
        ? numberOr(resolved.bashQueryMinTokens, TOOL_PRUNE_DEFAULTS.bashQueryMinTokens)
        : commandClass === 'file'
          ? numberOr(resolved.bashFileReadMinTokens, TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens)
          : numberOr(resolved.minTokens, TOOL_PRUNE_DEFAULTS.minTokens))
    if (tokens < minTokens) continue
    candidates.push({ event, callId, call, exitCode, commandClass, tokens })
  }
  for (const key of Object.keys(lastCollectDiag)) delete lastCollectDiag[key]

  // 回合级门槛：这一回合里"成功且非白名单"的内容合计够不够一刀的量。
  if (resolved.eventMode === true) {
    const threshold = Math.max(1, numberOr(resolved.eventModeMinTokens, TOOL_PRUNE_DEFAULTS.eventModeMinTokens))
    const turnTotal = candidates
      .filter((candidate) => candidate.failed !== true)
      .reduce((sum, candidate) => sum + Math.max(1, candidate.tokens), 0)
    if (turnTotal < threshold) {
      // 合计不到门槛：成功的小内容留着（失败的不受影响，照切）。
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        if (candidates[i].failed !== true) candidates.splice(i, 1)
      }
    }
  }
  diag.kept = candidates.length
  Object.assign(lastCollectDiag, diag)

  const out = []
  const emit = (candidate, reply, shape = undefined) => {
    const { event, callId, call, exitCode, commandClass, tokens } = candidate
    if (resolved.eventMode === true) {
      const text = String(candidate.text ?? '')
      const digest = shape?.kind === 'placeholder'
        ? placeholderOf(candidate, resolved.placeholder)
        : shape?.kind === 'summary'
          ? cutSummaryText(shape)
          : cutLineText({
            seq: event.seq,
            failed: candidate.failed === true,
            action: candidate.action ?? classifyToolAction(call.name, call.command),
            ...(reply === null ? {} : { quote: reply.quote }),
          })
      const digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(digest)))
      out.push({
        seq: event.seq,
        turn: targetTurn,
        toolName: call.name,
        callId,
        action: candidate.action,
        failed: candidate.failed === true,
        exitCode: exitCode === undefined ? undefined : Number(exitCode),
        tokens: Math.max(0, Math.ceil(estimateEntryTokens(text))),
        digest,
        digestTokens,
        saved: Math.max(0, Math.ceil(estimateEntryTokens(text)) - digestTokens),
        event,
      })
      return
    }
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

  // 每个工具结果都重新扫一遍后续事件会退化成 O(结果数 × 事件数)。
  // 顺序会话只解析一次回复摘录，再用指针为每个结果找“后面第一条”，整体 O(E + R)。
  const eventsOrdered = events.every((event, i) => i === 0 || Number(events[i - 1]?.seq) <= Number(event?.seq))
  if (eventsOrdered) {
    const replies = []
    for (const event of events) {
      const reply = replyQuoteFromEvent(event, targetTurn)
      if (reply !== null) replies.push(reply)
    }
    let replyIndex = 0
    for (const candidate of candidates) {
      while (replyIndex < replies.length && replies[replyIndex].seq <= candidate.event.seq) replyIndex += 1
      emit(candidate, replies[replyIndex] ?? null)
    }
  } else {
    for (const candidate of candidates) emit(candidate, replyQuoteAfter(events, candidate.event.seq, targetTurn))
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
  const eventMode = resolved.eventMode === true
  for (const candidate of [...candidates].sort((a, b) => b.saved - a.saved || a.seq - b.seq)) {
    // 2026-12-11（主人定）：event 模式是"整回合一刀"，不再按条数设上限——
    // 一回合里够格的多少条都换掉；12 条那种上限只留给 legacy 的挑着切。
    if (!eventMode && selected.length >= maxResults) break
    // event 模式下小切不看"省不省"——它的目的是把结果换成一行『已切』。
    if (!eventMode && candidate.saved <= 0) continue
    // 2026-12-11（主人定）：新策略小切不设上限——超过门槛就有多少切多少，
    // 条数上限和 token 总量上限都只留给 legacy（挑着切才需要刹车）。
    if (!eventMode && savedTotal + candidate.saved > maxTokens) continue
    selected.push(candidate)
    savedTotal += candidate.saved
  }
  selected.sort((a, b) => a.seq - b.seq)
  // 2026-12-11（主人定方案 C）：一刀切之后不逐条留整行——
  // 第一条写成"几条 · 什么命令 · 区间 · 我的答话"，其余压成占位符（默认『QAQ』）。
  if (eventMode && selected.length > 0) {
    const first = selected[0]
    const quote = /答「([^」]*)」/.exec(String(first.digest ?? ''))?.[1] ?? ''
    const actions = [...new Set(selected.map((item) => String(item.action ?? '跑工具')))]
    first.digest = cutSummaryText({
      from: first.seq,
      to: selected[selected.length - 1].seq,
      okCount: selected.filter((item) => item.failed !== true).length,
      failCount: selected.filter((item) => item.failed === true).length,
      actions,
      quote,
    })
    first.digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(first.digest)))
    first.saved = Math.max(0, first.tokens - first.digestTokens)
    for (const item of selected.slice(1)) {
      item.digest = placeholderOf(item, resolved.placeholder)
      item.digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(item.digest)))
      item.saved = Math.max(0, item.tokens - item.digestTokens)
    }
    savedTotal = selected.reduce((sum, item) => sum + item.saved, 0)
  }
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
