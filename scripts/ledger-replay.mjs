/**
 * 操作账本离线回放：给一个会话日志和 seq 区间，打印候选统计与六行结果。
 *
 * 用法：
 *   node scripts/ledger-replay.mjs <session.v4.jsonl.zstd> <from> <to>
 */
import { readFileSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { collectOperationLedger } from '../lib/operation-ledger.js'

const [sessionPath, fromArg, toArg] = process.argv.slice(2)
const from = Number(fromArg)
const to = Number(toArg)
if (sessionPath === undefined || !Number.isInteger(from) || !Number.isInteger(to) || from <= 0 || to < from) {
  console.error('usage: node scripts/ledger-replay.mjs <session.v4.jsonl.zstd> <from> <to>')
  process.exit(1)
}

const raw = zstdDecompressSync(readFileSync(sessionPath)).toString('utf8')
const bySeq = new Map()
for (const line of raw.split('\n')) {
  if (line === '') continue
  try {
    const event = JSON.parse(line)
    if (Number.isInteger(event.seq)) bySeq.set(event.seq, event)
  } catch {
    /* 坏行跳过 */
  }
}

const ledger = collectOperationLedger({
  start: from,
  end: to,
  session: { eventAt: (seq) => bySeq.get(seq) },
})
console.log(JSON.stringify({ stats: ledger.stats, from: ledger.from, to: ledger.to, rows: ledger.rows.length }, null, 2))
console.log(ledger.text === '' ? '(empty)' : ledger.text)
