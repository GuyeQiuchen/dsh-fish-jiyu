#!/usr/bin/env node
/**
 * 小切离线影子：全量重放历史会话，只计算不写入。
 *
 * 用法：
 *   node scripts/tool-prune-offline-shadow.mjs <session.v4.jsonl.zstd> [maxTurns]
 *
 * 产出：
 *   /tmp/tool-prune/offline-shadow.jsonl
 *   /tmp/tool-prune/offline-shadow.md
 */
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { createZstdDecompress } from 'node:zlib'
import { createInterface } from 'node:readline'
import { foldSurface } from '@deepseek-ai/dsh-session'
import { estimateEntryTokens } from '../lib/compiler/tokens.js'
import { selectTurnPrunings } from '../lib/tool-prune.js'

const logPath = process.argv[2]
const maxTurns = Math.max(1, Number(process.argv[3] ?? 200) || 200)
if (!logPath) {
  console.error('usage: node scripts/tool-prune-offline-shadow.mjs <session.v4.jsonl.zstd> [maxTurns]')
  process.exit(2)
}

const events = []
const rl = createInterface({ input: createReadStream(logPath).pipe(createZstdDecompress()), crlfDelay: Infinity })
for await (const line of rl) {
  if (!line.trim()) continue
  let event
  try { event = JSON.parse(line) } catch { continue }
  if (Number.isInteger(event?.seq)) events.push(event)
}

const bySeq = new Map(events.map((event) => [event.seq, event]))
const turnEnds = events
  .filter((event) => event.type === 'turn/end' && Number.isInteger(event.data?.turn))
  .slice(-maxTurns)

function messageText(event) {
  const content = event?.data?.message?.content ?? event?.data?.content ?? []
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

function tokensOf(seq) {
  const event = bySeq.get(seq)
  return event === undefined ? 0 : Math.ceil(estimateEntryTokens(messageText(event)))
}

const rows = []
let writes = 0
for (const end of turnEnds) {
  const turn = end.data.turn
  // 以这个 turn/end 为边界折叠 surface；只读，不修改日志。
  let folded
  try {
    folded = foldSurface(events.slice(0, end.seq + 1))
  } catch (error) {
    rows.push({ turn, error: String(error?.message ?? error) })
    continue
  }
  const surface = { nodes: [...folded.nodes] }
  const session = { snapshotEvents: () => events, surface }
  const result = selectTurnPrunings(session, turn)
  const turnToolSeqs = surface.nodes.filter((seq) => bySeq.get(seq)?.type === 'tool/result' && Number(bySeq.get(seq)?.data?.turn) === turn)
  const totalToolTokens = turnToolSeqs.reduce((sum, seq) => sum + tokensOf(seq), 0)
  const firstSeq = result.selected[0]?.seq
  let prefixTokens = 0
  let tailTokens = 0
  if (firstSeq !== undefined) {
    const startIdx = surface.nodes.indexOf(firstSeq)
    for (let i = 0; i < surface.nodes.length; i += 1) {
      if (i < startIdx) prefixTokens += tokensOf(surface.nodes[i])
      else tailTokens += tokensOf(surface.nodes[i])
    }
  }
  const prefixShare = prefixTokens + tailTokens > 0 ? prefixTokens / (prefixTokens + tailTokens) : 0
  const gainOk = result.savedTotal >= 800 && result.savedTotal >= 0.35 * tailTokens && prefixShare >= 0.5
  rows.push({
    turn,
    candidates: result.candidates.length,
    selected: result.selected.length,
    savedTokens: result.savedTotal,
    totalToolTokens,
    prefixTokens,
    tailTokens,
    prefixShare: Number(prefixShare.toFixed(3)),
    gainOk,
    seqs: result.selected.map((item) => item.seq),
    tools: result.selected.map((item) => item.toolName),
    digests: result.selected.map((item) => item.digest),
  })
}

const outDir = '/tmp/tool-prune'
mkdirSync(outDir, { recursive: true })
const jsonlPath = `${outDir}/offline-shadow.jsonl`
const mdPath = `${outDir}/offline-shadow.md`
writeFileSync(jsonlPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
const active = rows.filter((row) => row.selected > 0)
const gain = active.filter((row) => row.gainOk)
const lines = [
  '# 小切离线影子',
  '',
  `日志：${logPath}`,
  `回合：${rows.length}`,
  `有候选：${active.length}`,
  `过收益门槛：${gain.length}`,
  `写入：${writes}`,
  '',
  '| turn | 候选 | 选中 | 省 token | 工具 token | prefixShare | 收益门槛 |',
  '|---:|---:|---:|---:|---:|---:|---|',
]
for (const row of active) lines.push(`| ${row.turn} | ${row.candidates} | ${row.selected} | ${row.savedTokens} | ${row.totalToolTokens} | ${row.prefixShare} | ${row.gainOk ? 'pass' : 'no'} |`)
writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf8')
console.log(JSON.stringify({ jsonlPath, mdPath, turns: rows.length, active: active.length, gain: gain.length, saved: active.reduce((sum, row) => sum + row.savedTokens, 0), writes }, null, 2))
