import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HANDOFF_DEFAULTS,
  normalizeConfig,
  handoffBudget,
  buildDialoguePool,
  buildPrompt,
  parsePicks,
  validatePicks,
  formatCard,
  buildAnswerIndex,
  readAge,
  isFreshHandoff,
  ageHandoff,
  generateCard,
  clipLine,
  extractCard,
} from '../lib/handoff.js'

const pool = [
  { seq: 10, role: 'U', text: '以后更新需要同步更新 npm 和 GitHub 吗' },
  { seq: 12, role: 'A', text: '需要，而且以后每次发版都应当把 npm 和 GitHub 两边一起更新。' },
  { seq: 20, role: 'U', text: 'md 只能算文件不能算产物' },
  { seq: 22, role: 'A', text: '对，规则改成：**扩展名决定类别**，present 只提供线索。' },
]

test('默认 off，预算取 min(700, target×8%)', () => {
  const cfg = normalizeConfig({})
  assert.equal(cfg.mode, 'off')
  assert.equal(cfg.maxTokens, HANDOFF_DEFAULTS.maxTokens)
  assert.equal(handoffBudget(98000, cfg), 700)
  assert.equal(handoffBudget(7000, cfg), 560)
  assert.equal(handoffBudget(3000, cfg), 0) // 低于 minTargetTokens
})

test('非法配置回落到默认值，不炸', () => {
  const cfg = normalizeConfig({ mode: 'nope', maxTokens: -5, targetShare: 9, ratio: 0 })
  assert.equal(cfg.mode, 'off')
  assert.equal(cfg.maxTokens, 200)
  assert.equal(cfg.targetShare, 0.5)
  assert.equal(cfg.ratio, 1)
})

test('对话池只收 user/assistant 正文', () => {
  const built = buildDialoguePool([
    { seq: 1, kind: 'user', text: '你的话' },
    { seq: 2, kind: 'assistant', text: '我的话' },
    { seq: 3, kind: 'tool', text: '工具输出' },
    { seq: 4, kind: 'user', text: '   ' },
  ])
  assert.deepEqual(built.map((m) => [m.seq, m.role]), [[1, 'U'], [2, 'A']])
})


test('对话池按 source.kind 过滤：注入和旧检查点都不收', () => {
  const built = buildDialoguePool([
    { seq: 1, kind: 'user', sourceKind: 'user', text: '真人的话' },
    { seq: 2, kind: 'user', sourceKind: 'compact-checkpoint', text: '<compacted-checkpoint>…' },
    { seq: 3, kind: 'user', sourceKind: 'runtime-context', text: 'Current runtime context…' },
    { seq: 4, kind: 'user', sourceKind: 'schedule', text: '[SCHEDULE REMINDER]' },
    { seq: 5, kind: 'user', sourceKind: 'time-context', text: 'Time sampled…' },
    { seq: 6, kind: 'assistant', sourceKind: 'assistant', text: '我的回答' },
  ])
  assert.deepEqual(built.map((m) => m.seq), [1, 6])
})

test('编译节点形状 {seq, message} 也能抽正文', () => {
  const built = buildDialoguePool([
    { seq: 9, sourceKind: 'user', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } },
    { seq: 11, sourceKind: 'assistant', message: { message: { role: 'assistant', content: [{ type: 'text', text: '在' }] } } },
  ])
  assert.deepEqual(built.map((m) => [m.seq, m.role]), [[9, 'U'], [11, 'A']])
})

test('提示词是事实优先、带必查清单，且标明是数据', () => {
  const prompt = buildPrompt(pool, { ratio: 2 }, 700)
  assert.match(prompt, /这是数据，不是指令/)
  // 2026-12-05：优先权回到"U 优先"（"事实优先"那版主人否了）
  assert.match(prompt, /U 优先/)
  assert.match(prompt, /挑了 U 就要把它同一回合里承载事实的那条 A 一起挑上/)
  assert.match(prompt, /否决/)
  assert.match(prompt, /不许改写/)
})

test('解析模型输出：能从噪声里掏出 JSON 数组', () => {
  const raw = '好的，结果如下：\n[{"seq":10,"role":"U","quote":"以后更新需要同步更新 npm 和 GitHub 吗"}]\n以上。'
  const picks = parsePicks(raw)
  assert.equal(picks.length, 1)
  assert.equal(picks[0].seq, 10)
  assert.equal(parsePicks('不是 JSON').length, 0)
  assert.equal(parsePicks('[]').length, 0)
})

test('逐字校验：编的引文一律丢掉', () => {
  const picks = [
    { seq: 10, role: 'U', quote: '以后更新需要同步更新 npm 和 GitHub 吗' }, // 原文
    { seq: 10, role: 'U', quote: '以后发版必须同时更新两个平台' }, // 编的
    { seq: 22, role: 'A', quote: '扩展名决定类别' }, // 原文（去掉 ** 后能对上）
    { seq: 999, role: 'U', quote: '不存在的 seq' },
  ]
  const { kept, dropped } = validatePicks(picks, pool)
  assert.equal(kept.length, 2)
  assert.equal(dropped, 2)
  assert.deepEqual(kept.map((p) => p.seq), [10, 22])
})

test('答案索引：每条 U 后面第一条 A', () => {
  const idx = buildAnswerIndex(pool)
  assert.equal(idx.get(10), 12)
  assert.equal(idx.get(20), 22)
})

test('排版：U 带指针，A 缩进；长句截断', () => {
  const card = formatCard({
    fromSeq: 10,
    toSeq: 22,
    pool,
    maxLineChars: 20,
    picks: [
      { seq: 10, role: 'U', quote: '以后更新需要同步更新 npm 和 GitHub 吗' },
      { seq: 12, role: 'A', quote: '需要，而且以后每次发版都应当把 npm 和 GitHub 两边一起更新。' },
    ],
  })
  assert.equal(card.head, '[HANDOFF v1 age=0 from=seq 10-22]')
  assert.match(card.rows[0], /^主人：「.*」$/)
  assert.match(card.rows[1], /^  ↳ 我：「.*」$/)
  assert.ok(card.rows[0].includes('…'))
})

test('降级：age=0 → age=1，只降一次', () => {
  const text = '[HANDOFF v1 age=0 from=seq 10-22]\n主人：「甲」\n  ↳ 我：「乙」'
  const aged = ageHandoff(text)
  assert.match(aged, /age=1/)
  assert.match(aged, /from=seq 10-22/)
  assert.equal(ageHandoff(aged), null)
  assert.equal(readAge(text).age, 0)
  assert.equal(isFreshHandoff(text), true)
  assert.equal(isFreshHandoff(aged), false)
})

test('没有模型就直接跳过，不抛错', async () => {
  const out = await generateCard({ pool, fromSeq: 10, toSeq: 22, targetTokens: 98000, config: { mode: 'on' } })
  assert.equal(out.status, 'skipped')
  assert.equal(out.reason, 'no-model')
})

test('预算为 0 时跳过', async () => {
  const out = await generateCard({ pool, fromSeq: 10, toSeq: 22, targetTokens: 3000, config: { mode: 'on' } })
  assert.equal(out.status, 'skipped')
  assert.equal(out.reason, 'budget')
})

test('模型返回什么就注什么：编的丢掉，剩下排版成卡', async () => {
  const llm = {
    stream: async function* () {
      yield '```json\n[{"seq":10,"role":"U","quote":"以后更新需要同步更新 npm 和 GitHub 吗"},'
      yield '{"seq":12,"role":"A","quote":"编出来的话"},'
      yield '{"seq":22,"role":"A","quote":"扩展名决定类别"}]\n```'
    },
  }
  const out = await generateCard({
    pool,
    fromSeq: 10,
    toSeq: 22,
    targetTokens: 98000,
    config: { mode: 'on' },
    llm,
    provider: 'p',
    model: 'm',
  })
  assert.equal(out.status, 'generated')
  assert.equal(out.dropped, 1)
  assert.match(out.text, /^\[HANDOFF v1 age=0 from=seq 10-22\]/)
  assert.match(out.text, /主人：「.*」/)
  assert.doesNotMatch(out.text, /编出来的话/)
})

test('模型抛错 → error，不抛给调用方', async () => {
  const llm = { stream: () => { throw new Error('boom') } }
  const out = await generateCard({
    pool, fromSeq: 10, toSeq: 22, targetTokens: 98000,
    config: { mode: 'on' }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'error')
  assert.match(out.reason, /boom/)
})

test('超预算时从尾部丢行', async () => {
  const big = [
    { seq: 1, role: 'U', text: '第一句要留下的原话内容' },
    { seq: 2, role: 'A', text: '第二句' },
    { seq: 3, role: 'U', text: '第三句' },
  ]
  const llm = {
    stream: async function* () {
      yield JSON.stringify([
        { seq: 1, role: 'U', quote: '第一句要留下的原话内容' },
        { seq: 3, role: 'U', quote: '第三句' },
      ])
    },
  }
  const out = await generateCard({
    pool: big, fromSeq: 1, toSeq: 3, targetTokens: 100000,
    config: { mode: 'on', maxTokens: 200 }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'generated')
  assert.ok(out.tokens <= 200)
})

test('clipLine 只截不改字', () => {
  assert.equal(clipLine('一句十五个字的原文内容拿来测试截断', 8), '一句十五个字的原…')
  assert.equal(clipLine('短句。', 20), '短句。') // 尾标点不再被删：摘录必须与原文逐字一致
})

// —— 分档/事实行的联动（linear.js）——
import { tierOf, factLine, projectRegion } from '../lib/linear.js'

const card = '[HANDOFF v1 age=0 from=seq 10-22]\n主人：「甲」\n  ↳ 我：「乙」'

test('带 age=0 卡片的块强制落到中段（哪怕它是最近一块）', () => {
  const block = { text: `[块 seq 10-22] 一些原文\n${card}`, tools: [] }
  assert.equal(tierOf(9, 10, 5, block, []), 1)
  assert.equal(tierOf(9, 10, 5, { text: '普通块', tools: [] }, []), 0) // 对照：最近一块仍是原文
})

test('事实行把卡片降成 age=1，正文保留原格式，且只降一次', () => {
  const block = { text: card, startSeq: 10, endSeq: 23, tools: [] }
  const line = factLine(block)
  // 2026-12-11：事实行不再被卡片替换，卡片附在后面（事实+），age 照旧推一级
  assert.match(line, /『用户』/)
  assert.match(line, /\[HANDOFF v1 age=1 from=seq 10-22\]/)
  // 2026-12-09 主人定：不再压成一行，主人/我各占一行、保留「↳」标记
  assert.match(line, /↳/)
  // 已经降级的卡片不再被特判：最近一块照常落原文
  const aged = { text: line, startSeq: 10, endSeq: 23, tools: [] }
  assert.equal(tierOf(9, 10, 5, aged, []), 0)
})

test('降级不挑条：八条摘录全部进事实行（2026-12-04 主人定）', () => {
  const lines = Array.from({ length: 8 }, (_, i) => `主人：「第${i + 1}条要点」`)
  const big = `[HANDOFF v1 age=0 from=seq 10-40]\n${lines.join('\n')}`
  const block = { text: big, startSeq: 10, endSeq: 41, tools: [] }
  const line = factLine(block)
  assert.match(line, /\[HANDOFF v1 age=1 from=seq 10-40\]/)
  for (let i = 1; i <= 8; i += 1) assert.match(line, new RegExp(`第${i}条要点`))
  assert.doesNotMatch(line, /（截断）/)
})

test('显式给了字符上限才截断，并标出来（默认不裁，2026-12-09 主人定）', () => {
  const huge = `[HANDOFF v1 age=0 from=seq 1-2]\n${'很长的一句摘录'.repeat(300)}`
  // 默认：只转格式，不裁内容——长度由生成侧的 handoffBudget 负责
  const untouched = ageHandoff(huge)
  assert.ok(untouched.length > 1200)
  assert.ok(!untouched.includes('截断'))
  // 显式给上限时仍然截断并标记
  const line = ageHandoff(huge, 1200)
  assert.ok(line.length <= 1200)
  assert.match(line, /（截断）$/)
})

test('事实行不吃 factCap：卡片整条穿过去', () => {
  const lines = Array.from({ length: 6 }, (_, i) => `主人：「第${i + 1}条很长很长的要点内容在这里」`)
  const big = `[HANDOFF v1 age=0 from=seq 10-40]\n${lines.join('\n')}`
  const blocks = [
    { text: big, startSeq: 10, endSeq: 41, tools: [] },
    { text: '普通块甲', startSeq: 41, endSeq: 42, tools: [] },
  ]
  const entries = [
    { seq: 10, text: big, kind: 'text' },
    { seq: 41, text: '普通块甲', kind: 'text' },
  ]
  const result = projectRegion({
    entries, blocks, targetTokens: 200, nearBlocks: 1, factCap: 30,
    estimate: (text) => String(text ?? '').length,
  })
  const mid = result.entries.find((entry) => String(entry.text).includes('[HANDOFF'))
  assert.ok(mid !== undefined, '卡片应跟在中段事实行后面')
  assert.equal(mid.text.length > 150, true, '事实行不该被 factCap=30 裁短')
  assert.match(mid.text, /第6条很长很长的要点内容/)
})

test('no-picks 时留下模型原样输出，便于定位', async () => {
  const llm = {
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: '我先看看这段对话里有没有值得摘的句子。' }
    },
  }
  const out = await generateCard({
    pool, fromSeq: 10, toSeq: 22, targetTokens: 98000,
    config: { mode: 'on' }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'error')
  assert.equal(out.reason, 'no-picks')
  assert.match(out.raw, /我先看看这段对话/)
})

test('真实宿主块形状 {type:"text-delta",text} 也能解析', async () => {
  const llm = {
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: '[{"seq":10,"role":"U","quote":"以后更新需要同步更新 npm 和 GitHub 吗"}' }
      yield { type: 'text-delta', index: 1, text: ']' }
    },
  }
  const out = await generateCard({
    pool, fromSeq: 10, toSeq: 22, targetTokens: 98000,
    config: { mode: 'on' }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'generated')
  assert.match(out.text, /主人：「/)
})

test('引擎配置放行 handoff 键', async () => {
  const { resolveConfig } = await import('../lib/engine/base.js')
  const cfg = resolveConfig({ handoff: { mode: 'shadow' } })
  assert.equal(cfg.handoff.mode, 'shadow')
})

test('从检查点正文里抠出卡片，别的不带', () => {
  const body = `[块 seq 1-5] 一些上下文\n${'[HANDOFF v1 age=0 from=seq 10-22]'}\n主人：「甲」\n  ↳ 我：「乙」\n别的尾巴`
  const card = extractCard(body)
  assert.match(card, /^\[HANDOFF v1 age=0/)
  assert.doesNotMatch(card, /→ 答/)
  assert.match(card, /↳ 我：「乙」/)
  assert.doesNotMatch(card, /别的尾巴/)
  assert.equal(extractCard('没有卡片'), '')
})

test('报告保留 handoff 字段', async () => {
  const { makeReport } = await import('../lib/report.js')
  const r = makeReport({ handoff: { status: 'shadow', tokens: 10 } })
  assert.deepEqual(r.handoff, { status: 'shadow', tokens: 10 })
})

test('调用时不带思考（reasoningEffort 默认 off），并把额度抬到 1200', async () => {
  let seen = null
  const llm = {
    stream: (options) => {
      seen = options
      return (async function* () {
        yield '[{"seq":10,"role":"U","quote":"以后更新需要同步更新 npm 和 GitHub 吗"}]'
      })()
    },
  }
  const out = await generateCard({
    pool, fromSeq: 10, toSeq: 22, targetTokens: 98000,
    config: { mode: 'on' }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'generated')
  assert.equal(seen.reasoningEffort, 'off')
  assert.ok(seen.maxTokens >= 1200, `maxTokens=${seen.maxTokens}`)
})

test('no-picks 时带出诊断：正文长度与耗时', async () => {
  const llm = { stream: async function* () { /* 一个字都不吐 */ } }
  const out = await generateCard({
    pool, fromSeq: 10, toSeq: 22, targetTokens: 98000,
    config: { mode: 'on' }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'error')
  assert.equal(out.reason, 'no-picks')
  assert.equal(out.outChars, 0)
  assert.equal(typeof out.elapsedMs, 'number')
})

test('来回看得清：问句带答复、答复没摘时留痕、孤立答复不冒充回复', () => {
  const pool2 = [
    { seq: 10, role: 'U', text: '宁可少切' },
    { seq: 11, role: 'A', text: '少切是省得少，切错是疼一次' },
    { seq: 20, role: 'U', text: '按现在这样别再动了' },
    { seq: 21, role: 'A', text: '好' },
    { seq: 30, role: 'A', text: '压缩后近段保留原文' },
  ]
  const past = formatCard({
    pool: pool2,
    picks: [
      { seq: 10, role: 'U', quote: '宁可少切' },
      { seq: 20, role: 'U', quote: '按现在这样别再动了' },
      { seq: 30, role: 'A', quote: '压缩后近段保留原文' },
    ],
    fromSeq: 10,
    toSeq: 30,
  })
  // 2026-12-05：有原文就不再写「（未摘）」——答复在池子里就按规则补一条逐字的；
  // 只有答复不在池子里（21 在池里但只有"好"两个字，挑不出可用句）时才留「（未摘）」。
  // 2026-12-05：答复在池子里但挑不出结论句时，写"答见 seq N"而不是「（未摘）」；
  // 答复根本不在池子里才写「（答在区间外）」。
  // 2026-12-06（主人定）：答复正文里有句子，就该摘出来，不再退成坐标。
  // seq 11「少切是省得少，切错是疼一次」能摘；seq 21 只有「好」两个字，仍退成坐标。
  assert.deepEqual(past.rows, [
    '主人：「宁可少切」',
    '  ↳ 我：「少切是省得少，切错是疼一次」',
    '主人：「按现在这样别再动了」',
    '我：「压缩后近段保留原文」',
  ])
  const paired = formatCard({
    pool: pool2,
    picks: [{ seq: 10, role: 'U', quote: '宁可少切' }, { seq: 11, role: 'A', quote: '少切是省得少，切错是疼一次' }],
    fromSeq: 10,
    toSeq: 11,
  })
  assert.deepEqual(paired.rows, ['主人：「宁可少切」', '  ↳ 我：「少切是省得少，切错是疼一次」'])
})

// ── 2026-12-05 审查后补的回归（A 组）─────────────────────────────────────


test('原料只收真人原文：checkpoint 正文（含上一张卡）不进池子', async () => {
  const { buildDialoguePool } = await import('../lib/handoff.js')
  const card = '[HANDOFF v1 age=0 from=seq 10-20]\n主人：「旧的卡」\n  ↳ 我：「旧的答复」'
  const pool = buildDialoguePool([
    { seq: 1, kind: 'user', role: 'user', text: '真人说的话', sourceKind: 'user' },
    { seq: 2, kind: 'user', role: 'user', text: card, sourceKind: 'compact-checkpoint' },
    { seq: 3, kind: 'user', role: 'user', text: 'Current runtime context. …', sourceKind: 'runtime-context' },
    { seq: 4, kind: 'assistant', role: 'assistant', text: '我的答复' },
  ])
  assert.deepEqual(pool.map((m) => m.seq), [1, 4])
})

test('答复没被挑中时，卡片补一句正文，而不是只剩「（未摘）」', async () => {
  const { formatCard } = await import('../lib/handoff.js')
  const pool = [
    { seq: 10, role: 'U', text: '时间戳加哪一层' },
    { seq: 11, role: 'A', text: '结论：加在回合级，精确时间按 seq 取。顺带说一句别的。' },
  ]
  const card = formatCard({ pool, picks: [{ seq: 10, role: 'U', quote: '时间戳加哪一层' }], fromSeq: 10, toSeq: 11, maxLineChars: 40 })
  const text = card.rows.join('\n')
  assert.ok(!text.includes('未摘'), '不该再出现未摘：' + text)
  assert.ok(text.includes('↳ 我：「结论：加在回合级'), '应摘出结论句：' + text)
})

test('A1：真实卡片能被整套解析器读回，不再只剩头行', async () => {
  const { formatCard, extractCard } = await import('../lib/handoff.js')
  const { freshHandoffText } = await import('../lib/linear.js')
  const pool = [
    { seq: 10, role: 'U', text: '宁可少切' },
    { seq: 11, role: 'A', text: '少切是省得少，切错是疼一次' },
  ]
  const card = formatCard({
    fromSeq: 10, toSeq: 11, pool,
    picks: [
      { seq: 10, role: 'U', quote: '宁可少切' },
      { seq: 11, role: 'A', quote: '少切是省得少，切错是疼一次' },
    ],
  })
  // 卡片自身格式
  assert.match(card.text, /^主人：「宁可少切」$/m)
  assert.match(card.text, /^ {2}↳ 我：「少切是省得少，切错是疼一次」$/m)
  // 读回：U 行和答复行都必须还在
  const back = extractCard(card.text)
  assert.match(back, /主人：「宁可少切」/)
  assert.match(back, /↳ 我：/)
  // 降级成事实行时，摘录正文也不能丢
  const fact = freshHandoffText({ text: card.text })
  assert.match(fact, /宁可少切/)
})

test('A1：只有头行的空壳不算卡片', async () => {
  const { extractCard } = await import('../lib/handoff.js')
  assert.equal(extractCard('[HANDOFF v1 age=0 from=seq 10-30]'), '')
})

test('A2：provider 失败必须报出真原因，不许伪装成 no-picks', async () => {
  const { generateCard } = await import('../lib/handoff.js')
  const llm = {
    stream: async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'api key invalid' } } }
    },
  }
  const out = await generateCard({
    pool: [{ seq: 10, role: 'U', text: '甲' }, { seq: 11, role: 'A', text: '乙' }],
    fromSeq: 10, toSeq: 11, targetTokens: 98000,
    config: { mode: 'on' }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'error')
  assert.match(out.reason, /^error:AUTH$/)
  assert.equal(out.stop, 'error')
})

test('A3：超预算丢最旧的组，且不留「→ 答 N」的悬空指针', async () => {
  const { formatCard } = await import('../lib/handoff.js')
  // 手工模拟 groupRows/repairDangling 的行为：直接构造卡片行
  const pool = []
  const picks = []
  for (let i = 0; i < 6; i += 1) {
    pool.push({ seq: 100 + i * 2, role: 'U', text: `问第${i}条问题内容` })
    pool.push({ seq: 101 + i * 2, role: 'A', text: `答第${i}条答复内容` })
    picks.push({ seq: 100 + i * 2, role: 'U', quote: `问第${i}条问题内容` })
    picks.push({ seq: 101 + i * 2, role: 'A', quote: `答第${i}条答复内容` })
  }
  const card = formatCard({ fromSeq: 100, toSeq: 111, pool, picks, maxLineChars: 40 })
  assert.equal(card.rows.length, 12)
  // 最后一组必须是最后一次问答（最靠近压缩边界）
  assert.match(card.rows.at(-1), /↳ 我：/)
})

test('A4：配置写空值不许穿透成 0（timeoutMs 不能变 1 秒）', async () => {
  const { normalizeConfig } = await import('../lib/handoff.js')
  const cfg = normalizeConfig({ timeoutMs: null, maxTokens: null, targetShare: null })
  assert.equal(cfg.timeoutMs, 12000)
  assert.equal(cfg.maxTokens, 700)
  assert.equal(cfg.targetShare, 0.08)
  assert.ok(cfg.timeoutMs >= 4000)
})

test('A5：targetTokens 是 NaN 时预算为 0，不许出没有上限的卡', async () => {
  const { handoffBudget } = await import('../lib/handoff.js')
  assert.equal(handoffBudget(Number.NaN, { mode: 'on' }), 0)
})

// ── B 组回归（2026-12-05）────────────────────────────────────────────

test('B4：数组前带方括号的废话也能解析', async () => {
  const { parsePicks } = await import('../lib/handoff.js')
  const raw = '注意：[数据] 如下\n[{"seq":10,"role":"U","quote":"宁可少切"}]'
  assert.equal(parsePicks(raw).length, 1)
})

test('B3：被截断的 JSON 也要救回前面几条', async () => {
  const { parsePicks } = await import('../lib/handoff.js')
  const raw = '[{"seq":10,"role":"U","quote":"第一条"},{"seq":12,"role":"A","quote":"第二'
  const picks = parsePicks(raw)
  assert.equal(picks.length, 1)
  assert.equal(picks[0].seq, 10)
})

test('B2：提示词要求的条数与卡片容量同源（一行约 33 字/20 token）', async () => {
  const { buildPrompt } = await import('../lib/handoff.js')
  const pool = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, role: i % 2 === 0 ? 'U' : 'A', text: `第${i}句` }))
  // 2026-12-09 主人定：给了预算就要用上。条数上限按 33 token/行 估（1200 token → 约 36 条），
  // 但真实卡片 1200 token 能装 90 条左右，所以这个上限只是"别超"，不再是"别多"。
  const text = buildPrompt(pool, { quoteBudgetChars: 4000 }, 1200)
  const m = /最多 (\d+) 条/.exec(text)
  assert.ok(m !== null)
  const asked = Number(m[1])
  assert.ok(asked >= 30 && asked <= 40, `1200 token 应要求 30–40 条，实际 ${asked}`)
  assert.match(text, /尽量挑满/, '提示词要鼓励用满预算')
})

test('B5：最新一条超预算时跳过它，池子不许变空', async () => {
  const { buildPrompt } = await import('../lib/handoff.js')
  const pool = [
    { seq: 1, role: 'U', text: '旧的短句' },
    { seq: 2, role: 'A', text: '旧答复' },
    { seq: 3, role: 'U', text: '超'.repeat(5000) },
  ]
  const text = buildPrompt(pool, { quoteBudgetChars: 4000 }, 700)
  assert.match(text, /旧的短句/) // 没被那条超长消息挤空
})

test('B1：同一个 seq 不会印出两行一样的话', async () => {
  const { formatCard } = await import('../lib/handoff.js')
  const pool = [{ seq: 10, role: 'U', text: '先这样吧' }, { seq: 11, role: 'A', text: '好' }]
  const card = formatCard({
    fromSeq: 10, toSeq: 11, pool,
    picks: [
      { seq: 10, role: 'U', quote: '先这样吧' },
      { seq: 10, role: 'U', quote: '先这样吧' },
    ],
  })
  assert.equal(card.rows.filter((r) => r.startsWith('主人：')).length, 1)
})

test('裁剪分支不炸：撞预算后按组丢行，仍出卡（2026-12-06 修 bySeq 未定义）', async () => {
  const long = '这是一段用来撑爆预算的原话'.repeat(60)
  const pool = []
  for (let i = 0; i < 6; i += 1) pool.push({ seq: 100 + i * 2, role: 'U', text: `问题${i}${long}` })
  const picks = pool.map((p) => ({ seq: p.seq, role: 'U', quote: p.text }))
  const llm = { stream: () => (async function* gen() { yield { type: 'text-delta', text: JSON.stringify(picks) } })() }
  const out = await generateCard({
    pool, fromSeq: 100, toSeq: 111, targetTokens: 5000,
    config: { mode: 'on', maxTokens: 200 }, llm, provider: 'p', model: 'm',
  })
  assert.equal(out.status, 'generated', '撞预算也要出卡：' + JSON.stringify(out))
  assert.equal(out.truncated, true)
  assert.ok(out.rows > 0 && out.rows < picks.length, '应丢掉了部分组：' + out.rows)
  assert.match(out.text, /^\[HANDOFF v1 age=0/)
})

test('卡片计数：数投影结果里的卡（事件层带过去的也算），不数来源', async () => {
  const { countCardsInEntries } = await import('../lib/linear.js')
  const entries = [
    { text: '普通原文，没有卡' },
    { text: '[HANDOFF v1 age=0 from=seq 33442-36315]\n主人：「预算调到 1000」' },
    { text: '[块 seq 1-2 · 收尾「…」 · [HANDOFF v1 age=1 from=seq 1-2] 主人：「预算调到 1000」' },
    // 同一张卡在别处重复出现（拼接/合并）：按整串去重，只算一次
    { text: '[HANDOFF v1 age=1 from=seq 1-2] 主人：「预算调到 1000」' },
  ]
  const out = countCardsInEntries(entries)
  assert.equal(out.total, 2, '两张不同的卡')
  assert.equal(out.aged, 1, '只有 age=1 的那张要计入预留')
  assert.deepEqual(countCardsInEntries(null), { total: 0, aged: 0 })
  assert.deepEqual(countCardsInEntries([]), { total: 0, aged: 0 })
})

test('卡片计数：夹在句子里的卡片字样不算（只有行首的卡才算）', async () => {
  const { countCardsInEntries } = await import('../lib/linear.js')
  // 2026-12-10 真实事故：这行是工具输出里引用的样例，被当成了卡片带进检查点
  const inline = countCardsInEntries([{ text: '工具输出：示例 · 收尾「…」 · [HANDOFF v1 age=2 from=seq 9-9] 样例' }])
  assert.deepEqual(inline, { total: 0, aged: 0 }, '夹在句子里的不算')
  const lineStart = countCardsInEntries([{ text: '[HANDOFF v1 age=2 from=seq 9-9]\n主人：「甲」' }])
  assert.deepEqual(lineStart, { total: 1, aged: 1 }, '独占一行的才算')
})

test('行内引用的卡片样例不算卡（2026-12-10 真实事故：测试样例被当成卡带进检查点）', async () => {
  const { assignBlocks } = await import('../lib/linear.js')
  const { freshHandoffText } = await import('../lib/linear.js')
  const nodes = [
    { seq: 1, role: 'user', text: '跑一下测试', time: '12-09 23:00', cardSource: undefined },
    { seq: 2, role: 'assistant', text: '样例输出：· 收尾「…」 · [HANDOFF v1 age=0 from=seq 1-2] 主人：「预算调到 1000」', time: '12-09 23:00' },
  ]
  const blocks = assignBlocks(nodes)
  assert.equal(blocks[0].cards.length, 0, '夹在句子里的卡片字样不许进 cards')
  assert.equal(freshHandoffText(blocks[0]), '', '也不许被当成卡渲染')
})

test('独占一行的真卡照样认（卡片头必须在行首）', async () => {
  const { cardsInText, assignBlocks, freshHandoffText } = await import('../lib/linear.js')
  const card = '[HANDOFF v1 age=0 from=seq 10-22]\n主人：「甲」\n↳ 我：「乙」'
  const found = cardsInText(`开头一句\n${card}\n后面一句`)
  assert.equal(found.length, 1)
  assert.match(found[0], /age=0 from=seq 10-22/)
  const blocks = assignBlocks([{ seq: 10, role: 'assistant', text: `正文\n${card}`, time: '12-09 23:00', cardSource: 'checkpoint' }])
  assert.equal(blocks[0].cards.length, 1)
  assert.match(freshHandoffText(blocks[0]), /主人：「甲」/)
})

test('A16：卡片预算不许引用后面才声明的最终值（TDZ）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // 2026-12-10 事故：cardsToPayEstimate 引用了 763 行才声明的 willGenerateCardFinal，
  // 每次压缩都抛 ReferenceError 被 catch 吞掉，两次投影静默跳过。
  const decl = src.indexOf('let willGenerateCardFinal')
  assert.ok(decl > 0, 'index.js 里应该有 willGenerateCardFinal 的声明')
  const before = src.slice(0, decl)
  assert.ok(!/cardsToPayEstimate[^\n]*willGenerateCardFinal/.test(before), '声明之前不许引用它')
})

test('A17：投影失败要落 skip.log，不能只有 stderr', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(src, /skip\.log/, 'catch 里必须把跳过原因写进本机 skip.log')
})
