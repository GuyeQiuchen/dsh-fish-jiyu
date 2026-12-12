/**
 * 工具结果剔除（2026-12-10 主人定）：成功的连摘要都不留；失败留一行 compactFailure。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { dropToolResultEntries } from '../index.js'

const entries = [
  { seq: 1, kind: 'user', text: '问题' },
  { seq: 2, kind: 'tool', text: '* bash "pnpm test" (seq 2 -> result 3)' },
  { seq: 3, kind: 'result', text: '[tool] 全部通过...' },
  { seq: 4, kind: 'tool', text: '* bash "pnpm build" (seq 4 -> result 5)' },
  { seq: 5, kind: 'result', text: '[tool] 一大段编译报错' },
  { seq: 6, kind: 'result', text: '[tool] 没有调用行的失败输出' },
]

test('成功结果和调用行丢掉，失败也不留痕（主人 2026-12-12 定 B 案）', () => {
  const byResult = new Map([
    [3, { digest: 'ok', error: false }],
    [5, { digest: '失败 · TypeError · 读取空值', error: true }],
    [6, { digest: '失败 · ENOENT · 文件不存在', error: true }],
  ])
  const referenced = new Set([3, 5])
  const { entries: out, stats } = dropToolResultEntries(entries, byResult, referenced)
  const seqs = out.map((e) => e.seq)
  // 调用行不进检查点；失败也不留摘要——"某步失败过"写在我当时的回答里，要查按 seq 取日志。
  assert.deepEqual(seqs, [1], '结果 3/5/6 全丢，调用行 2/4 也丢')
  assert.equal(stats.dropped, 3)
  assert.equal(stats.droppedCalls, 2)
  assert.equal(stats.keptFailed, 0)
  assert.ok(stats.droppedChars > 0)
})

test('没有结果的调用行也不留（2026-12-12 起调用行一律丢弃）', () => {
  const only = [{ seq: 1, kind: 'tool', text: '* read (seq 1 -> result 2)' }]
  const { entries: out, stats } = dropToolResultEntries(only, new Map(), new Set())
  assert.deepEqual(out, [])
  assert.equal(stats.dropped, 0)
  assert.equal(stats.droppedCalls, 1)
})

test('makeReport 会把两项过滤记账原样落下（白名单不许再吞）', async () => {
  const { makeReport } = await import('../lib/report.js')
  const r = makeReport({
    filteredInjects: { count: 7, tokens: 1200 },
    filteredToolResults: { dropped: 127, keptOrphanFailed: 0, droppedChars: 76788 },
    stats: {},
  })
  assert.equal(r.filteredInjects.count, 7)
  assert.equal(r.filteredToolResults.dropped, 127)
})

test('失败判定：isError 优先，文本只在没有该字段时兜底', async () => {
  const { looksFailedResult } = await import('../index.js')
  // 成功却被旧正则判失败的三类：测试汇总、grep 出的代码行、日志字段名
  assert.equal(looksFailedResult('ℹ tests 331\nℹ pass 331\nℹ fail 0'), false)
  assert.equal(looksFailedResult('ledgerFailures: ledger.stats.failures'), false)
  assert.equal(looksFailedResult('// 诊断：失败时留一段模型原样输出'), false)
  // 真失败
  assert.equal(looksFailedResult('ℹ fail 7'), true)
  assert.equal(looksFailedResult('Traceback (most recent call last):\n  File "x"'), true)
  assert.equal(looksFailedResult('zsh: command not found: rsync'), true)
  assert.equal(looksFailedResult('Error: ENOENT: no such file'), true)
})

test('小切的『已切』行也不进检查点（2026-12-11 主人定）', () => {
  const entries = [
    { seq: 1, text: '[assistant]\n改好了', kind: 'text' },
    { seq: 2, text: '[tool]\n『已切』工具成功 · 跑测试 · 答「测试全过了」 · seq 2', kind: 'result' },
    { seq: 3, text: '『已切』工具失败 · 答「锚点没对上」 · seq 5', kind: 'result' },
  ]
  const out = dropToolResultEntries(entries, new Map(), new Set())
  assert.equal(out.entries.length, 1, '正文留着，两条『已切』都要被剔')
  assert.equal(out.entries[0].text, '[assistant]\n改好了')
  assert.equal(out.stats.cutLines, 2)
})

test('工具调用行一律不进检查点（2026-12-12 主人定）', () => {
  const list = [
    { seq: 1, kind: 'text', text: '[assistant] 看一眼屏幕' },
    { seq: 2, kind: 'tool', text: '[assistant]\n* screen_hotkey (seq 2 -> result 3)' },
    { seq: 3, kind: 'result', text: '[tool] 『QAQ』' },
    { seq: 4, kind: 'tool', text: '* bash "ls" (seq 4 -> result 5)' },
    { seq: 5, kind: 'result', text: '[tool] a b c' },
  ]
  const byResult = new Map([
    [3, { digest: 'ok', error: false }],
    [5, { digest: 'ok', error: false }],
  ])
  const { entries: out, stats } = dropToolResultEntries(list, byResult, new Set())
  const seqs = out.map((e) => e.seq)
  assert.deepEqual(seqs, [1], '调用行一律不留，(2)(4)都消失')
  assert.equal(stats.droppedCalls, 2)
})

test('占位样式可配时同样生效', () => {
  const list = [
    { seq: 1, kind: 'tool', text: '* read (seq 1 -> result 2)' },
    { seq: 2, kind: 'result', text: '[tool]\n『〃〃』' },
  ]
  const { entries: out, stats } = dropToolResultEntries(list, new Map(), new Set(), '『〃〃』')
  assert.deepEqual(out, [])
  assert.equal(stats.droppedCalls, 1)
})

test('用户正文提到『已切』/『QAQ』不能被当成工具占位误删', () => {
  const list = [
    { seq: 1, kind: 'text', text: '用户：『已切』和『QAQ』是什么意思？' },
    { seq: 2, kind: 'result', text: '『QAQ』' },
  ]
  const { entries: out, stats } = dropToolResultEntries(list, new Map(), new Set())
  assert.deepEqual(out.map((entry) => entry.seq), [1])
  assert.equal(stats.cutLines, 1)
})

test('协议没给成败信息的结果保留原文，不静默丢数据', () => {
  const list = [{ seq: 9, kind: 'result', text: 'unknown status output' }]
  const { entries: out, stats } = dropToolResultEntries(list, new Map(), new Set())
  assert.deepEqual(out, list)
  assert.equal(stats.keptUnknown, 1)
  assert.equal(stats.dropped, 0)
})
