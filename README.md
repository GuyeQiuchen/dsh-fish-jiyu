# dsh-fish-jiyu

> English: Deterministic, zero-model context compaction for DeepSeek Harness. Recent turns stay verbatim, older turns become fact lines or keyword plus `seq` pointers, and folded text remains searchable and recallable.

> 聊得再久也找得回：不调模型，比模型压缩更省 token，三段式保留让内容过渡更平滑。

按时间远近把上下文投成三档：近段保原文，中段每块一行事实行，远段只剩关键词与 seq 指针。每轮从原始会话日志重新投影，不累积摘要链；被折叠的原文可用 `jiyu_search` / `jiyu_recall` / `jiyu_blocks` 按关键词或 seq 取回。

## 它做什么

上下文接近上限时，传统做法是把旧内容摘要成一段新文本。每压一次，就多一层转述，聊得越久，离原话越远。

鲫鱼不生成摘要链。它每轮从原始会话日志重新投影一次，把历史按距离分成三档渲染：

- **近段**：保留条目原文，接近原话；
- **中段**：每块一行事实行，写清标题、动过的工具、结果和收尾片段，单行有 token 上限；
- **远段**：关键词行，配一份全局关键词索引，指向块区间。

原文不会被删除，只是折叠。所以它有两个性质：不会累积失真；被折叠的内容仍可取回。

引擎和编译器都在本包：`lib/engine/`（触发、事务、保留区、surface）与 `lib/compiler/`（条目渲染、词元、噪声、检查点）。内核最初搬自 [dsh-compaction-vcc](https://github.com/tingfeng-droid/dsh-compaction-vcc)（MIT，TsFreddie / Tingfeng），0.4.29 起由本包接管维护，`lib/vcc/` 已删除；来源与偏离见 [`docs/vcc-fork.md`](docs/vcc-fork.md)。投影（`compile()`）一直是鲫鱼自己的。

需要 DSH 内核提供的四个包：`@deepseek-ai/dsh-compaction`、`dsh-llm`、`dsh-util-values`、`@deepseek-ai/schemastery`。这四个是宿主自带的，不用单独装。

- 设计取向（改代码先读）：[docs/ORIENTATION.md](docs/ORIENTATION.md)
- 详细说明（做什么、怎么回取、限制、验证数据）：[docs/DETAIL.md](docs/DETAIL.md)
- 测试：源码仓库 `npm test`（发布包不含 `test/`，跑测试请用源码仓库；当前全量 198 项）。

## 取回原文

压缩只折叠，不删除；原文都在会话日志里，三个只读工具负责把它取回来。它们不触发压缩、不改投影，删掉只是少了取回通道。

| 工具 | 用途 |
| --- | --- |
| `jiyu_search(query, limit, all)` | 按关键词在被压缩的原文里搜，返回 `seq` 和摘录，并标注「已折叠 / 在窗口内」 |
| `jiyu_recall(from, to, offset, maxChars)` | 按 `seq` 区间读回原文，默认 6000 字一页，页尾给下一页的 `offset` |
| `jiyu_blocks(tier, limit)` | 列最近一次压缩的块：档位、`seq` 区间、分档理由 |

典型用法：先在 `jiyu_search` 里搜到 `seq 3550`，再用 `jiyu_recall(3550, 3550)` 读回原话。不知道 `seq` 也能用，搜索会直接给。

## 操作账本

检查点最前面固定一块「本次操作」：只记这次压缩窗口里**实际做了什么**，不判断意义，也不继承上一代。

- **文件**：写过/改过/删过哪些文件；
- **命令**：跑过什么，重复命令只计数；
- **失败**：工具结果里报错的行，最多 2 条；
- **产物**：生成的 tgz / png / json 等，保留路径和 `seq`。

规则：

- 只从本次 `shadowedSeqs` 抽，下次压缩整体替换，不保留旧账本；
- 6 行 / 360 字符，硬上限 8 行 / 480；
- 排序：失败 > 产物 > 文件 > 命令；
- 没有工具调用就空着，一个字不占；
- 账本不是长期档案：长期事实归记忆体，细节按 `seq` 用 `jiyu_recall`。

旧约束区已停用，代码留在 `lib/constraints.js` 只作回退对照，生产不再生成。

## 装

### npm（推荐）

```sh
dsh plugin --profile web add dsh-fish-jiyu
```

npm 上的版本是 `1.4.1`，对应本地源码。装完重启 DSH。

### 本地 tgz / 源码

```sh
# Windows
.\install.ps1

# macOS / Linux
./install.sh
```

脚本会把包**复制**进 profile 的 `node_modules`，同时在 profile 自己的 `local-packages/` 里留一份副本（依赖指向这份副本，所以你下载的目录之后可以删掉、挪走），并在 `package.json` 里挂上依赖和 bundle 项，关掉它替代的 vcc 引擎；改之前两份文件都带时间戳备份。装完重启 DSH。

用别的 profile 名：`.\install.ps1 -Profile other` 或 `PROFILE=other ./install.sh`。

**手动安装时也一样：装 tgz，或者复制成真目录；不要 `dsh plugin add <目录>`。** 目录安装会写成 `link:`，包就留在原地（例如工作区），而宿主只为物理住在 profile 里的包解析 `@deepseek-ai/*`——症状是插件外壳加载了、引擎静默不激活，或者重启后报 `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`（2026-11-26 在 Android 上复现过）。

**必须是真目录，不能是符号链接或 junction。** 宿主只为物理住在 profile 里的包解析 `@deepseek-ai/*`；链接能加载，但引擎会静默不激活（2026-11-19 在 Windows 上验证过）。又因为依赖写成 `link:`，pnpm 下次装任何插件都会把它改回链接——所以之后再装插件，重跑一次这个脚本。

卸载：`.\uninstall.ps1` 或 `./uninstall.sh`。

三档长这样：

```
近段  你：这根线接在哪 ← 原文保留
中段  [块 seq 3323-3325 · 23:16] 「你看过鲟鱼失忆的原因…」 · 收尾「…」 · 原文按 seq 取回
远段  [块 seq 9-44] 词：风扇 bug 修复 扇设定数
索引  [关键词索引] bug→9-44,2774-2776; 风扇→9-44,2680-2703; …
```

为什么叫鲫鱼：鲫谐音「记」；鱼记性差本来就是个梗，所以干脆不指望它记住——原文全留在日志里，靠 seq 指针回去取。

## 变更

- **1.4.1（2026-12-02）**：修复小切替换行写在 `turn/end` 之后导致会话被判损坏的问题；钩子改到 `agent/turn-stopping`，替换行在回合内落盘；默认仍 off。细节见 `docs/CHANGES-1.4.1.md`。
- **1.4.0（2026-12-02）**：回合后工具小切（默认 off，影子/上线两档）；查询类 bash 门槛 800；阈值默认 0.35→0.5；操作账本按事件范围扫描、失败只认 `isError`、命令按可执行名聚合；文档清理。细节见 `docs/CHANGES-1.4.0.md`。
- **1.3.0.neo（2026-11-30）**：约束区换成操作账本——检查点最前只记本次压缩的文件、命令、失败、产物，不再抽祈使句、不再跨压缩继承；报告加 `ledger` / `summary.ledgerTokens`，旧 `constraints` 保留 `null` 兼容。细节见 `docs/CHANGES-1.3.0.neo.md`。
- **1.2.2.neo（2026-11-30）**：版本后缀 `.neo` 从此固定；文档清理（删除过期验收清单、测试说明、vcc 历史说明、进度/合并清单标为历史快照）。代码与 1.2.2 相同。细节见 `docs/CHANGES-1.2.2.neo.md`。
- **1.2.2（2026-11-28）**：修约束区误抽（「别人/别的/别处」不再当「别」）与旧检查点清洗；8 行满时为 fresh 留槽；报告区分待压区/整段上下文，并记 `freshKept/freshMerged/freshDropped`。细节见 `docs/CHANGES-1.2.2.md`。
- **1.2.1（2026-11-28）**：修安装路径——`- insert:` 不再被判坏、从 local-packages 自复制不再清空源目录、安装不再复制 test；弃用警告去重。细节见 `docs/CHANGES-1.2.1.md`。
- **1.2.0（2026-11-28）**：`engine` 与 `nearShare` 弃用——仍接受、只警告、不生效；plan 是唯一引擎。细节见 `docs/CHANGES-1.2.0.md`。
- **1.1.1（2026-11-28）**：包自带模板不再写 `engine: plan`（plan 已是唯一且默认的引擎）。细节见 `docs/CHANGES-1.1.1.md`。
- **1.1.0（2026-11-28）**：删掉二分路径，plan 成为唯一、也是默认的引擎；`engine: 'time'` 降为弃用别名；报告记录实际引擎。细节见 `docs/CHANGES-1.1.0.md`。
- **0.4.5（2026-11-23）**：新增约束区（`lib/constraints.js`，可整块删除）。检查点最前固定一块「仍有效的要求」，只抽用户显式祈使句、每行带 seq、上限 8 行 / 480 字符，二次压缩逐字节继承、换说法时留痕。实测：真实会话 423 条用户消息中抽 7 条（人工标注 7 正例全中、0 误抽）；约束区约 300 token，占 33 万上下文的 0.1%。问句与事实陈述不抽是刻意的取舍。
- **0.4.4（2026-11-22，审计后）**：
  - **取回工具**修两处真问题：`textOfEvent` 原先认不出宿主真实事件形状（正文在 `data.message.content`），助手消息和工具结果全都读不到（实测 956 条助手消息 0 条可读）；分页的跳过与写入用了两套字符口径，会整条漏事件。现在覆盖 959/960 助手消息、758/758 工具结果，分页逐页收集等于区间全集。
  - **投影**：预算紧时原来会把中段/远段整段丢掉、块连 seq 都不剩，报告却写「保留了」；现在每块至少留一行指针，全局索引也保住，代价从近段原文里出。报告统计改成按真发出去的行数。
  - **性能**：关键词按块缓存、保留块数改二分搜索，263 块真实会话的验收从 24.6s 降到 3.0s。
  - **Windows**：`uninstall.ps1` 的正则开了 `(?s)`，会把 jiyu 块之后的所有配置一起删掉；`install.ps1` 重复插条目、写 BOM、junction 不清理、阈值写 0.55——都已修。
  - **其他**：`Math.min(...seqs)` 上万条目会爆栈改 `reduce`；报告改原子写；`SETTINGS_NAMESPACE` 改为读子类；bundle 同时关掉 `compaction-basic`（非 web profile 会撞服务名）；补 `engines`；文档命令与事实对齐。

- **0.4.3（2026-11-22）**：新增原文取回工具 `jiyu_search` / `jiyu_recall` / `jiyu_blocks`（`lib/recall.js`，只读，可整块删除）；补上「文档说有 recall，实际没有这个工具」的缺口。压缩投影一行未动。
- **0.4.2**：修 `markAlive` / `recordLoadError` 缺 `writeFileSync`、`path`、`homedir` 的导入；报告加 `seqFrom` / `seqTo`。
- **0.4.1**：初版。