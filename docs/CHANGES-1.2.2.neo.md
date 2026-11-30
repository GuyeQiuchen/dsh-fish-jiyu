# 1.2.2.neo（2026-11-30）· 版本后缀与文档清理

代码与 1.2.2 相同；这一版只定版本后缀、清文档。

## 版本

- 从这一版起，鲫鱼所有版本号都带 `.neo` 后缀，不再使用纯数字版本。
- 当前版本：`1.2.2.neo`。

## 文档

- 删除过期的 `docs/ACCEPTANCE.md`（目标 1.0.1、回退 0.4.32，已不适用）。
- README：测试数改为 178，并注明发布包不含 `test/`，测试要在源码仓库跑。
- `docs/DETAIL.md`：顶部注明测试命令都在源码仓库运行。
- `docs/vcc-fork.md`：删掉“vcc 引擎仍在用”的矛盾段落；标明 `lib/vcc/` 已删除，代码在 `lib/engine/`。
- `docs/PROGRESS.md`、`docs/MERGE-CHECKLIST.md`：标为历史快照，注明 1.2.0 起 `engine` / `nearShare` 已移除，`--engine=plan/time` 不再可用。
- 历史 `CHANGES-*.md` 原样保留，不改写历史。

## 验证

源码仓库测试 178/178；发布包不含 `test/`。
