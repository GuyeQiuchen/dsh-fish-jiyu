import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBlockIndex, queryBlockIndex, tokenize } from '../lib/block-index.js'

const blocks = [
  { startSeq: 10, endSeq: 13, text: '主人：「峰时是早上八点到十二点」 我：「记下了，峰时避开重活」' },
  { startSeq: 20, endSeq: 22, text: '主人：「weave 那种摘要我不用」 我：「它的核心还是摘要加指针」' },
  { startSeq: 30, endSeq: 34, text: '主人：「小切默认开着」 我：「小切默认 on，不再每轮确认」' },
]

test('tokenize：中文切二元、英文按词', () => {
  assert.deepEqual(tokenize('峰时'), ['峰时'])
  assert.ok(tokenize('weave 摘要').includes('weave'))
})

test('建索引：区间取 startSeq..endSeq-1，空正文跳过', () => {
  const index = buildBlockIndex([...blocks, { startSeq: 40, endSeq: 41, text: '   ' }])
  assert.equal(index.blocks.length, 3)
  assert.deepEqual([index.blocks[0].from, index.blocks[0].to], [10, 12])
})

test('查询：命中对应块，且能区分近义主题', () => {
  const index = buildBlockIndex(blocks)
  const hit = queryBlockIndex(index, '峰时', { limit: 1 })
  assert.equal(hit.length, 1)
  assert.equal(hit[0].from, 10)
  const weave = queryBlockIndex(index, 'weave 摘要', { limit: 1 })
  assert.equal(weave[0].from, 20)
  const prune = queryBlockIndex(index, '小切 默认', { limit: 1 })
  assert.equal(prune[0].from, 30)
})

test('查询：语料里没有的词返回空，不瞎给', () => {
  const index = buildBlockIndex(blocks)
  assert.deepEqual(queryBlockIndex(index, '量子计算'), [])
})

test('查询：limit 生效且按分数降序', () => {
  const index = buildBlockIndex(blocks)
  const hits = queryBlockIndex(index, '峰时 摘要 小切', { limit: 2 })
  assert.equal(hits.length, 2)
  assert.ok(hits[0].score >= hits[1].score)
})

test('索引按真发出去的行建：合并后的行是一条十来回合的区间', async () => {
  const { buildIndexFromEntries } = await import('../lib/block-index.js')
  const blocks = [
    { startSeq: 1, endSeq: 6, text: '第一块：阈值 0.35' },
    { startSeq: 6, endSeq: 11, text: '第二块：卡片预算 1200' },
    { startSeq: 11, endSeq: 16, text: '第三块：无关的事' },
  ]
  // 上下文里事件层只有一条合并行（1-10），第三块另成一条
  const entries = [
    { seq: 1, text: '[块 seq 1-10 · 12-09 10:00] · 阈值 0.35、卡片预算 1200' },
    { seq: 11, text: '[块 seq 11-15 · 12-09 10:05] · 无关的事' },
  ]
  const index = buildIndexFromEntries(entries, blocks)
  const merged = index.blocks.find((row) => row.from === 1)
  assert.deepEqual([merged.from, merged.to], [1, 10])
  assert.ok(merged.text.includes('阈值 0.35') && merged.text.includes('卡片预算 1200'), '合并行要覆盖两块内容')
  const hits = queryBlockIndex(index, '卡片预算', { limit: 1 })
  assert.equal(hits[0].from, 1)
  assert.equal(hits[0].to, 10, '命中后取回的是整条合并区间，不是半个')
})
