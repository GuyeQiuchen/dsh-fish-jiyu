import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMerges, mergeEvents, eventKey, normalizeMergeConfig } from '../lib/event-merge.js'
import { projectRegion, assignBlocks } from '../lib/linear.js'

test('解析：只认相邻、每个序号只用一次', () => {
  const pairs = parseMerges('[merge 1 2]\n[merge 2 3]\n[merge 5 7]\n[merge 4 5]', 6)
  assert.deepEqual(pairs, [[0, 1], [3, 4]])
})

test('解析：none 就是没有', () => {
  assert.deepEqual(parseMerges('none', 5), [])
})

test('调用失败不抛，返回空 pairs', async () => {
  const llm = { stream: () => { throw new Error('boom') } }
  const out = await mergeEvents({ lines: [{ from: 1, to: 2, text: 'a' }, { from: 3, to: 4, text: 'b' }], config: { provider: 'p', model: 'm' }, llm })
  assert.equal(out.pairs.length, 0)
  assert.equal(out.status, 'error')
})

test('没有模型时跳过，不影响调用方', async () => {
  const out = await mergeEvents({ lines: [{ from: 1, to: 2, text: 'a' }], config: {}, llm: undefined })
  assert.equal(out.status, 'skipped')
})

test('投影：只并模型标过的相邻事件', () => {
  const nodes = []
  let seq = 1
  for (let i = 0; i < 4; i += 1) {
    nodes.push({ seq, role: 'user', text: '阈值调整' })
    seq += 1
    nodes.push({ seq, role: 'assistant', text: '细则' + '细节'.repeat(300) })
    seq += 1
  }
  const blocks = assignBlocks(nodes)
  const summaries = new Map(blocks.map((b) => [`${b.startSeq}-${b.endSeq - 1}`, '阈值调整，细节很多']))
  const forBlock = (i) => [blocks[i].startSeq, blocks[i].endSeq - 1]
  const [a] = forBlock(0)
  const keys = new Set([eventKey(a, forBlock(0)[1])])
  const out = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text })),
    blocks,
    targetTokens: 400,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 80,
    keywordCap: 40,
    strategy: 'event',
    nearShare: 0.1,
    midShare: 0.25,
    keywordShare: 0.4,
    summaries,
    mergeKeys: keys,
  })
  const spans = out.entries
    .map((e) => String(e.text))
    .map((t) => /^\[块 seq (\d+)-(\d+)/.exec(t))
    .filter(Boolean)
    .map((m) => Number(m[2]) - Number(m[1]) + 1)
  assert.ok(spans.every((s) => s <= 4), `不该出现四合一，实际跨度 ${spans.join(',')}`)
})

test('合并只发生在首尾相接的两条之间：中间有洞就不并', () => {
  const block = (startSeq, endSeq) => ({ startSeq, endSeq, time: 0, title: '阈值调整', quotes: [], ending: '', tools: [], text: '阈值调整' + '细节'.repeat(300) })
  // 两个块之间有洞（21 结束，30 开始）
  const blocks = [block(10, 21), block(30, 41), block(42, 53)]
  const summaries = new Map([
    ['10-20', '阈值调整'],
    ['30-40', '阈值调整'],
    ['42-52', '阈值调整'],
  ])
  const out = projectRegion({
    entries: blocks.flatMap((b) => [{ seq: b.startSeq, text: b.text }]),
    blocks,
    targetTokens: 200,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 80,
    keywordCap: 40,
    strategy: 'event',
    nearShare: 0.1,
    midShare: 0.2,
    keywordShare: 0.5,
    summaries,
    // 模型说"10-20 和 30-40 可以并"，但中间有洞 → 不许并
    mergeKeys: new Set([eventKey(10, 20)]),
  })
  const spans = out.entries
    .map((e) => String(e.text))
    .map((t) => /^\[块 seq (\d+)-(\d+)/.exec(t))
    .filter(Boolean)
    .map((m) => [Number(m[1]), Number(m[2])])
  assert.ok(!spans.some(([a, b]) => a === 10 && b === 40), `跨洞合并发生了：${JSON.stringify(spans)}`)
})

test('合并后重写：解析只认给定区间，投影优先用重写句', async () => {
  const { parseRewrites, mergeSentences } = await import('../lib/event-merge.js')
  const items = [{ from: 10, to: 41, a: '阈值调到 0.35', b: '卡片预算 1200' }]
  const parsed = parseRewrites('[10-41] 阈值 0.35、卡片预算 1200\n[99-100] 别的', items)
  assert.equal(parsed.get('10-41'), '阈值 0.35、卡片预算 1200')
  assert.equal(parsed.has('99-100'), false)

  const llm = {
    stream: () => (async function* () {
      yield { type: 'text-delta', text: '[10-41] 阈值 0.35、卡片预算 1200\n' }
    })(),
  }
  const out = await mergeSentences({ items, config: { provider: 'p', model: 'm' }, llm })
  assert.equal(out.status, 'ok')
  assert.equal(out.merged.get('10-41'), '阈值 0.35、卡片预算 1200')
})

test('重写失败就不返回，投影退回直接拼接', async () => {
  const { mergeSentences } = await import('../lib/event-merge.js')
  const llm = { stream: () => { throw new Error('boom') } }
  const out = await mergeSentences({
    items: [{ from: 1, to: 3, a: 'A', b: 'B' }],
    config: { provider: 'p', model: 'm' },
    llm,
  })
  assert.equal(out.merged.size, 0)
  assert.equal(out.status, 'error')
})

test('F3：mergeKeys 是 Map 时，必须后一条也对上才并', () => {
  const block = (a, b) => ({ startSeq: a, endSeq: b, time: 0, title: '阈值', quotes: [], ending: '', tools: [], text: '阈值' + '细节'.repeat(200) })
  const blocks = [block(10, 14), block(14, 18), block(18, 22)]
  const out = projectRegion({
    entries: blocks.map((b) => ({ seq: b.startSeq, text: b.text })),
    blocks,
    targetTokens: 200,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 1, farWords: 6, farShare: 0.15, factCap: 80, keywordCap: 40,
    strategy: 'event', nearShare: 0.1, midShare: 0.2, keywordShare: 0.5,
    summaries: new Map([['10-13', 'A'], ['18-21', 'C']]),
    // 模型批准的是 10 与 18 这一对（中间 14 没摘要）；但投影只该并真正相邻且对上的
    mergeKeys: new Map([['10-13', '18-21']]),
  })
  const spans = out.entries.map((e) => String(e.text)).map((t) => /^\[块 seq (\d+)-(\d+)/.exec(t)).filter(Boolean).map((m) => [Number(m[1]), Number(m[2])])
  assert.ok(!spans.some(([a, b]) => a === 10 && b > 17), `不该跨过 14-17 合并：${JSON.stringify(spans)}`)
})

test('F4：模型说没有可合并的（空 Map）→ 不退回词重合', () => {
  const block = (a, b) => ({ startSeq: a, endSeq: b, time: 0, title: '压缩阈值调整', quotes: [], ending: '', tools: [], text: '压缩阈值调整' + '细节'.repeat(300) })
  const blocks = [block(1, 6), block(6, 11)]
  const out = projectRegion({
    entries: blocks.map((b) => ({ seq: b.startSeq, text: b.text })),
    blocks,
    targetTokens: 150,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 1, farWords: 6, farShare: 0.15, factCap: 80, keywordCap: 40,
    strategy: 'event', nearShare: 0.1, midShare: 0.2, keywordShare: 0.6,
    mergeKeys: new Map(),
  })
  const merged = out.entries.map((e) => String(e.text)).some((t) => /^\[块 seq 1-10/.test(t))
  assert.equal(merged, false, '空 Map 时不该用词重合把两块并成一条')
})
