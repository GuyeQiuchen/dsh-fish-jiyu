// 改这个包之前先读 docs/ORIENTATION.md（取向、四个不变量、什么情况该推翻）。边界见 docs/scope.md。
/**
 * dsh-fish-jiyu —— 线性投影压缩引擎。
 *
 * 引擎与编译器都在本包：`lib/engine/`（触发、保留区、事务、surface）与
 * `lib/compiler/`（条目渲染、词元、噪声、检查点）。内核最初搬自 dsh-compaction-vcc
 * （MIT），0.4.29 起由本包接管维护；不依赖任何外部压缩内核。
 *
 * 投影规则（lib/linear.js）：
 *   - 最近几块：原文逐条保留；
 *   - 中段：每块一行事实（时间、你的话、动过什么、收尾、seq 区间）；
 *   - 远段：每块只剩关键词，外加一条「关键词 → seq」索引，供 search/recall 取回。
 * 旧检查点一律折成指针，避免上一次的检查点正文被原样重复（雪球的根）。
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { unknownTypesOf } from './lib/blocks.js'
import {
  assignBlocks, projectRegion, buildIndexLine, resultDigest, stripReminders, sessionAlert, unknownAlert,
  DEFAULT_FAR_SHARE, DEFAULT_FACT_CAP, DEFAULT_KEYWORD_CAP,
} from './lib/engine/api.js'
// —— 决策报告（可删）：写一份 last-report.json，供 jiyu_inspect 读。
import { makeReport, writeReport } from './lib/report.js'
// —— 操作账本：只记本次压缩里做了什么，不继承、不判断重要性。
import { collectOperationLedger, prependEntry } from './lib/operation-ledger.js'
import { buildDialoguePool, generateCard, normalizeConfig, extractCard, estimateTokens as estimateHandoffTokens } from './lib/handoff.js'
// —— 回合收尾工具小切（默认 off；shadow 只算不写）。
import { applyPrunings, resolveToolPruneConfig, selectTurnPrunings, toolPruneGainOk } from './lib/tool-prune.js'
// —— 暂缓模块（可删）：工具入口在 tool.js；这里只用状态判断。
import { isHeld, holdState } from './lib/hold.js'
// —— 搬运诊断：模块被执行时留个时间戳，用来区分「没被加载」和「加载了但没激活」。
// 写到本包目录，不用管运行时的家目录在哪。
function markAlive(text) {
  try {
    writeFileSync(path.join(import.meta.dirname, 'loaded.txt'), text, 'utf8')
  } catch {
    /* 写不了就算了 */
  }
}
markAlive(new Date().toISOString())

// —— 引擎与编译器的加载诊断：失败时先落盘再照常抛，
// 免得界面上只显示「没激活」，而磁盘上没有任何线索。
function recordLoadError(what, error) {
  try {
    // 和报告同口径：设了 DSH_HOME 就写到 DSH_HOME 下，否则 ~/.dsh。
    const home = String(process.env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
    const dir = path.join(home, 'fish-jiyu')
    mkdirSync(dir, { recursive: true })
    const text = `[${new Date().toISOString()}] ${what}\n${String(error?.stack ?? error)}\n`
    writeFileSync(path.join(dir, 'load-error.txt'), text, 'utf8')
  } catch {
    /* 连诊断都写不进去就算了 */
  }
}

// 2026-11-25 修（溯报的 bug）：这两行原来是静态 import。ES 模块的静态 import
// 在模块体执行之前求值，所以只要引擎或编译器的依赖链断一环，整个模块直接抛错，
// 上面的 recordLoadError 定义了却永远轮不到调用——插件页只显示「未运行」，
// load-error.txt 不存在，零信息（溯为此耗了大半天）。
// 改成动态 import 并显式 throw：吞掉异常会让引擎静默不激活，比崩溃更难查。
// 2026-11-27：编译器和引擎都搬进本包（lib/compiler/、lib/engine/），不再有 lib/vcc。
// 两条链各自 try：坏哪条，load-error.txt 就写哪条。
let DefaultEngine
try {
  DefaultEngine = (await import('./lib/engine/base.js')).default
} catch (error) {
  recordLoadError('加载 lib/engine（引擎基类）失败', error)
  throw error
}

let COMPILER
try {
  COMPILER = await import('./lib/compiler/render.js')
} catch (error) {
  recordLoadError('加载 lib/compiler（编译器）失败', error)
  throw error
}

/** 词元估算：条目渲染与预算都走这一个尺子。 */
const { estimateEntryTokens: estimateTokens } = await import('./lib/compiler/tokens.js')

/** 检查点里写的后端名，验收时认这个。 */
const PROVIDER = 'dsh-fish-jiyu'
const MODEL = 'jiyu-v1'

/** 最近几块永远保原文，留给「刚才那段话」。 */
const DEFAULT_NEAR_BLOCKS = 3
/** 中段一行事实的最大字符数。 */
const DEFAULT_MID_MAX = 140
/** 远段每块最多几个关键词。 */
const DEFAULT_FAR_WORDS = 6
/** 检查点总量上限的兜底值（引擎自己没给时用）。 */
const DEFAULT_CAP = 65536
/** 近段逐条渲染的放宽尺度：比条目渲染的默认尺度宽，近段更接近原话。 */
const NEAR_TEXT_TOKENS = 2048
const NEAR_USER_TOKENS = 4096
/** 投影至少要压掉一成，否则不如直接交基类的结果。 */
const SHRINK_KEEP = 0.85
/** 读不到 thresholdRatio 时按这个算（2026-12-01 起包默认 0.5）。 */
const DEFAULT_THRESHOLD = 0.5
/** 目标取触发线的这一份：压完落在线下，才不会一压再压。 */
const TARGET_SHARE = 0.5

/**
 * 把比例夹在 (0, 1] 之间：配置写歪了也不能让目标变成负数或无穷。
 * @param value - 原始比例。
 * @returns 可用的比例。
 */
function clampRatio(value) {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_THRESHOLD
  return value > 1 ? 1 : value
}

/**
 * 按 seq 取一条会话事件，兼容新版访问器与旧的 events 数组。
 * @param session - 会话对象。
 * @param seq - 事件序号。
 * @returns 事件对象或 undefined。
 */
function eventAt(session, seq) {
  if (session === null || session === undefined) return undefined
  if (typeof session.eventAt === 'function') {
    const event = session.eventAt(seq)
    return event === null ? undefined : event
  }
  const events = session.events
  if (!Array.isArray(events)) return undefined
  return events.find?.((item) => item?.seq === seq)
}

/** 消息 → 纯文本，兼容字符串和文本块数组。 */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text !== 'string') continue
    // 2026-11-24 为什么用白名单：一段真实窗口里 reasoning 占 assistant 文本的 88%，
    // 折进检查点等于每轮把上一批思维过程再喂回来——那正是「做做做」这类循环的燃料。
    // 白名单比黑名单多一层保障：以后宿主新增什么类型，默认不进上下文。
    // 代价是未知类型会被静默丢掉，所以另一路用 unknownTypesOf 记账、由调用方上报。
    if (String(block.type ?? '') !== 'text') continue
    parts.push(block.text)
  }
  return parts.join('\n')
}


/**
 * 把待压区段的节点整理成块划分的输入。
 * @param prepared - 引擎基类传来的已计价快照。
 * @returns `{ seq, role, text, time, tool }[]`。
 */
/**
 * 扫一遍工具结果，记两套索引：
 *   - `byCall`：调用 id → 结果摘要，给块的「结果」用；
 *   - `byResult`：结果 seq → `{ digest, error }`，给近段的工具行补一句结果。
 * 结果原文不进上下文，摘要最长几十字，其余按 seq 取回。
 * @param prepared - 已计价快照。
 * @returns `{ byCall, byResult }`。
 */
function collectToolDigests(prepared) {
  const byCall = new Map()
  const byResult = new Map()
  for (const seq of prepared.shadowedSeqs) {
    let event
    try {
      event = eventAt(prepared.session, seq)
    } catch {
      continue
    }
    const type = String(event?.type ?? '')
    if (!type.includes('tool') || !type.includes('result')) continue
    const message = event?.data?.message ?? event?.data
    const digest = resultDigest(textOf(message))
    if (digest === '') continue
    const callId = String(message?.toolCallId ?? message?.source?.callId ?? '')
    const error =
      message?.isError === true ||
      /(error|fail|exception|traceback|denied|not found|错误|失败|异常)/i.test(digest)
    if (callId !== '') byCall.set(callId, digest)
    byResult.set(Number(seq), { digest, error })
  }
  return { byCall, byResult }
}

/**
 * 近段的工具行补一句结果：只补失败的那种（成功与否正文里通常说了），
 * 这样「当时为什么没成」不用再翻日志也能看见。
 * @param entries - 编译出来的条目。
 * @param byResult - 结果 seq → `{ digest, error }`。
 * @returns 新条目数组。
 */
function enrichNearEntries(entries, byResult) {
  if (byResult.size === 0) return entries
  return entries.map((entry) => {
    if (entry.kind !== 'tool') return entry
    const match = /->\s*result\s+(\d+)/.exec(String(entry.text ?? ''))
    if (match === null) return entry
    const info = byResult.get(Number(match[1]))
    if (info === undefined || !info.error) return entry
    return { ...entry, text: `${entry.text} · 结果 ${info.digest}` }
  })
}

function collectNodes(prepared, digests = new Map(), unknown = null) {
  const out = []
  for (const seq of prepared.shadowedSeqs) {
    let event
    try {
      event = eventAt(prepared.session, seq)
    } catch {
      continue
    }
    if (event === undefined || event === null) continue
    const type = String(event?.type ?? '')
    const source = event?.data?.source ?? event?.source
    const kind = String(source?.kind ?? '')
    // 只有 source.kind === 'user' 才是人真正打的字；time-context、runtime-context、
    // skill-catalog、tool-jobs、compact-checkpoint 这些是注入的，不当话题块。
    const isUser = type.includes('user') && kind === 'user'
    // 旧检查点：正文默认不进投影（会被 pointerize 折成指针），但里面的 HANDOFF 卡片要捞出来，
    // 否则上一次注入的卡片永远读不到，C3 降级就不存在。
    if (kind === 'compact-checkpoint') {
      let card = ''
      try {
        card = extractCard(textOf(prepared.session.deriveEventMessage(event)))
      } catch {
        card = ''
      }
      if (card !== '') {
        out.push({ seq: Number(seq), role: 'other', text: card, time: event?.time })
        continue
      }
    }
    const isAssistant = type.includes('assistant')
    let text = ''
    if (isUser || isAssistant) {
      try {
        const message = prepared.session.deriveEventMessage(event)
        unknownTypesOf(message, unknown ?? undefined)
        text = textOf(message)
      } catch {
        text = ''
      }
    }
    out.push({
      seq: Number(seq),
      role: isUser ? 'user' : isAssistant ? 'assistant' : 'other',
      text,
      time: event?.time,
      tool: type === 'tool/call' || type === 'tool-call'
        ? String(event?.data?.name ?? event?.data?.toolName ?? event?.data?.tool?.name ?? '')
        : '',
      note: type === 'tool/call' || type === 'tool-call'
        ? digests.get(String(event?.data?.callId ?? event?.data?.id ?? '')) ?? ''
        : '',
    })
  }
  return out
}

/**
 * 待压区段 → 编译器节点 `{ seq, message }`。
 * @param prepared - 已计价快照。
 * @returns 节点数组（按 seq 升序）。
 */
function collectCompileNodes(prepared) {
  const out = []
  for (const seq of prepared.shadowedSeqs) {
    const event = eventAt(prepared.session, Number(seq))
    if (event === undefined || event === null) {
      throw new Error(`surface seq ${seq} has no matching session event (corrupt surface)`)
    }
    let message = null
    try {
      message = prepared.session.deriveEventMessage(event)
    } catch {
      message = null
    }
    out.push({ seq: Number(seq), message, sourceKind: String(event?.data?.source?.kind ?? ''), turn: Number(event?.data?.turn ?? 0) })
  }
  return out
}

/**
 * 检查点总量上限：先问引擎自己的解析（基类会返回 checkpointCap），再退回配置，最后用默认。
 * @param engine - 引擎实例。
 * @param prepared - 已计价快照。
 * @returns cap（编译器 token）。
 */
function resolveCap(engine, prepared) {
  const inherited = Number(engine?.effectiveMaxTokens?.(prepared?.shadowedTokenCount) ?? 0)
  if (Number.isFinite(inherited) && inherited > 0) return inherited
  const configured = Number(engine?.config?.checkpointCap ?? 0)
  if (Number.isFinite(configured) && configured > 0) return configured
  return DEFAULT_CAP
}

/**
 * 从已计价快照里取会话 id；拿不到就空串（报告退回全局那份，不按会话分）。
 * @param prepared - 已计价快照。
 * @returns 会话 id。
 */
function sessionIdOf(prepared) {
  const session = prepared?.session
  const id = session?.id ?? session?.sessionId ?? prepared?.sessionId ?? ''
  return String(id ?? '')
}

/** 小切日志：shadow/on 都追加，永不改会话。 */
function toolPruneLogPath() {
  const home = String(process.env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
  const dir = path.join(home, 'fish-jiyu')
  mkdirSync(dir, { recursive: true })
  return path.join(dir, 'tool-prune-shadow.jsonl')
}

function appendToolPruneLog(row) {
  try {
    appendFileSync(toolPruneLogPath(), `${JSON.stringify(row)}\n`, 'utf8')
  } catch {
    /* 日志写不进去不能影响主流程 */
  }
}

/** 用宿主 token meter 算 prefix/tail，拿不到就返回 0。 */
function pruneCoverage(engine, session, selected) {
  const first = selected[0]?.seq
  if (first === undefined) return { prefixTokens: 0, tailTokens: 0, prefixShare: 0 }
  let measurement
  try {
    measurement = engine.ctx.tokenMeter.measure(session)
  } catch {
    return { prefixTokens: 0, tailTokens: 0, prefixShare: 0 }
  }
  const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : []
  const startIdx = nodes.findIndex((node) => Number(node?.seq) === Number(first))
  if (startIdx < 0) return { prefixTokens: 0, tailTokens: 0, prefixShare: 0 }
  let prefixTokens = 0
  let tailTokens = 0
  for (let index = 0; index < nodes.length; index += 1) {
    const tokens = Number(nodes[index]?.tokens ?? 0)
    if (index < startIdx) prefixTokens += tokens
    else tailTokens += tokens
  }
  return {
    prefixTokens,
    tailTokens,
    prefixShare: prefixTokens + tailTokens > 0 ? prefixTokens / (prefixTokens + tailTokens) : 0,
  }
}

export class FishLinearEngine extends DefaultEngine {
  /** 设置面板另开一节，别和 vcc、fold 抢同一个键。 */
  static SETTINGS_NAMESPACE = 'compaction-jiyu'

  constructor(ctx, config = {}) {
    super(ctx, config)
    // 小切是附加功能：任何配置/监听失败都退回 off，绝不能连累鲫鱼启动。
    this.toolPruneConfig = { mode: 'off' }
    this._toolPruneTurnStart = new Map()
    try {
      this.toolPruneConfig = resolveToolPruneConfig(config?.toolPrune ?? {})
      this._installToolPrune(ctx)
    } catch (error) {
      this.toolPruneConfig = { mode: 'off' }
      try {
        console.warn(`compaction-jiyu: tool prune disabled: ${String(error?.message ?? error)}`)
      } catch {
        /* 没有 stderr 也不能挂 */
      }
    }
  }

  /**
   * 回合收尾时的小切入口。默认 off；shadow 只计算并写日志，on 才改 surface。
   * 必须挂在 agent/turn-stopping（turn 仍打开）而不是 turn/end：turn/end 之后追加
   * tool/result 替换行会被会话格式校验判为 outside an open turn，整段会话损坏。
   */
  _installToolPrune(ctx) {
    const mode = String(this.toolPruneConfig.mode ?? 'off')
    if (mode !== 'shadow' && mode !== 'on') return
    ctx.effect(() => {
      const rememberTurnStart = ctx.on('session/event', (session, event) => {
        try {
          const id = String(session?.id ?? '')
          if (id === '') return
          if (event?.type === 'turn/start') {
            this._toolPruneTurnStart.set(id, event.seq)
            return
          }
          // turn 以 error/abort 结束时不会再触发 turn-stopping，必须在这里清掉。
          if (event?.type === 'turn/end') this._toolPruneTurnStart.delete(id)
        } catch {
          /* 记不下来最多这一轮不切 */
        }
      })
      // 必须在 turn 关闭前写替换行：turn/end 之后追加 tool/result 会被格式校验判为
      // “outside an open turn”，整段会话损坏。agent/turn-stopping 是宿主的回合收尾钩子，
      // 此时 turn 仍打开，替换行合法；它也不再需要 whenIdle / runMaintenance。
      const pruneAtTurnStop = ctx.on('agent/turn-stopping', (payload) => {
        try {
          const agent = payload?.agent
          const session = agent?.session
          const turn = Number(payload?.turn)
          if (session === undefined || session === null || !Number.isInteger(turn)) return
          const id = String(session.id ?? '')
          if (id === '') return
          // 同一个 turn 可能因为 turn-stopping 期间收到新输入而再次触发；
          // 不在 turn 号上提前去重。已经替换过的 seq 已不在 surface，collect 会自然排除，
          // 第二次只处理后半段新增的结果。turnStart 留到 turn/end 再清。
          const fromSeq = this._toolPruneTurnStart.get(id)
          const lastSeq = Number(session.seq ?? 0)
          const toSeq = lastSeq > 0 ? lastSeq - 1 : undefined
          this._runToolPruneTurn(session, turn, { fromSeq, toSeq })
        } catch (error) {
          try {
            console.warn(`compaction-jiyu: tool prune skipped: ${String(error?.message ?? error)}`)
          } catch {
            /* 日志不可用也不能挂 */
          }
        }
      })
      return () => {
        try { rememberTurnStart?.() } catch { /* 已释放 */ }
        try { pruneAtTurnStop?.() } catch { /* 已释放 */ }
      }
    })
  }

  /** 执行一回合的小切（shadow 只写日志，on 才替换）。 */
  _runToolPruneTurn(session, turn, range = undefined) {
    const mode = String(this.toolPruneConfig.mode ?? 'off')
    if (mode !== 'shadow' && mode !== 'on') return
    const result = selectTurnPrunings(session, turn, this.toolPruneConfig, range)
    const coverage = pruneCoverage(this, session, result.selected)
    const gainOk = result.selected.length > 0 && toolPruneGainOk({
      savedTotal: result.savedTotal,
      tailTokens: coverage.tailTokens,
      prefixShare: coverage.prefixShare,
    }, this.toolPruneConfig)
    const row = {
      at: new Date().toISOString(),
      session: String(session?.id ?? ''),
      turn,
      mode,
      candidates: result.candidates.length,
      selected: result.selected.length,
      savedTokens: result.savedTotal,
      gainOk,
      ...coverage,
      seqs: result.selected.map((item) => item.seq),
      tools: result.selected.map((item) => item.toolName),
    }
    if (mode === 'on' && gainOk) {
      const applied = applyPrunings(session, result.selected)
      row.applied = applied.pruned.length
      row.failed = applied.failed
      row.savedTokens = applied.savedTokens
    } else if (mode === 'on' && result.selected.length > 0) {
      row.skipped = 'gain'
    }
    appendToolPruneLog(row)
  }

  /**
   * 压力触发的自动压缩可以被暂缓（这就是那一次否决权）；溢出触发的不拦，那是救命。
   * 暂缓状态由 tool.js 那个独立入口写入。
   * @param agent - 压缩上下文。
   * @param trigger - `pressure` 或 `context-overflow`。
   * @param signal - 取消信号。
   * @returns 压缩结果；暂缓中返回 null。
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (trigger === 'pressure' && isHeld()) {
      const state = holdState()
      try {
        console.warn(
          `compaction-jiyu: 自动压缩暂缓中，还剩 ${state.remainMinutes} 分钟${state.reason === '' ? '' : `（${state.reason}）`}`,
        )
      } catch {
        /* 没有 stderr 也不能影响判断 */
      }
      return null
    }
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * 投影一次压缩。
   *
   * 触发与通道来自基类（事务、surface 协议）；条目由本包编译器按放宽的尺度
   * 重新编，所以近段拿到的是接近原话的行，而不是被默认尺度截过一遍的产物。
   *
   * @param prepared - 已计价的选择快照。
   * @param agent - 签名位（本引擎不派模型调用）。
   * @param signal - 取消信号。
   * @returns 检查点条目、统计、后端来源。
   */
  async compile(prepared, agent, signal) {
    const base = await super.compile(prepared, agent, signal)
    const result = { ...base, provider: PROVIDER, model: MODEL }
    // 2026-11-27：删掉 `typeof compileNodes !== 'function'` 的跳过分支——render.js 是
    // 静态 `export function compileNodes`，这条永远是 false，留着只会让「跳过压缩」
    // 看起来像一种可能的运行状态（审查 A10）。
    const compileNodes = COMPILER.compileNodes
    try {
      signal?.throwIfAborted()
      const cap = resolveCap(this, prepared)
      const digests = collectToolDigests(prepared)
      const nodes = collectCompileNodes(prepared)
      // 未知块类型单独记账：白名单把这些块挡在上下文外，但必须让它可见。
      const unknownTypes = new Map()
      const blocks = assignBlocks(collectNodes(prepared, digests.byCall, unknownTypes))
      if (nodes.length === 0 || blocks.length === 0) {
        return { ...result, linear: { skipped: 'empty-region' } }
      }
      // 近段按放宽尺度逐条编：这样投影的输入是「更接近原话」的行。
      const budget = {
        textTokens: Math.max(Number(this.config?.textTokens ?? 0), NEAR_TEXT_TOKENS),
        userTextTokens: Math.max(Number(this.config?.userTextTokens ?? 0), NEAR_USER_TOKENS),
        toolCallTokens: Number(this.config?.toolCallTokens ?? 0) || 128,
        toolResultExcerptTokens: Number(this.config?.toolResultExcerptTokens ?? 0),
      }
      const generous = compileNodes(nodes, { ...this.config, maxTokens: cap }, budget)
      const baseTokens = Number(base?.stats?.tokens ?? 0)
      const generousTokens = Number(generous?.stats?.tokens ?? 0)
      // target = 这次压缩想压到多少个 token（投影的预算上限）。
      //
      // 基准用「上限 × 阈值」，不是「窗口 × 阈值」——这两个数不同源，别混：
      //   要不要压   base.js:273  thresholdTokens = contextWindow × thresholdRatio
      //              本机 1M × 0.5 = 500k，超了才触发压缩
      //   压到多小   本行        triggerTokens   = checkpointCap × thresholdRatio
      //              本机 393,216 × 0.5 = 196,608，再乘 TARGET_SHARE 得 target 98,304
      // 默认配置 cap == 窗口时两者等价；本机 cap(393,216) < 窗口(1M)，
      // 所以 target 比「按窗口算」小（98,304 而非约 25 万）→ 压得更紧，不是 bug。
      //
      // 为什么挂在阈值而不是上限上：上限的一半可能还高于触发线，压完仍在线上面，
      // 会反复压。取阈值的一半，压完才落回线下。
      const threshold = clampRatio(Number(this.config?.thresholdRatio ?? DEFAULT_THRESHOLD))
      const triggerTokens = cap * threshold
      const targetTokens = Math.max(
        1024,
        Math.floor(
          Math.min(triggerTokens * TARGET_SHARE, Math.max(generousTokens, baseTokens) * SHRINK_KEEP),
        ),
      )
      const projected = projectRegion({
        entries: enrichNearEntries(generous.entries ?? [], digests.byResult),
        blocks,
        targetTokens,
        estimate: estimateTokens,
        nearBlocks: DEFAULT_NEAR_BLOCKS,
        midMax: DEFAULT_MID_MAX,
        farWords: DEFAULT_FAR_WORDS,
        // 远段上限（0.4.16）可配；engine 固定 plan，nearShare 已弃用。
        farShare: Number(this.config?.farShare ?? DEFAULT_FAR_SHARE),
        // 单行成本封顶（0.4.21）：中段事实行 60 token、远段关键词行 24 token。
        // 实测同一预算下原文块 46→69，取回率不变。0 = 不裁。
        factCap: Number(this.config?.factCap ?? DEFAULT_FACT_CAP),
        keywordCap: Number(this.config?.keywordCap ?? DEFAULT_KEYWORD_CAP),
      })
      // —— 操作账本：只记本次压缩窗口里的文件/命令/失败/产物。
      // 不读旧账本、不继承、不判断重要性；没有工具调用就是空串。
      const ledger = collectOperationLedger(prepared)
      const ledgerText = ledger.text
      // —— 会话体量提醒：过 6 万条就顶一行，平时不占字。
      // 2026-11-24 为什么放在压缩时：体积没有天花板，真正的墙是日志解析与内存，
      // 而这个信号不会自己冒出来——每次压缩是唯一稳定能看到 seqTo 的时刻。
      const maxSeq = nodes.reduce((m, node) => Math.max(m, Number(node?.seq ?? 0)), 0)
      const alertText = sessionAlert(maxSeq) + unknownAlert(unknownTypes)
      // 顺序：提醒先进，账本再进，所以账本永远在最前。
      const withAlert = prependEntry(projected.entries, alertText, maxSeq, 'alert')
      const entries = prependEntry(withAlert, ledgerText, Number(prepared?.shadowedSeqs?.[0] ?? 0), 'ledger')
      const ledgerTokens = ledgerText === '' ? 0 : estimateTokens(ledgerText)
      const alertTokens = alertText === '' ? 0 : estimateTokens(alertText)
      // —— 边界 handoff（默认 off）：把本次被压区间的对话交给模型挑摘录，塞进新 checkpoint 末尾。
      // 实测（30 次真实压缩，29 次）区间第一条就是上一次的 checkpoint，所以"被压区间"≈"上次留下的近段"。
      // 只挑不改（每条必须是原文子串）；任何失败都退回"无 H"，不让压缩失败。
      const handoffConfig = normalizeConfig(this.config?.handoff ?? {})
      let handoffInfo = { status: 'skipped', reason: 'off' }
      let entriesFinal = entries
      let handoffTokens = 0
      if (handoffConfig.mode !== 'off') {
        try {
          const pool = buildDialoguePool(collectCompileNodes(prepared))
          const ctx = this.ctx
          const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
          const shadowed = Array.isArray(prepared?.shadowedSeqs) ? prepared.shadowedSeqs : []
          const out = await generateCard({
            pool,
            fromSeq: Number(shadowed[0] ?? 0),
            toSeq: Number(shadowed[shadowed.length - 1] ?? 0),
            targetTokens,
            config: this.config?.handoff ?? {},
            llm,
            provider: String(this.config?.handoff?.provider ?? ''),
            model: String(this.config?.handoff?.model ?? ''),
            signal,
          })
          handoffInfo = { status: out.status, reason: out.reason ?? '', tokens: out.tokens ?? 0, dropped: out.dropped ?? 0, truncated: out.truncated === true }
          // 诊断：失败时留一段模型原样输出（≤200 字），shadow 阶段靠它定位。
          if (typeof out.raw === 'string' && out.raw !== '') handoffInfo.raw = out.raw
          // 2026-12-05：no-picks 两次都拿不到正文，加三项诊断看是"没想完"还是"没说话"。
          if (typeof out.elapsedMs === 'number') handoffInfo.elapsedMs = out.elapsedMs
          if (typeof out.outChars === 'number') handoffInfo.outChars = out.outChars
          if (out.aborted === true) handoffInfo.aborted = true
          if (typeof out.stop === 'string' && out.stop !== '') handoffInfo.stop = out.stop
          // 2026-12-05（审查 C1）：光看 status 分不清卡在预算还是池子，也看不到卡片质量。
          handoffInfo.mode = handoffConfig.mode
          handoffInfo.poolLines = pool.length
          if (typeof out.message === 'string' && out.message !== '') handoffInfo.message = out.message
          if (typeof out.picks === 'number') handoffInfo.picks = out.picks
          if (typeof out.rows === 'number') handoffInfo.rows = out.rows
          // shadow 不注入，但要把卡片正文留一份，否则"有没有出卡"之外什么都评不了。
          if (handoffConfig.mode === 'shadow' && out.status === 'generated' && out.text !== '') {
            handoffInfo.preview = String(out.text).slice(0, 500)
          }
          if (out.status === 'generated' && out.text !== '') {
            handoffTokens = estimateHandoffTokens(out.text)
            if (handoffConfig.mode === 'on') {
              // 内容对应的是区间最新边界，seq 就该用最新那条；原来挂最旧的，统计会偏。
              const anchorSeq = Number(shadowed[shadowed.length - 1] ?? shadowed[0] ?? 0)
              entriesFinal = [...entries, { seq: anchorSeq, kind: 'handoff', text: out.text }]
            }
          }
        } catch (error) {
          handoffInfo = { status: 'error', reason: String(error?.message ?? error).slice(0, 120) }
        }
      }
      const after = projected.stats.tokens + ledgerTokens + alertTokens + (handoffConfig.mode === 'on' ? handoffTokens : 0)
      // 压不掉还不如不压：交给父类结果，别硬投影出一个更大的检查点。
      if (baseTokens > 0 && after >= baseTokens * 0.98) {
        return { ...result, linear: { skipped: 'not-smaller', baseTokens, generousTokens, after } }
      }
      // 留一份决策报告给 jiyu_inspect 读：每块落在哪一档、为什么。
      // 顺带记下这次盖住的 seq 范围，被折掉的原文按区间回原始日志取。
      const seqs = projected.entries.map((entry) => Number(entry?.seq)).filter((n) => Number.isFinite(n) && n > 0)
      writeReport(
        makeReport({
          session: sessionIdOf(prepared),
          provider: PROVIDER,
          cap,
          target: targetTokens,
          before: baseTokens,
          after,
          stats: projected.stats,
          // 四档之外的两块，单独记账：报告才能自己证明「四档 + 账本 + 提醒 = 压后」。
          ledgerTokens,
          alertTokens,
          // base.compile() 的返回里没有 shadowedRange（它由事务在提交后补上），
          // 所以这里用 prepared 上的真实值，别写一个恒 null 的字段。
          shadowed: {
            start: Number(prepared?.shadowedSeqs?.[0] ?? 0),
            end: Number(prepared?.shadowedSeqs?.[prepared?.shadowedSeqs?.length - 1] ?? 0),
            tokens: Number(prepared?.shadowedTokenCount ?? 0),
          },
          // 不用展开：条目上万时 Math.min(...seqs) 会爆调用栈
          // 2026-11-22 实测约 13 万条抛 RangeError，且会被 compile() 的 catch 吞掉，
          // 表现为「投影静默跳过」——没有任何报错，只是这一次没压。
          // 验：node -e "Math.min(...new Array(130000).fill(1))" 会抛，reduce 不会
          seqFrom: seqs.length ? seqs.reduce((a, b) => (a < b ? a : b)) : 0,
          seqTo: seqs.length ? seqs.reduce((a, b) => (a > b ? a : b)) : 0,
          sessionEvents: maxSeq,
          blockTypes: Object.fromEntries(unknownTypes),
          ledger: ledger.rows.length === 0 ? null : ledger,
          handoff: handoffInfo,
          // 旧字段保留为 null，兼容读 constraints 的旧读者。
          constraints: null,
          constraintTokens: 0,
        }),
      )
      return {
        ...result,
        entries: entriesFinal,
        capped: after > cap,
        stats: { ...base.stats, ...generous.stats, tokens: after, entries: entries.length },
        linear: {
          baseTokens,
          generousTokens,
          after,
          cap,
          targetTokens,
          blocks: blocks.length,
          near: projected.stats.near,
          mid: projected.stats.mid,
          far: projected.stats.far,
          indexWords: projected.stats.indexWords,
          ledger: ledger.rows.length,
          ledgerFiles: ledger.stats.files,
          ledgerCommands: ledger.stats.commands,
          ledgerFailures: ledger.stats.failures,
          ledgerArtifacts: ledger.stats.artifacts,
          ledgerTokens,
          alert: alertText !== '',
        },
      }
    } catch (error) {
      // 投影失败不能连累压缩本身：退回基类的原样结果。
      try {
        console.warn(`compaction-jiyu: projection skipped: ${String(error?.message ?? error)}`)
      } catch {
        /* 没 stderr 也不能挂 */
      }
      return result
    }
  }
}

/** 供离线测试直接引用（不经过宿主）。 */
export {
  assignBlocks,
  projectRegion,
  buildIndexLine,
  collectNodes,
  collectToolDigests,
  enrichNearEntries,
  estimateTokens,
  collectCompileNodes,
  resolveCap,
}

/**
 * 插件级 Config：宿主拿它校验 entry 里那段 config。
 * 之前只给了类的 static Config，模块没导出——loader 读不到 schema 就跳过整条 entry，
 * 表现成「开关是开的、引擎没激活」。这条必须留在模块顶层。
 */
export const Config = FishLinearEngine.Config

export default FishLinearEngine
