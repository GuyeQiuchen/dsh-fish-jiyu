/**
 * 工具结果摘要的单元测试：只抽最像结论的一行，报错优先。
 */
import { resultDigest } from '../lib/linear.js'

let failures = 0
const run = (name, actual, expected) => {
  const ok = actual === expected
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`}`)
  if (!ok) failures += 1
}

run('空文本', resultDigest(''), '')
run('只有空白', resultDigest('  \n\t\n '), '')
run('单行', resultDigest('Created file'), 'Created file')
run('多行取末行', resultDigest('line one\nline two\nall done'), 'all done')
run('报错行优先于末行', resultDigest('start\nError: EPERM: operation not permitted\nfinished'), 'Error: EPERM: operation not permitted')
run('中文报错', resultDigest('开始\n失败：端口被占用\n结束'), '失败：端口被占用')
run('超长截断', resultDigest('x'.repeat(80)), `${'x'.repeat(47)}…`)
run('压平空白', resultDigest('a\nb   c'), 'b c')

const { resultDigest: again } = await import('../lib/linear.js')
run('模块可重复导入', typeof again, 'function')

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`)
process.exitCode = failures === 0 ? 0 : 1

// —— 失败结果紧凑摘要（2026-12-10 主人定，样例已确认）——
import { compactFailure as compactBase } from '../lib/linear.js'
const compact = (t) => compactBase(t)

run('空文本', compact(''), '')
run('子代理已满', compact('Error: subagent limit reached (active child limit: 20); wait'), '失败 · 子代理已满')
run('抓取失败', compact('Error: web fetch failed: TypeError: fetch failed'), '失败 · TypeError · 抓取失败')
run('文件不存在', compact("ENOENT: no such file or directory, open '/root/x/index.md.bak'"), '失败 · ENOENT · 文件不存在')
run('命令不存在（不重复类型）', compact('bash: line 1: rg: command not found'), '失败 · 命令不存在')
run('带文件行号', compact("TypeError: Cannot read properties of undefined (reading 'kind')\n  at f (/x/index.js:594:20)"), '失败 · TypeError · 读取空值 · index.js:594')
run('断言失败', compact('AssertionError [ERR_ASSERTION]: 卡片必须还有一行在上下文里'), '失败 · AssertionError · 卡片必须还有一行在上下文里')
