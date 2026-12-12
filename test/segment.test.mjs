import test from 'node:test'
import assert from 'node:assert/strict'
import { wordFreqs, segmentChinese, chineseKeywords } from '../lib/segment.js'

test('词表懒加载后非空，正常中文分词能保留专名/话题词', () => {
  assert.ok(wordFreqs().size > 1000)
  const words = chineseKeywords('峰谷时段与记忆体检索', 8)
  assert.ok(words.includes('峰谷'), words.join(' '))
  assert.ok(words.includes('检索'), words.join(' '))
})

test('词表缺失时退回 n-gram，不再把任意两字偶然组合当成未登录词', () => {
  const fallback = segmentChinese('了峰谷时段', new Map())
  assert.ok(fallback.words.includes('峰谷'), fallback.words.join(' '))
  assert.ok(!fallback.words.some((word) => word.includes('了')), fallback.words.join(' '))
  assert.ok(chineseKeywords('了峰谷时段', 8, new Map()).length > 0)
})

test('空文本与空词表不会抛错', () => {
  assert.deepEqual(segmentChinese('', new Map()), { words: [], unknown: new Set() })
  assert.deepEqual(chineseKeywords('', 8, new Map()), [])
})
