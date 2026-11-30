/** 操作账本：只记本次压缩窗口里的机械事实。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  collectOperationLedger,
  prependEntry,
  MAX_LEDGER_ROWS,
  MAX_LEDGER_CHARS,
} from '../lib/operation-ledger.js'

const result = (callId, text, error = false) => ({
  type: 'tool/result',
  data: { message: { toolCallId: callId, isError: error, content: [{ type: 'text', text }] } },
})
const call = (callId, name, args) => ({
  type: 'tool/call',
  data: { callId, name, arguments: args },
})

const prepared = (events) => ({
  shadowedSeqs: [...events.keys()],
  session: { eventAt: (seq) => events.get(seq) },
})

test('抽文件/命令/失败/产物，按优先级排列', () => {
  const events = new Map([
    [1, call('c1', 'write', { file_path: '/root/workspace/app.js' })],
    [2, result('c1', 'ok')],
    [3, call('c2', 'bash', { command: 'node --test' })],
    [4, result('c2', '178 tests pass')],
    [5, call('c3', 'bash', { command: 'node missing.mjs' })],
    [6, result('c3', 'Error: ERR_MODULE_NOT_FOUND', true)],
    [7, call('c4', 'present', { path: '/tmp/out.tgz' })],
    [8, result('c4', 'presented')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.match(ledger.text, /^\[本次操作 · seq 1-8\]/)
  assert.match(ledger.text, /失败：.*ERR_MODULE_NOT_FOUND/)
  assert.match(ledger.text, /产物：.*out\.tgz/)
  assert.match(ledger.text, /文件：.*app\.js/)
  assert.match(ledger.text, /命令：.*node ×2/)
  assert.equal(ledger.stats.files, 1)
  assert.equal(ledger.stats.commands, 1)
  assert.equal(ledger.stats.failures, 1)
  assert.equal(ledger.stats.artifacts, 1)
  assert.ok(ledger.text.indexOf('失败：') < ledger.text.indexOf('文件：'))
  assert.ok(ledger.text.length <= MAX_LEDGER_CHARS)
})

test('相同命令合并计数，不重复成行', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'node --test' })],
    [2, result('c1', '178 tests pass')],
    [3, call('c2', 'bash', { command: 'node --test' })],
    [4, result('c2', '178 tests pass')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.equal((ledger.text.match(/命令：/g) ?? []).length, 1)
  assert.match(ledger.text, /命令：node ×2/)
})

test('没有工具调用时为空；读文件不算改过', () => {
  const empty = collectOperationLedger(prepared(new Map()))
  assert.equal(empty.text, '')
  assert.deepEqual(empty.stats, { files: 0, commands: 0, failures: 0, artifacts: 0 })

  const readOnly = new Map([
    [1, call('c1', 'read', { file_path: '/root/workspace/README.md' })],
    [2, result('c1', 'content')],
  ])
  const ledger = collectOperationLedger(prepared(readOnly))
  assert.equal(ledger.text, '')
  assert.equal(ledger.stats.files, 0)
  assert.equal(ledger.stats.artifacts, 0)
})

test('命令里的密钥被脱敏', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'curl --token abc123 https://example.test' })],
    [2, result('c1', 'ok')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.doesNotMatch(ledger.text, /abc123/)
  assert.match(ledger.text, /命令：curl ×1/)
})

test('超预算按优先级截断，不超行数/字符', () => {
  const events = new Map()
  for (let i = 0; i < 20; i += 1) {
    events.set(i * 2 + 1, call(`c${i}`, 'write', { file_path: `/root/workspace/file-${i}.js` }))
    events.set(i * 2 + 2, result(`c${i}`, 'ok'))
  }
  const ledger = collectOperationLedger(prepared(events))
  assert.ok(ledger.rows.length <= MAX_LEDGER_ROWS)
  assert.ok(ledger.text.length <= MAX_LEDGER_CHARS)
  assert.match(ledger.text, /文件：/)
})

test('prependEntry 把账本放在最前', () => {
  const entries = [{ seq: 9, kind: 'raw', text: 'old' }]
  const out = prependEntry(entries, '[本次操作]\n- x', 1, 'ledger')
  assert.equal(out[0].kind, 'ledger')
  assert.equal(out[1].text, 'old')
  assert.equal(prependEntry(entries, '', 1).length, 1)
})

test('session 只有 events 数组时也能读', () => {
  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'write', arguments: { file_path: 'a.js' } } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } } },
  ]
  const ledger = collectOperationLedger({ shadowedSeqs: [1, 2], session: { events } })
  assert.match(ledger.text, /文件：.*a\.js/)
})

test('「0 fail」不算失败', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'node --test' })],
    [2, result('c1', '178 tests pass, 0 fail')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.equal(ledger.stats.failures, 0)
  assert.doesNotMatch(ledger.text, /失败：/)
})

test('写 README.md 算文件，不算产物；硬上限不可越', () => {
  const events = new Map([
    [1, call('c1', 'write', { file_path: 'README.md' })],
    [2, result('c1', 'ok')],
  ])
  const ledger = collectOperationLedger(prepared(events), { maxRows: 99, maxChars: 9999 })
  assert.match(ledger.text, /文件：.*README\.md/)
  assert.doesNotMatch(ledger.text, /产物：/)
  assert.ok(ledger.rows.length <= 8)
  assert.ok(ledger.text.length <= 480)
})

test('Authorization: Bearer 也不漏', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'curl -H "Authorization: Bearer abc123" https://example.test' })],
    [2, result('c1', 'ok')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.doesNotMatch(ledger.text, /abc123/)
})


test('文本里出现 failures 但 isError=false，不算失败', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'grep -n failures file.txt' })],
    [2, result('c1', '41: failures), but the summarization step is replaced')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.equal(ledger.stats.failures, 0)
  assert.doesNotMatch(ledger.text, /失败：/)
})

test('isError=true 即使文本没有 error/fail 也算失败', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'node missing.mjs' })],
    [2, result('c1', 'command exited 1', true)],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.equal(ledger.stats.failures, 1)
  assert.match(ledger.text, /失败：command exited 1/)
})

test('按 start/end 扫窗口，不依赖 shadowedSeqs 是否含工具事件', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'node --test' })],
    [2, result('c1', '178 tests pass')],
  ])
  const ledger = collectOperationLedger({ start: 1, end: 2, shadowedSeqs: [1], session: { eventAt: (seq) => events.get(seq) } })
  assert.match(ledger.text, /命令：node ×1/)
  assert.equal(ledger.stats.commands, 1)
})

test('present 出来的 md 只进文件，不进产物', () => {
  const events = new Map([
    [1, call('c1', 'present', { files: [{ path: '/tmp/CHANGES.md' }, { path: '/tmp/pkg.tgz' }] })],
    [2, result('c1', 'presented')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.match(ledger.text, /文件：.*CHANGES\.md/)
  assert.match(ledger.text, /产物：.*pkg\.tgz/)
  assert.doesNotMatch(ledger.text, /产物：.*CHANGES\.md/)
  assert.equal(ledger.stats.artifacts, 1)
})

test('同一失败文本重复出现时，展示最新那一条', () => {
  const events = new Map([
    [1, call('c1', 'bash', { command: 'node missing.mjs' })],
    [2, result('c1', 'Error: module not found', true)],
    [3, call('c2', 'bash', { command: 'node missing.mjs' })],
    [4, result('c2', 'Error: module not found', true)],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.equal(ledger.stats.failures, 2)
  assert.match(ledger.text, /（seq 4）/)
  assert.doesNotMatch(ledger.text, /（seq 2）/)
})

test('同一产物路径重复出现时，记最新 seq', () => {
  const events = new Map([
    [1, call('c1', 'present', { path: '/tmp/out.tgz' })],
    [2, result('c1', 'ok')],
    [3, call('c2', 'present', { path: '/tmp/out.tgz' })],
    [4, result('c2', 'ok')],
  ])
  const ledger = collectOperationLedger(prepared(events))
  assert.match(ledger.text, /产物：.*out\.tgz（seq 3）/)
})
