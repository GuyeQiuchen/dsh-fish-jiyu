> **开发线版本 `1.4.2.neo.1`，不可发布。** 本版本是在 `1.4.2.neo` 之上的**缺陷修复迭代**，handoff 层仍未验收（默认 off）。验证通过后去掉 `.neo` 后缀、升为 1.4.3 再发。

# 1.4.2.neo.1 · 缺陷修复（2026-12-06）

针对 `1.4.2.neo-20261206` 包审查确认的 bug 逐项修复，全部在 Windows 11 / Node 22 上实测验证。修复后全量测试 **250 项：248 过 / 0 败 / 2 跳过**（两个符号链接测试在无开发者模式的 Windows 上优雅跳过）。

## 运行 / 功能修复

- **B1 重复安装自检 Windows 失效**（`lib/engine/shadow-check.js`）：`new URL(moduleUrl).pathname` 在 Windows 返回 `/C:/...`，改用 `fileURLToPath`。修复后能认出旧版本副本并报警。
- **B2 小切"默认 on"未生效**（`lib/tool-prune.js`）：`resolveToolPruneConfig` 兜底由写死 `'off'` 改为跟随 `TOOL_PRUNE_DEFAULTS.mode`（on）。未知/拼错的 mode 仍按 off。**行为变化：小切现在真正默认开启**；`toolPrune: { mode: 'off' }` 可关。同步更新对应测试断言。
- **B3 install.ps1 bundles 数组写坏**（`install.ps1`）：vcc 为末位时递减区间导致 vcc 重复，改用 `List.Insert`。
- **B4 setup.mjs / install.sh 引擎加载自检 Windows 必败**（`scripts/setup.mjs`）：裸 Windows 路径当 ESM import 说明符抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME`，改用 `pathToFileURL`。修复后自检能真正执行 import 并如实诊断。
- **B5 pwsh 缺少 bash 的保护规则**（`lib/tool-prune.js`）：exit-0 门槛与命令分类扩展到 pwsh。`pwsh npm test` / `git diff` 等受保护命令、无退出码的结果不再被误切。
- **B6 关键词行新格式导致分档误标**（`lib/linear.js`）：分档重检测改为按「是否以『原文按 seq 取回』收尾」区分关键词行与事实/指针行，兼容带话题前缀的新格式。
- **B7 install.ps1 只在显式 disabled:false 时禁用 vcc**（`install.ps1`）：补充对无 disabled 字段（默认启用）的 vcc 行插入 `disabled: true`。

## 测试修复

- **T1**（`test/portability.test.mjs`）：子进程 import 改用 `pathToFileURL`，Windows 上不再因裸路径失败。
- **T2**（`test/report-truth.test.mjs`、`test/setup.test.mjs`）：符号链接测试在 EPERM/EACCES（Windows 未开开发者模式）时 `t.skip` 而非失败。

## 文档 / 包装修正

- **D1**：README 测试说明改为"随附 test/、全量 250 项"；`package.json.files` 加入 `test`，打包内容与文档一致。
- **D2**：`install.ps1` 末尾提示不再引用未随包发布的 `sync-to-profile.ps1`，改为"re-run this script"。
- **D3**：DETAIL.md 卸载说明如实标注 basic 兜底与 local-packages 清理仅在 `uninstall.sh`。
- **D4**：README / DETAIL 的 `jiyu_search` 说明改为"默认搜全部事件，`all` 只切换标注口径"。
- **D5**（`lib/report.js`）：`TIER_REASONS` 补 `handoff: '边界交接'`，handoff 块的分档理由不再为空。

## 已知遗留（未在本版改动，见修复方案报告）

- 指针块分档：只剩指针的块仍被标成事实行（tier 1），需新增"指针"档并配套报告/测试改动，属设计决策，未纳入本次最小修复。
- M 类低风险观察（handoff 排序注释、readRange 中途 offset、capLine 代理对、调试路径默认值等）保留为建议，未改动。

## 验证

```
node --test test/*.test.mjs        # 250 项：248 过 / 0 败 / 2 跳过
node --check（67 个 JS/MJS 文件）   # 全部通过
install.ps1                        # 纯 ASCII（PS 5.1 约束）、语法解析 0 错误
```