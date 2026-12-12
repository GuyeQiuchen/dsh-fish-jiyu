import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

// Windows 的 cmd 不会展开 `test/*.test.mjs`，Node 也不把目录当测试文件。
// 在这里显式枚举，保证 npm test 在 Windows / macOS / Linux 上跑的是同一批测试。
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const testDir = join(root, 'test')
const files = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => join(testDir, name))

if (files.length === 0) {
  console.error('No *.test.mjs files found.')
  process.exit(1)
}

const args = ['--test']
if (process.env.NODE_TEST_REPORTER) args.push(`--test-reporter=${process.env.NODE_TEST_REPORTER}`)
args.push(...files)
const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
