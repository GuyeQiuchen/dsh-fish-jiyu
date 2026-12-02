# 1.4.1（2026-12-02）· 小切替换行写回回合内

## 修了什么

- **修复会话损坏**：1.4.0 在 `turn/end` 之后 append `tool/result` 替换行，v4 会话格式校验会判为
  `tool/result is outside an open turn`，整段会话被当成损坏。
- 小切钩子从 `session/event → turn/end` 改到 `agent/turn-stopping`：此时 turn 还没关闭，
  替换行合法；不再需要 `agent.whenIdle()` / `runMaintenance()`。
- 默认仍是 `off`，不会因为升级自动开启；`shadow` / `on` 的收益门槛与候选规则不变。

## 验证

- `node --test test/*.test.mjs`：198 项通过，0 失败。
- 新增回归测试：替换行在 `turn/end` 之前写 → 格式校验通过；在 `turn/end` 之后写 →
  报 `outside an open turn`。
- 用同一套会话格式校验器验证过 1.4.0 损坏后修复的 3 个会话。

## 注意

- 已经损坏的会话不会因为升级自动复原，仍需按备份修补或从修复副本覆盖。
- 重新打开小切前建议先用 `shadow` 观察一轮，确认日志里 `applied` 为 0。
