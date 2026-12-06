> **开发线版本 `1.4.2.neo`，不可发布。** 后缀 `.neo` 表示「在 1.4.2 之上、尚未验收」；验证通过后去掉后缀、升为 1.4.3 再发。

# 1.4.2.neo · 边界 handoff 层（默认 off）

2026-12-03

## 是什么

压缩前把「上次压缩留下的近段」里 user/assistant 的对话交给模型**挑选**，
原样摘出该跨边界的句子，做成一张带 seq 的卡片（HANDOFF），塞进新 checkpoint 末尾：

```text
C2  生成并注入，标 age=0
C3  降成一行事实行，标 age=1
C4  按普通旧块折叠
```

只多活一次压缩，不链式，不替代 seq 回取和记忆体。

## 三条硬不变量

- **只挑不改**：每条摘录必须是原文子串，校验不过就丢
- **失败不连累压缩**：模型超时/报错/输出不成形 → 退回无 H，压缩照常完成
- **默认 off**：shadow 只生成不注入，on 才进 checkpoint

## 配置

```yaml
handoff:
  mode: off            # off | shadow | on
  maxTokens: 700       # 还要乘 target×8%，取小
  ratio: 2             # 主人:我
  temperature: 0
  timeoutMs: 20000
  provider: ''         # 空 = 跳过（不猜模型）
  model: ''
```

## 代码

- 新增 `lib/handoff.js`：对话池、提示词、解析、逐字校验、排版、降级
- `index.js`：`compile()` 接线、`report.handoff`
  - **失败留证**：`no-picks` / `all-dropped` / 模型抛错时，`report.handoff.raw` 记模型原样输出前 200 字。
    起因：2026-12-04 01:39 那次压缩 `status=error reason=no-picks`，除状态外什么都没留，只能靠猜。

- `lib/linear.js`：`tierOf` 把 age=0 的卡片块强制中段；`factLine` 输出降级行
  - **降级不挑条（2026-12-04）**：`ageHandoff` 保留全部摘录、只把分段压成一行；
    安全阀 1200 字，超过才截断并标 `（截断）`。原实现取前 3 条并裁到 120 字，
    恰好把"后面才否决/改口"的那几条丢掉。
  - **白名单**：`capLine` 遇到 `[HANDOFF` 开头的行直接放行，不吃 `factCap` / `keywordCap`。
    必须放在 `capLine` 而不是只在渲染处——`plan` 的 `costOf` 也用它计价，
    两处不一致会导致"规划按 30 字装、实际写出 195 字"，块被降级成指针。

- `lib/engine/base.js`：`INSTANT_COMPACT_CONFIG_KEYS` 放行 `handoff`，`resolveConfig` 透传（默认 `{ mode: "off" }`）
- `lib/tool-prune.js`：`read` / `grep` 纳入可切，按工具设门槛；替换行改为「箭头指向我的原话」
  - 实测本机 23 次 read：5,559–17,179 全是 `/tmp` 转储，4,509 以下才是真文档 → 门槛取 **6,000**
  - 回放全部回合：10 条 read 会被切，合计省约 9.5 万 token，无一条是源码或文档
  - 新格式 `[已切] read → 答 1170「读完了，100%：101,061 字符…」· 原文 seq 1146`
    取自工具结果之后那条 assistant 回复的首句（原文片段，不改写），挑不到就退回旧格式
- `lib/tool-prune.js`：小切默认从 `off` 改成 `on`
  - 依据：本地连续 5 次真实应用（applied ≥ 1）、`failed` 全空、会话无 corruption；溯那边也已验证
  - `toolPrune: { mode: 'off' }` 可关；写入点已在 1.4.1 改到 `agent/turn-stopping`

  - **不放行会抛 `unknown key "handoff"`，引擎在构造阶段就失败、整条压缩不可用**（2026-12-04 实测：
    `compaction-jiyu (dsh-fish-jiyu/engine): Error: InstantCompactionConfig: unknown key "handoff"`）。
    注意失败只挂引擎那一条，插件的工具仍然可用——所以"工具还能用"不能当成引擎健康的证据。

## 测试

新增 `test/handoff.test.mjs` 23 项：预算、解析、逐字校验、排版、降级、模型失败、真实流块形状、超预算裁剪、配置放行、报告字段。
全量 230/230。

## 没做的

- 阶段 B 的挑选质量评估（需要可用模型；本机凭证不是 API key）
- 阶段 D shadow、阶段 E on
