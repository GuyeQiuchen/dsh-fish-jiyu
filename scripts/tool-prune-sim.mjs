#!/usr/bin/env node
/**
 * 小切历史模拟：只读会话日志，按 turn 统计“如果裁会怎样”。
 * 不写会话、不写插件状态、不调模型。
 *
 * 注意：这里只模拟候选、条数和每轮 token 预算，不套生产的收益门槛
 * （minSaved / saved >= 0.35×tail / prefixShare），所以结果会比线上实际多。
 *
 * 用法：
 *   node scripts/tool-prune-sim.mjs <session.v4.jsonl.zstd> [turns=20]
 */
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { createZstdDecompress } from 'node:zlib'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { estimateEntryTokens } from '../lib/compiler/tokens.js'
import { selectTurnPrunings } from '../lib/tool-prune.js'

const logPath = process.argv[2]
const limit = Math.max(1, Number(process.argv[3] ?? 20) || 20)
if (!logPath) {
  console.error('usage: node scripts/tool-prune-sim.mjs <session.v4.jsonl.zstd> [turns=20]')
  process.exit(2)
}

const events = []
const rl = createInterface({ input: createReadStream(logPath).pipe(createZstdDecompress()), crlfDelay: Infinity })
for await (const line of rl) {
  if (!line.trim()) continue
  let event
  try { event = JSON.parse(line) } catch { continue }
  if (event?.type === 'session' || Number.isInteger(event?.seq)) events.push(event)
}
const session = { snapshotEvents: () => events }
const turns = events
  .filter((event) => event.type === 'turn/end' && Number.isInteger(event.data?.turn))
  .map((event) => event.data.turn)
  .slice(-limit)

const rows = []
for (const turn of turns) {
  const result = selectTurnPrunings(session, turn)
  const turnEvents = events.filter((event) => Number(event.data?.turn) === turn && event.type === 'tool/result')
  const totalToolTokens = turnEvents.reduce((sum, event) => {
    const text = (event.data?.message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n')
    return sum + Math.ceil(estimateEntryTokens(text))
  }, 0)
  rows.push({
    turn,
    candidates: result.candidates.length,
    selected: result.selected.length,
    savedTokens: result.savedTotal,
    totalToolTokens,
    savedShare: totalToolTokens > 0 ? Number((result.savedTotal / totalToolTokens).toFixed(3)) : 0,
    seqs: result.selected.map((item) => item.seq),
    tools: result.selected.map((item) => item.toolName),
    digests: result.selected.map((item) => item.digest),
  })
}

const outDir = '/tmp/tool-prune'
mkdirSync(outDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const jsonPath = path.join(outDir, `sim-${stamp}.json`)
const mdPath = path.join(outDir, `sim-${stamp}.md`)
writeFileSync(jsonPath, JSON.stringify({ logPath, turns: limit, gainGate: 'not-modeled', rows }, null, 2), 'utf8')
const lines = ['# 小切历史模拟', '', `日志：${logPath}`, `回合：${turns.length}`, '收益门槛：未模拟（线上会按 minSaved / 0.35×tail / prefixShare 再筛）', '', '| turn | 候选 | 选中 | 省 token | 工具 token 占比 | seq |', '|---:|---:|---:|---:|---:|---|']
for (const row of rows) lines.push(`| ${row.turn} | ${row.candidates} | ${row.selected} | ${row.savedTokens} | ${(row.savedShare * 100).toFixed(1)}% | ${row.seqs.join(', ')} |`)
writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf8')
console.log(JSON.stringify({ jsonPath, mdPath, rows }, null, 2))
