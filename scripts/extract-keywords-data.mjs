/**
 * 抽关键词分类器的训练数据（谷时批处理，不进运行时）。
 *
 * 只取「会从事实行降到关键词行」的块：按引擎的定档规则，块按距离排名，
 * 排名靠后那一半才是关键词行——所以取每个会话里靠后的块，而不是全部。
 *
 * 输出 JSONL，一行一块：`{ session, from, to, text, laterQueries }`
 *   text          这一块的原文（用户那句 + 我的回答，按 seq 拼）
 *   laterQueries  同一会话里，这一块之后用户说过的话（弱监督的正例来源）
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const HOME = process.env.DSH_HOME || '/root/.dsh'
const SESSIONS = path.join(HOME, 'sessions')
const OUT = process.argv[2] || '/tmp/keyword-dataset.jsonl'
const MAX_SESSIONS = Number(process.argv[3] ?? 200)

/** 解压并解析一个会话文件。 */
function readSession(file) {
  let text
  if (file.endsWith('.zstd')) {
    text = execFileSync('zstd', ['-dc', file], { maxBuffer: 1 << 30 }).toString('utf8')
  } else {
    text = readFileSync(file, 'utf8')
  }
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try { events.push(JSON.parse(line)) } catch { /* 坏行丢掉 */ }
  }
  return events
}

/** 从事件里挑出人话（用户真打的字 + 我的回答正文），按 seq 排好。 */
function dialogueOf(events) {
  const out = []
  for (const event of events) {
    const type = String(event?.type ?? '')
    if (type !== 'user/message' && type !== 'assistant/message') continue
    // 两种形状：用户消息正文在 data.content，助手消息在 data.message.content。
    const data = event?.data ?? {}
    const content = Array.isArray(data?.content) ? data.content : (Array.isArray(data?.message?.content) ? data.message.content : [])
    if (content.length === 0) continue
    const kind = String(data?.source?.kind ?? data?.message?.source?.kind ?? '')
    if (type === 'user/message' && kind !== 'user') continue
    const text = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text.trim())
      .filter((block) => block !== '' && !block.startsWith('<'))
      .join('\n')
    if (text === '') continue
    out.push({ seq: Number(event.seq), role: type === 'user/message' ? 'user' : 'assistant', text })
  }
  return out
}

/** 切块：用户说一句开一块。 */
function blocksOf(dialogue) {
  const blocks = []
  let current = null
  for (const node of dialogue) {
    if (node.role === 'user') {
      current = { from: node.seq, items: [node] }
      blocks.push(current)
    } else if (current !== null) {
      current.items.push(node)
    }
  }
  for (const block of blocks) {
    block.to = block.items[block.items.length - 1].seq
    block.text = block.items.map((item) => item.text).join('\n')
    block.userText = block.items[0].text
  }
  return blocks
}

const files = []
for (const dir of readdirSync(SESSIONS)) {
  const full = path.join(SESSIONS, dir)
  if (!statSync(full).isDirectory()) continue
  for (const name of readdirSync(full)) {
    const file = path.join(full, name, 'session.v4.jsonl.zstd')
    if (existsSync(file)) files.push(file)
  }
}
files.sort((a, b) => statSync(b).size - statSync(a).size)
const picked = files.slice(0, MAX_SESSIONS)

const lines = []
let sessions = 0
for (const file of picked) {
  let events
  try { events = readSession(file) } catch { continue }
  const dialogue = dialogueOf(events)
  const blocks = blocksOf(dialogue)
  if (blocks.length < 6) continue
  sessions += 1
  // 只取"会落到关键词行"的块：排名后一半（引擎里 rank ≥ 0.5 就是关键词行）
  const start = Math.floor(blocks.length / 2)
  const queries = dialogue.filter((node) => node.role === 'user')
  for (let i = start; i < blocks.length; i += 1) {
    const block = blocks[i]
    const later = queries.filter((query) => query.seq > block.to).map((query) => query.text).slice(0, 20)
    if (later.length === 0) continue
    lines.push(JSON.stringify({ session: path.basename(path.dirname(file)), from: block.from, to: block.to, userText: block.userText, text: block.text, laterQueries: later }))
  }
}
writeFileSync(OUT, `${lines.join('\n')}\n`, 'utf8')
console.log(JSON.stringify({ out: OUT, sessions, blocks: lines.length }))
