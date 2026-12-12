/**
 * 中文分词（无依赖）：词典来自 jieba 常用词表（约 2 万条，`lib/data/zh-words.txt.br`），
 * 前置最大匹配，匹配不上的连续单字合成一个块；词表不可用时退回 n-gram。
 *
 * 为什么要有这个（2026-12-11）：原来用 2–4 字滑窗当"关键词"，切出来是「体检」「忆体」
 * 「包测」「上次说错」这种跨词碎片，读的人根本认不出这一段在说什么。
 * 有了词表，'记忆体'/'检索'/'峰谷' 才能整词出来；词表里没有的（'谷时'）走"单字合并"也能成词。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

/** 虚字：出现在"未登录字"里就说明这条边界切错了，别拼成词。 */
const FUNCTION_CHARS = new Set(Array.from('的了着过是在和与及而或就都也很更才又还则之其这那有个把被让使对向从到为以于吗呢吧啊呀哦嗯你我他她它们给得地要能会可不没上下里中说做用看走来到去'))

let cache = null

/** 读词表（懒加载，只读一次）：`word -> 词频桶（0-9，越大越常见）`。 */
export function wordFreqs() {
  if (cache !== null) return cache
  cache = new Map()
  try {
    const file = path.join(import.meta.dirname, 'data', 'zh-words.txt.br')
    const text = brotliDecompressSync(readFileSync(file)).toString('utf8')
    for (const line of text.split('\n')) {
      if (line.length < 3) continue
      // 每行「词+一位数字」：数字是 log10(词频) 的桶（9=最常见），只用来算稀有度。
      const bucket = Number(line.slice(-1))
      if (!Number.isFinite(bucket)) continue
      cache.set(line.slice(0, -1), bucket)
    }
  } catch {
    // 词表丢了就退回不分词（调用方会退回按字切块），不能让压缩失败。
    cache = new Map()
  }
  return cache
}

/** 虚词/代词/量词这类不承载话题的词：分词后直接丢，不进关键词。 */
const STOP = new Set([
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '什么', '怎么', '为什么', '因为', '所以',
  '但是', '不过', '然后', '还是', '或者', '如果', '就是', '不是', '没有', '可以', '应该', '需要',
  '现在', '刚才', '上次', '下次', '今天', '明天', '昨天', '时候', '地方', '东西', '事情', '问题',
  '一个', '两个', '三个', '几个', '多少', '一些', '一下', '一点', '其实', '其他', '另外', '这样',
  '那样', '这里', '那里', '哪里', '自己', '大家', '它们', '知道', '觉得', '看到', '收到', '开始',
  '继续', '已经', '还有', '而且', '以及', '并且', '虽然', '仍然', '一样', '直接', '到底', '真的',
  '好的', '的确', '确实', '主要', '基本', '完全', '整个', '部分', '一直', '主动',
])

/**
 * 词表丢失/损坏时的兼容退化：重新使用旧的 2–4 字滑窗，而不是把大量
 * “恰好两个非虚字”的偶然组合当成未登录词。该路径只在 freq.size === 0 时触发。
 * @param text - 原文。
 * @returns 与正常分词相同的形状。
 */
function fallbackSegments(text) {
  const counts = new Map()
  for (const run of String(text ?? '').match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= run.length; i += 1) {
        const chunk = run.slice(i, i + n)
        if (Array.from(chunk).some((ch) => FUNCTION_CHARS.has(ch))) continue
        counts.set(chunk, (counts.get(chunk) ?? 0) + 1)
      }
    }
  }
  if (counts.size === 0) return { words: [], unknown: new Set() }
  const frequent = [...counts.entries()].filter(([, count]) => count >= 2)
  if (frequent.length === 0) {
    const words = [...counts.keys()].filter((word) => Array.from(word).length === 2)
    return { words, unknown: new Set(words) }
  }
  const containedBy = new Map()
  for (const [other, otherCount] of frequent) {
    for (let length = 2; length < other.length; length += 1) {
      for (let i = 0; i + length <= other.length; i += 1) {
        const part = other.slice(i, i + length)
        containedBy.set(part, Math.max(containedBy.get(part) ?? 0, otherCount))
      }
    }
  }
  const words = frequent
    .filter(([word, count]) => (containedBy.get(word) ?? 0) < count)
    .map(([word]) => word)
  return { words, unknown: new Set(words) }
}

/**
 * 切词：返回 `{ words: [...], unknown: Set }`。
 * unknown 里是词表里没有、靠"连续单字合并"得到的词——这类词往往是新词/专名，信息量高。
 * @param text - 一段中文文本。
 * @param freq - 可选词频表；传入空 Map 可确定性测试词表缺失时的退化路径。
 * @returns {{ words: string[], unknown: Set<string> }}
 */
export function segmentChinese(text, freq = wordFreqs()) {
  if (freq.size === 0) return fallbackSegments(text)
  const words = []
  const unknown = new Set()
  const runs = String(text ?? '').match(/[\u4e00-\u9fff]+/g) ?? []
  for (const run of runs) {
    let i = 0
    let singles = ''
    // 只把"恰好两个连续未登录字"合成新词（谷时/峰谷/包测这种）；
    // 更长的连续单字（了峰谷时段）一律丢掉——那多半是切错了边界，不是词。
    const flush = () => {
      const chars = Array.from(singles)
      if (chars.length === 2 && !chars.some((ch) => FUNCTION_CHARS.has(ch))) {
        words.push(singles)
        unknown.add(singles)
      }
      singles = ''
    }
    while (i < run.length) {
      let matched = ''
      for (let n = Math.min(4, run.length - i); n >= 2; n -= 1) {
        const chunk = run.slice(i, i + n)
        if (freq.has(chunk)) {
          matched = chunk
          break
        }
      }
      if (matched === '') {
        // 碰到虚字就先结算前面的未登录字（'包测了' 不能拼成一个"词"）
        if (FUNCTION_CHARS.has(run[i])) {
          flush()
          i += 1
          continue
        }
        singles += run[i]
        i += 1
        continue
      }
      flush()
      words.push(matched)
      i += matched.length
    }
    flush()
  }
  return { words: words.filter((word) => !STOP.has(word)), unknown }
}

/**
 * 中文关键词候选：按「出现次数 × 稀有度」打分。
 * 稀有度取 `1 / log10(词频 + 10)`：越少见的词越能定位到具体这件事（「阈值」比「我们」有用）。
 * @param text - 文本。
 * @param max - 最多几个。
 * @param freq - 可选词频表（用于测试与嵌入式调用）。
 * @returns 关键词数组（已去重、按分数降序）。
 */
export function chineseKeywords(text, max = 8, freq = wordFreqs()) {
  const { words, unknown } = segmentChinese(text, freq)
  const counts = new Map()
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
  const scored = []
  for (const [word, count] of counts) {
    const bucket = freq.get(word)
    // 稀有度：词频桶越小越稀有（越能定位到具体这件事）；未登录词（自己拼出来的新词）
    // 给中间分——它们常是专名（峰谷/谷时），但也可能是切错边界的碎片。
    const rarity = bucket === undefined ? 1.6 : 1 + (9 - bucket) / 9
    const lengthBonus = Array.from(word).length >= 3 ? 1.2 : 1
    scored.push([word, count * rarity * lengthBonus])
  }
  scored.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  return scored.slice(0, Math.max(0, max)).map(([word]) => word)
}
