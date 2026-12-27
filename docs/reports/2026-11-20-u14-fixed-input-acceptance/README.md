# U14 固定输入真实 CLI 验收（2026-11-20）

> 结论：**Run 6 / Run 7 / Run 8 三次固定输入真实 CLI 全部 `VERIFY_RESULT: PASS`；隔离、Accept、Reject、Rollback 和 analytics 状态序列一致。U14 仍默认 `AGENTHUB_U14_ISOLATION=off`，是否翻 on 由用户明确决定。**
>
> 2026-11-26 后续：用户已决定默认开启；本报告保留验收时状态。

## 1. 固定输入与运行配置

- 输入：[`fixed-input.md`](fixed-input.md)。同一段任务描述在三次运行中逐字相同。
- 每次全新 DB：从 `dev.db` 快照清空 Session/Task/Message/SessionMember/Attachment/AgentProcessEvent/RecentDir，不写生产库。
- 每次全新临时项目：只有 baseline `README.md`。
- `AGENTHUB_U14_ISOLATION=on` 只在测试服务进程设置；默认配置仍 off。
- `AGENTHUB_WORKSPACE_ROOT` 每次独立；`EXPERIMENT_PREFLIGHT_VERIFY=on`。
- 本地 OpenCode CLI，模型 `opencode-go/mimo-v2.6-flash`。测试 DB 内把预设「前端工程师」从 Claude Code 改为 OpenCode/mimo，避免 tokenrhythm；其余 Agent 不变。

## 2. 三次结果

| Run | Session | 回合前 phase | 验证最后一行 | 审查动作 | 最终项目 |
|---|---|---|---|---|---|
| Run 6 | `caaca56c-3efd-4f19-bef6-f06988808879` | `done`（driver log） | `VERIFY_RESULT: PASS` | Accept index / Reject app / Accept styles / Rollback styles / Rollback index，全部 200 | baseline |
| Run 7 | `b62a4b7d-52cd-490c-b04c-60379bcdbf27` | `done` | `VERIFY_RESULT: PASS` | 同上，全部 200 | baseline |
| Run 8 | `c5f2c79d-6f29-41d9-b706-d1c6eecdbc6b` | `done` | `VERIFY_RESULT: PASS` | 同上，全部 200 | baseline |

Run 7/8 的原生任务图：

- `index.html`（无依赖）
- `styles.css`（依赖 index）
- `app.js`（依赖 index + styles）
- `verify-*`（依赖三个代码任务）

Run 6 团长相同（任务 ID 见 `run6-report.json`）。

## 3. 项目差异（Run 7/8；Run 6 相同）

| 步骤 | added | removed | modified |
|---|---|---|---|
| 执行前 → 执行后、Accept 前 | — | — | — |
| Accept index | `index.html` | — | — |
| Reject app | — | — | — |
| Accept styles | `styles.css` | — | — |
| Rollback styles + index | — | `index.html`、`styles.css` | — |
| 最终 vs 执行前 | — | — | — |

Accept 只写该任务 diff；Reject 项目不变；Rollback 回到 baseline。app 的 diff 保存在 `run*-report.json` 的 `taskDiffs.app`（被 Reject，不写项目）。

## 4. Analytics

三个 run 的规范化状态序列一致：

```
idle → align_pm → align_arch → exec → done
```

原始 `decisionTrace` 与任务 trace 见 `run*-analytics.json`。与历史 U13 基线 `idle→align_pm→align_arch→exec→done` 一致；没有状态漂移。

## 5. 本批修复（对应用户复核的三处 P1）

1. **纠偏原因传给下一次执行**
   - 新增 `src/lib/execution/retry-input.ts` `buildTaskAttemptDescription`；U14 每次批次从当前任务行重建 description，Legacy 也改用同一函数。
   - 回归：`tests/retry-input.test.ts`、`tests/u14-correction-retry.test.ts`、`tests/preflight-wiring.test.ts` 断言重试描述包含 `[上次问题]`。

2. **区分等待上游和验证失败**
   - `evaluateSystemVerification` 增加 `pass / fail / waiting`；`pending / in_progress / blocked` 不再被写成 failed。
   - `enforceSystemVerification` 对 waiting 零写入、零失败事件；pipeline 保留验证任务，等待上游重试。
   - `tests/verification-gate-waiting.test.ts`、`tests/u14-verification-gate.test.ts` 覆盖。

3. **聊天收尾也执行共用门禁**
   - `chat-router.ts` 的 exec→done 守卫改为 `evaluateSystemVerification`；completed 但缺少合法 `VERIFY_RESULT` 时 redirect execute。
   - `tests/chat-router.test.ts` 新增旧自然语言结论不得 done 的回归。

4. **跨文件接口契约 / 验证失败上游纠偏**
   - U14 在验证失败时把验证报告作为 correction 写回依赖闭包里的代码任务，重置任务、invalidate CLI、严格清理旧 worktree，再自动重跑代码任务和验证任务；最多 3 个验证回合。
   - 回归：`tests/u14-verification-correction.test.ts`（先 FAIL → 上游纠偏 → 重跑验证 → PASS 才 done）。

5. **U14 长任务心跳**
   - `u14-pipeline.ts` 对执行中的任务每 60s 更新 `updatedAt`，避免 GET 的 5 分钟 stuck reset 把长任务误置 pending 后 `Task worktree already exists`。Run 5 的失败现场即此问题。

## 6. 验收产物

- `run6-report.json` / `run7-report.json` / `run8-report.json`：任务、验证、diff、审查动作、task diffs。
- `run*-analytics.json`：decisionTrace、规范化状态序列、任务 trace。
- `run*-snapshot-*.json`：执行前 / 执行后 Accept 前 / Accept index / Reject app / Accept styles / 最终回滚。
- `run*-driver.log`：轮询、phase、审查动作时间线。
- `run8-ui-final.png`：最终回滚后的 UI（任务状态与 review 标签一致；回滚后为 failed/blocked）。

## 7. 说明

- 模型并不总是照抄 prompt 里的 id：Run 8 的 index 实际使用 `new-item`/`add-btn`/`item-list`，而 styles/app 通过依赖文件读取了实际 id，验证仍 PASS。固定的是输入和配置，不是要求模型逐字复制 id；验证门按实际集成结果判定。
- Run 6 的 `run6-report.json` 由旧版 driver 生成，缺少 `phaseBeforeReview` 字段；`run6-driver.log` 中 `poll phase=done ... completed` 可核对。Run 7/8 的报告直接包含 `phaseBeforeReview: done` 和 `tasksBeforeReview`。
- U14 默认仍 `off`；三次 PASS 只满足“评估翻 on”的门，不等于自动翻 on。
