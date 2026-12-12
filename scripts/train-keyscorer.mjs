/**
 * 训关键词打分器（离线，谷时跑）。
 *
 * 标签用弱监督：块之后 N 个提问里出现过的词记正例，其余候选词记负例。
 * 模型是逻辑回归（特征见 scripts/keyscore-features.mjs），纯 JS SGD，不依赖第三方库。
 * 按会话切分训练/测试，避免同一场对话同时进两边。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { candidatesOf, ranks, FEATURES } from './keyscore-features.mjs'
import { segmentChinese, chineseKeywords } from '../lib/segment.js'

const DATA = process.argv[2] || '/tmp/keyword-dataset.jsonl'
const OUT = process.argv[3] || '/tmp/keyscorer-weights.json'
const HORIZON = Number(process.argv[4] ?? 3)

const rows = readFileSync(DATA, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
const rankTable = ranks()

/** 打弱标签：块之后 HORIZON 条提问里出现过的词 = 正例。 */
function labelOf(row) {
  // 之后几条提问里"真的被切出来"的词才算正例——查询也要过分词器，
  // 否则拿整段中文去和词比，永远比不上（第一版就是这么错的，正例只有 0.14%）。
  const said = new Set()
  for (const query of row.laterQueries.slice(0, HORIZON)) {
    for (const word of segmentChinese(query).words) said.add(word)
  }
  const candidates = candidatesOf(row, rankTable)
  return candidates.map((c) => ({ ...c, y: said.has(c.word) ? 1 : 0 }))
}

/** 按块分组，评估 recall@k（一块里正例有几个、前 k 名捞到几个）。 */
function groupByBlock(rowsIn, labeler) {
  const groups = []
  for (const row of rowsIn) {
    const labeled = labeler(row)
    if (labeled.length === 0) continue
    groups.push({ row, items: labeled })
  }
  return groups
}

/** 现役规则（次数 × 稀有度 × 长词加成）的 baseline：直接调运行时那支 chineseKeywords。 */
function baselineAt(groups, k) {
  let hit = 0, total = 0
  for (const group of groups) {
    if (!group.items.some((item) => item.y === 1)) continue
    total += 1
    const top = new Set(chineseKeywords(String(group.row.text ?? ''), k))
    if (group.items.some((item) => item.y === 1 && top.has(item.word))) hit += 1
  }
  return total === 0 ? 0 : hit / total
}

function recallAt(groups, k) {
  let hit = 0, total = 0
  for (const group of groups) {
    const pos = group.items.filter((item) => item.y === 1)
    if (pos.length === 0) continue
    total += 1
    const top = [...group.items].sort((a, b) => scoreOf(b.features) - scoreOf(a.features)).slice(0, k)
    if (top.some((item) => item.y === 1)) hit += 1
  }
  return total === 0 ? 0 : hit / total
}

const bySession = new Map()
for (const row of rows) {
  if (!bySession.has(row.session)) bySession.set(row.session, [])
  bySession.get(row.session).push(row)
}
const sessions = [...bySession.keys()].sort()
const testSessions = new Set(sessions.slice(-Math.max(1, Math.round(sessions.length * 0.25))))

const train = []
const test = []
for (const [session, list] of bySession) {
  for (const row of list) {
    const labeled = labelOf(row)
    if (labeled.length === 0) continue
    for (const item of labeled) (testSessions.has(session) ? test : train).push(item)
  }
}

/** 逻辑回归：SGD + L2。 */
function sigmoid(z) { return 1 / (1 + Math.exp(-z)) }
const w = new Array(FEATURES.length).fill(0)
const LR = 0.15
const L2 = 1e-4
const EPOCHS = 12
for (let epoch = 0; epoch < EPOCHS; epoch += 1) {
  for (const item of train) {
    const x = item.features
    const z = x.reduce((sum, value, i) => sum + value * w[i], 0)
    const p = sigmoid(z)
    const g = p - item.y
    for (let i = 0; i < w.length; i += 1) w[i] -= LR * (g * x[i] + L2 * w[i])
  }
}

const scoreOf = (features) => sigmoid(features.reduce((sum, value, i) => sum + value * w[i], 0))

/** 评估：把候选按分数排序，看正例有没有进前 k。 */
function evalSet(items, name) {
  const byBlock = new Map()
  let index = 0
  for (const item of items) { if (!byBlock.has(index)) byBlock.set(index, []); byBlock.get(index).push(item); index += 1 }
  return { name, size: items.length }
}

const testGroups = groupByBlock(rows.filter((row) => testSessions.has(row.session)), labelOf)
const positives = train.filter((item) => item.y === 1).length + test.filter((item) => item.y === 1).length
console.log(JSON.stringify({
  blocks: rows.length,
  trainItems: train.length,
  testItems: test.length,
  positives,
  positiveRate: Number((positives / Math.max(1, train.length + test.length)).toFixed(4)),
  testSessions: [...testSessions],
}))

console.log(JSON.stringify({ baselineAt3: Number(baselineAt(testGroups, 3).toFixed(3)), baselineAt5: Number(baselineAt(testGroups, 5).toFixed(3)), recallAt1: Number(recallAt(testGroups, 1).toFixed(3)), recallAt3: Number(recallAt(testGroups, 3).toFixed(3)), recallAt5: Number(recallAt(testGroups, 5).toFixed(3)), testBlocks: testGroups.length }))

writeFileSync(OUT, JSON.stringify({ features: FEATURES, weights: w.map((v) => Number(v.toFixed(4))), horizon: HORIZON }, null, 2), 'utf8')
console.log('weights', JSON.stringify(w.map((v) => Number(v.toFixed(3)))))
