# U14 收尾批次：实现与确定性 harness（2026-11-19）

> 状态：**代码已实现；确定性 parity harness 通过；三次真实 CLI 验收未跑**。
>
> 结论先说：`VERIFY_RESULT` 行尾标记、U14/legacy 共用完成门禁、redo 三段清理、质量门 parity 都已落到代码与测试；但 U14 仍是实验路径，`AGENTHUB_U14_ISOLATION=off` 默认关闭，不能宣告交付完成。

## 1. 本批改动

| 契约 | 实现 | 回归 |
|---|---|---|
| 验证结果最后非空行 `VERIFY_RESULT: PASS\|FAIL`；同值取末、冲突/缺失/格式错误 FAIL；正文不参与 | `src/lib/execution/verification.ts` | `tests/execution-verification.test.ts` |
| U14 与 legacy 共用完成门禁；缺合法 PASS 阻止 `done`；写 `verification` trace（状态/原始标记/摘要） | `src/lib/execution/verification-gate.ts`；两条 pipeline 均调用 | `tests/legacy-verification-gate.test.ts`、`tests/u14-verification-gate.test.ts` |
| redo 清理成功 = 目录 + Git worktree 注册项 + `task/<id>` 分支全部不存在；失败 409 保留任务状态/`workspacePath` | `src/lib/u14/workspace.ts` `removeTaskWorktreeStrict`；redo route | `tests/u14-workspace.test.ts`、`tests/api-task-redo.test.ts` |
| 质量门顺序 schema → structured monitor → correction / LLM review → preflight；U14 纠偏重置、invalidate CLI、删旧 worktree、accepted + 依赖闭包重建，最多 3 次；补 `start` trace | `src/lib/execution/quality-gates.ts` `runCompletionQualityGates`；`src/lib/execution/u14-pipeline.ts` | `tests/quality-gate-parity.test.ts`、`tests/u14-correction-retry.test.ts` |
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

- 定向测试：7 个文件 / 60 条通过（验证、redo、workspace、parity、纠偏）
- 全量：**178 files / 1782 passed / 3 skipped**
- `npm run build`：通过
- 改动文件 ESLint：0 error（2 条既有 warning）
- `npm run docs:check`：见提交前结果

## 4. 真实 CLI 提示冒烟（不是完整验收）

- 2026-11-19，`opencode v2.3.2`，模型 `opencode-go/mimo-v2.6-flash`，临时项目含 `index.html` / `styles.css` / `app.js`。
- 直接用 `buildVerifyDescription` 同形 prompt 调用真实 CLI；验证 Agent 实际检查文件、启动本地 HTTP 服务、用浏览器验证交互，最后一行输出 `VERIFY_RESULT: PASS`。
- 这证明提示模板与行尾标记在真实模型上可执行；**不等于**三次完整验收：没有经过 AgentHub pipeline、独立 DB、U14 worktree、Accept/Reject/Rollback、质量门 trace 和 analytics 对比。

## 5. 仍未完成

- 三次真实 CLI 验收：每次全新 DB + 全新项目、固定输入/配置、3 个代码任务 + 系统验证、三份目录快照、Accept/Reject 差异、质量门事件和 analytics 规范化序列。
- 三次全部满足前不翻 `AGENTHUB_U14_ISOLATION=on`，也不把 U14 写成已交付能力。

## 6. 复现

```powershell
chcp 65001
npx vitest run tests/execution-verification.test.ts tests/legacy-verification-gate.test.ts tests/u14-verification-gate.test.ts tests/quality-gate-parity.test.ts tests/u14-correction-retry.test.ts tests/u14-workspace.test.ts tests/api-task-redo.test.ts
npm test
npm run build
npm run docs:check
```
