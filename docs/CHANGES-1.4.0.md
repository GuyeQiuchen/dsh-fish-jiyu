# 1.4.0（2026-12-02）· 工具小切、查询门槛与账本修正

## 改了什么

- 新增**回合后工具小切**：`turn/end` 且 agent idle 后运行，默认 `off`；`shadow` 只计算写日志，`on` 才替换 surface。
  - 只处理成功、明确退出码 0、工具白名单内、非保护命令的结果；
  - 单条最低 1500 token，每轮最多 12 条 / 30,000 token；
  - 收益门槛：至少省 800、至少 0.35 × 尾部、切点前占比 ≥ 0.5；
  - `node` / `python3` / `gh` / `curl` / `npm view` 这类查询输出门槛降到 800；
  - `sed` / `cat` / `grep` / `find` / `git diff` 等读证据命令保护；
  - **图片和附件不碰**，旧屏通道 `staleScreens` 默认关闭。
- `thresholdRatio` 包默认从 `0.35` 调为 `0.5`，bundle 与 `DEFAULT_THRESHOLD` 一致。
- 操作账本修正：按本次压缩的 `prepared.start/end` 扫全部事件，不再从 `shadowedSeqs` 取工具事件；失败只认 `isError`；命令按可执行名聚合、过滤 `cd/set/echo` 噪声；6 行 / 80 字符；`.md` 只算文件。
- 文档清理：删除或改写已不存在的测试引用、`vcc` 旧叙述、影子日志命名；配置注释与实现一致。

## 不做什么

- 不切图片、附件或 `user/message`。
- 不启用旧屏过期通道。
- 不改检查点结构、保留区或三档投影。
- 不调模型，不写 `compaction/summary`。

## 验证

```sh
node --test test/*.test.mjs
```

源码仓库全量通过；具体数字以本次发布记录为准。

## 注意

- 1.4.0 的小切在 `turn/end` 之后写替换行，会导致会话格式校验失败（`tool/result is outside an open turn`）。
  已在 1.4.1 改到 `agent/turn-stopping`；1.4.0 不应再开启 `toolPrune.mode: on`。
