# U14 收尾批次：实现与确定性 harness（2026-11-19）

> **后续（2026-11-20）**：本报告记录的三处 P1（纠偏原因未传入下一轮、等待上游被误判验证失败、聊天收尾跳过标记）已在后续提交修复；固定输入真实 CLI Run6/7/8 **3/3 `VERIFY_RESULT: PASS`**。见 [`reports/2026-11-20-u14-fixed-input-acceptance`](../2026-11-20-u14-fixed-input-acceptance/README.md)。本报告的 0/3 记录保留为失败历史。
>
> 状态：**代码已实现；确定性 parity harness 通过；三次真实 CLI 验收未跑（当时）**。
>
> 结论先说：`VERIFY_RESULT` 行尾标记、U14/legacy 共用完成门禁、redo 三段清理、质量门 parity 都已落到代码与测试；但 U14 仍是实验路径，`AGENTHUB_U14_ISOLATION=off` 默认关闭，不能宣告交付完成。

## 1. 本批改动

| 契约 | 实现 | 回归 |
|---|---|---|
| 验证结果最后非空行 `VERIFY_RESULT: PASS\|FAIL`；同值取末、冲突/缺失/格式错误 FAIL；正文不参与 | `src/lib/execution/verification.ts` | `tests/execution-verification.test.ts` |
| U14 与 legacy 共用完成门禁；缺合法 PASS 阻止 `done`；写 `verification` trace（状态/原始标记/摘要） | `src/lib/execution/verification-gate.ts`；两条 pipeline 均调用 | `tests/legacy-verification-gate.test.ts`、`tests/u14-verification-gate.test.ts` |
| redo 清理成功 = 目录 + Git worktree 注册项 + `task/<id>` 分支全部不存在；失败 409 保留任务状态/`workspacePath` | `src/lib/u14/workspace.ts` `removeTaskWorktreeStrict`；redo route | `tests/u14-workspace.test.ts`、`tests/api-task-redo.test.ts` |
| 质量门顺序 schema → structured monitor → correction / LLM review → preflight；U14 纠偏重置、invalidate CLI、删旧 worktree、accepted + 依赖闭包重建，最多 3 次；补 `start` trace | `src/lib/execution/quality-gates.ts` `runCompletionQualityGates`；`src/lib/execution/u14-pipeline.ts` | `tests/quality-gate-parity.test.ts`、`tests/u14-correction-retry.test.ts` |
| 系统验证任务是只读门禁：schema/monitor/preflight 照常，跳过 correction / LLM review，避免反复重跑只读检查 | `src/lib/execution/quality-gates.ts` | `tests/quality-gate-parity.test.ts` |
| 验证提示与门禁共用常量 | `src/lib/services/alignment.ts` | `tests/alignment.test.ts` |

## 2. 确定性 harness 矩阵

验证标记：

- 最后一行 `PASS` / `FAIL`
- 前后空白、空行、CRLF
- 同值重复取最后一个
- 冲突标记（即使最后一行是 PASS）→ FAIL
- 缺失、大小写错误、加粗/格式错误 → FAIL
- 正文提到验证结论、单项“语法通过”、旧的“最终结论：验证通过” → 不参与，缺标记即 FAIL

Redo 清理：

- 正常 worktree → 目录、注册项、分支全部清除，可用同一 task id 重建
- 目录已删但分支残留 → prune + 删分支
- 目录是未注册的孤儿目录 → 直接删除
- 清理失败 → 409 `WORKSPACE_CLEANUP_FAILED`，不重置任务、不启动执行
- 三段状态纯函数：任一残留即不完整

质量门顺序与纠偏：

- 结构化信号命中 → `schema → monitor → correction`，不跑 LLM、不跑 preflight
- 监控显式 off → `schema → monitor → LLM review → preflight`
- 纠偏后任务 pending → 跳过 preflight
- U14 纠偏 3 次后收敛：重置、CLI invalidate、严格清理 worktree、下一次从 accepted + 依赖闭包重建
- 每次尝试写 `start` trace；最终 `verification` trace 记录 PASS

## 3. 本地验证结果

- 定向测试：7 个文件 / 61 条通过（验证、redo、workspace、parity、纠偏、legacy 门禁）
- 全量：**178 files / 1783 passed / 3 skipped**
- `npm run build`：通过
- 改动文件 ESLint：0 error（2 条既有 warning）
- `npm run docs:check`：见提交前结果

## 4. 真实 CLI 尝试（2026-11-19/20）

三次尝试都使用独立 DB + 全新临时项目 + `AGENTHUB_U14_ISOLATION=on`（仅测试进程），真实 OpenCode CLI（`opencode-go/mimo-v2.6-flash`）。**0/3 通过系统验证**；因此这不是一组合格的固定输入验收，U14 仍默认 off。

### Run 1（旧输入）

- 架构师 mimo 两次 stall 后成功；3 个代码任务 + 验证任务完成。
- U14 机制：执行后 `projectDir` 仍只有 baseline；Accept index 只写 `index.html`；Reject styles 项目不变；Accept app 只写 `app.js`；Rollback app/index 回到 baseline；最终目录与执行前完全一致。
- 验证结果：`VERIFY_RESULT: FAIL`——`app.js` 使用 `task-add`，`index.html` 使用 `add-task-btn`；样式类名 `todo-*` 与 HTML `task-*` 零交集。
- 该次验证任务仍走了 3 次 LLM 纠偏，只重跑只读验证，没有修复代码任务。收尾批次随后加了“验证任务不进入 correction / LLM review”的例外。

### Run 2（强化 id/class 输入）

- 架构师 2 次 180s stall、第 3 次成功（约 12 分钟）。
- 验证任务只执行一次，确认“验证任务跳过 correction/LLM review”生效。
- 验证结果：`VERIFY_RESULT: FAIL`——`index.html` 用 `todo-input`/`todo-list`，`styles.css`/`app.js` 用 `task-input`/`task-list`。
- 机制仍通过：Accept 前项目不变；Accept/Reject/Rollback 的 diff 与 Run 1 相同；最终回 baseline。

### Run 3（显式依赖链 index → styles → app → verify）

- 架构师一次成功，任务图带真实依赖：`styles` 依赖 `index`，`app` 依赖 `index+styles`，验证依赖三者。
- `index.html` 仍自定 `new-item`/`item-list`（没有按任务描述的 `task-input`/`task-list`）；`styles.css` 用分组选择器兼容两套 id；`app.js` 被纠偏后 pending，验证任务先行失败。
- 会话停在 `execution`，验证任务 `failed`，没有进入 `done`；为节省时间停止该次尝试并保存会话 JSON。

### 结论

- **U14 机制通过**：隔离、任务级 Diff、Accept/Reject/Rollback、回滚、`projectDir` 不提前写入。
- **验证门通过**：`VERIFY_RESULT: FAIL` 时确实阻止 `done`，验证任务 failed，可重做。
- **功能验收未通过**：多 Agent 跨文件 id/class 契约仍会漂移；真实输入需要更强的接口约束或“验证失败 → 上游代码任务纠偏/重做”，否则无法稳定产出 PASS。
- 三次尝试的输入不完全一致（Run 1 旧输入，Run 2/3 逐步强化），因此不能算“固定输入三次验收”；更不能据此翻 on。

### 附：真实 CLI 提示冒烟

另用同一 `buildVerifyDescription` 形 prompt 直接调用 `opencode v2.3.2` + `opencode-go/mimo-v2.6-flash`，临时项目含 `index.html`/`styles.css`/`app.js`；验证 Agent 实际检查文件、启动本地 HTTP 服务、用浏览器验证交互，最后一行输出 `VERIFY_RESULT: PASS`。这只证明提示模板与行尾标记在真实模型上可执行，**不是** pipeline 验收。

## 5. 后续已完成（2026-11-20）

- 三处 P1 修复：U14 重试描述携带上一轮纠偏原因；验证门区分等待上游与验证失败；chat-router 收尾应用共用 `VERIFY_RESULT` 门禁。
- 跨文件接口：依赖链让下游读取上游实际 id/class；验证失败时把报告写回上游代码任务并自动重跑验证。
- 固定输入真实 CLI Run6/7/8 **3/3 `VERIFY_RESULT: PASS`**；Accept/Reject/Rollback 全部 200，最终 baseline，analytics 序列一致。见 [固定输入验收报告](../2026-11-20-u14-fixed-input-acceptance/README.md)。
- U14 仍默认 `AGENTHUB_U14_ISOLATION=off`；是否翻 on 由用户明确决定。

## 6. 复现

```powershell
chcp 65001
npx vitest run tests/execution-verification.test.ts tests/legacy-verification-gate.test.ts tests/u14-verification-gate.test.ts tests/quality-gate-parity.test.ts tests/u14-correction-retry.test.ts tests/u14-workspace.test.ts tests/api-task-redo.test.ts
npm test
npm run build
npm run docs:check
```
