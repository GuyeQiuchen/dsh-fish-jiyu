# 1.3.0.neo（2026-11-30）· 约束区换成操作账本

## 改了什么

- 检查点最前的**约束区停用**：不再从用户原话抽祈使句，不再逐代继承旧约束。
- 新增**操作账本**：只从本次压缩窗口抽机械事实——文件、命令、失败、产物。
  - 每次压缩整体替换，不保留上一代；
  - 6 行 / 360 字符，硬上限 8 行 / 480；
  - 排序：失败 > 产物 > 文件 > 命令；
  - 没有工具调用就空着；
  - 不调模型、不跨插件、不写记忆。
- 报告新增：
  - 顶层 `ledger`（`rows` / `stats` / `from` / `to`）；
  - `summary.ledgerTokens`；
  - `linear.ledger` / `ledgerFiles` / `ledgerCommands` / `ledgerFailures` / `ledgerArtifacts` / `ledgerTokens`。
- 旧字段 `constraints` 固定为 `null`、`summary.constraintTokens` 固定为 `0`，兼容读旧报告的调用方。

## 为什么

约束区实际抓到的是历史祈使句，不是当前生效规则：会重复、会过期、全是 `forbid`，又因为逐代继承而越积越旧。长期规则应归记忆体家规，压缩插件只该记「这一段实际做了什么」。

操作账本不判断哪句话重要，只记录工具事实，所以规则能做得硬，也不需要模型。

## 不做什么

- 不生成交接页；交接页属于记忆体。
- 不做长期事实库；账本只活到下一次压缩。
- 不删除 `lib/constraints.js`：保留作回退对照，生产代码不再引用。

## 验证

```sh
node --test test/operation-ledger.test.mjs test/report-ledger.test.mjs
```

12 项通过，0 失败。源码仓库全量测试需在源码仓库另跑。
