/** 报告里的操作账本字段与文本。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeReport, reportText } from '../lib/report.js'

test('报告记 ledger / ledgerTokens，constraints 保留 null', () => {
  const ledger = {
    rows: [{ kind: 'files', text: '文件：app.js（seq 1）', seq: 1 }],
    stats: { files: 1, commands: 0, failures: 0, artifacts: 0 },
  }
  const report = makeReport({
    before: 1000,
    after: 120,
    ledger,
    ledgerTokens: 20,
    stats: { blocks: 1 },
  })
  assert.deepEqual(report.ledger, ledger)
  assert.equal(report.summary.ledgerTokens, 20)
  assert.equal(report.constraints, null)
  assert.match(reportText(report), /操作 1 条：文件 1，命令 0，失败 0，产物 0/)
})

test('旧报告有 constraints 时仍能渲染，不误报 ledger', () => {
  const report = makeReport({ constraints: { rows: [{ text: 'x' }], carried: 1, fresh: 0 } })
  const text = reportText(report)
  assert.match(text, /约束 1 条：继承 1，新抽 0/)
  assert.doesNotMatch(text, /操作 \d+ 条/)
})
