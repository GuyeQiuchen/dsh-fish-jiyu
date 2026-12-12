/**
 * 关键词打分用的特征（离线训练与运行时共用同一套定义）。
 *
 * 一个候选词的特征：
 *   inUser     出现在"主人那句话"里（1/0）
 *   count      在块里出现几次（取 log）
 *   rank       词表排名（取 log，越小越常见）
 *   len        词长（2/3/4）
 *   first      首次出现的位置（相对开头，0~1）
 *   hasDigit   含数字/字母（版本号、区间这类硬词）
 */
import { wordFreqs, segmentChinese } from '../lib/segment.js'

export const FEATURES = ['bias', 'inUser', 'logCount', 'logRank', 'len', 'first', 'hasDigit']

/** 词表排名（越常见越靠前）；不在词表里返回一个大数。 */
export function rankOf(word, ranks) {
  return ranks.get(word) ?? 1e6
}

/** 从分词语料里算候选词与特征。 */
export function candidatesOf(block, ranks, limit = 24) {
  const userWords = new Set(segmentChinese(String(block.userText ?? '')).words)
  const words = segmentChinese(String(block.text ?? '')).words
  const stat = new Map()
  words.forEach((word, index) => {
    if (Array.from(word).length < 2) return
    const hit = stat.get(word) ?? { count: 0, first: index / Math.max(1, words.length) }
    hit.count += 1
    stat.set(word, hit)
  })
  const out = []
  for (const [word, hit] of stat) {
    const rank = rankOf(word, ranks)
    out.push({
      word,
      features: [
        1,
        userWords.has(word) ? 1 : 0,
        Math.log1p(hit.count),
        Math.log10(rank + 10),
        Array.from(word).length,
        hit.first,
        /[0-9A-Za-z]/.test(word) ? 1 : 0,
      ],
    })
  }
  out.sort((a, b) => b.features[2] - a.features[2] || a.features[3] - b.features[3])
  return out.slice(0, limit)
}

/** 词表排名表（懒加载一次）。 */
let ranksCache = null
export function ranks() {
  if (ranksCache !== null) return ranksCache
  const freq = wordFreqs()
  ranksCache = new Map([...freq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .map(([word], index) => [word, index + 1]))
  return ranksCache
}
