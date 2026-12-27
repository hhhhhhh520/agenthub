# U14 real-CLI golden path（2026-11-19）

> 结论：**U14 隔离 → 任务级 Diff/审查 → Accept/Reject/Rollback 机制链路通过；但本次运行系统验证未通过（功能不可用），质量门 parity 未通过；后续 `4c5a14f` 已修无文件依赖与验证失败收尾，U14 仍默认关闭。**
>
> 代码基线：`6e16840`（本次运行使用 `1f95e77` + 后续修复） | 会话：`ff38ccf7-ff0b-4deb-b6c0-c9ce06469c04` | 独立测试 DB：临时 `golden.db`（从 `dev.db` 快照清空 Session/Task/Message），未写生产库。
>
> **2026-11-19 收尾批次代码已实现、确定性 harness 已通过**；2026-11-20 固定输入 Run6/7/8 **3/3 `VERIFY_RESULT: PASS`**（隔离、Accept/Reject/Rollback、验证门、analytics 一致），见 [固定输入验收报告](../2026-11-20-u14-fixed-input-acceptance/README.md)。本报告的 0/3 是修复前历史。

## 1. 测试设置

- 分支：`feature/u14-isolated-workspace`；只在测试进程内设置 `AGENTHUB_U14_ISOLATION=on`。
- 项目：临时空项目（仅 baseline `README.md`，27 bytes）。
- 隔离根：临时 `workspaces/`；真实 OpenCode CLI；真实 git worktree/commit；真实文件写入。
- 会话：group，`permissionMode=auto`，3 个代码任务 + 1 个系统验证任务。
- 真实 CLI 线路：
  - PM / 前端 / 后端 / 测试 / Orchestrator：`opencode-go/mimo-v2.6-flash`。
  - 架构师：因 mimo 连续两次长时间无输出，测试库内切到本地 `opencode-go/qwen3.8-flash`；仍经历一次格式纠偏。
  - 前端最初为 Claude Code，实际走到 tokenrhythm 并返回 402；按红线改为 OpenCode 后重跑。

> 说明：架构师最终拆解多出一个 `declaredFiles=[]` 的 PM 任务。U14 不能 Accept 无声明文件任务，导致 3 个代码任务被依赖卡死；测试中移除了该空文件任务及其依赖（PM 确认已在 alignment 完成），保留 3 个代码任务 + 系统验证任务。真实执行未被伪造，任务描述/声明文件来自架构师输出。

## 2. 执行结果

真实 CLI 执行完成后，文件只出现在 task worktree：

| 任务 | 声明文件 | 隔离 worktree 产出 | 任务状态 |
|---|---|---|---|
| index.html | `index.html` | `index.html` 2241 bytes | completed |
| styles.css | `styles.css` | `styles.css` 3559 bytes | completed |
| app.js | `app.js` | `app.js` 2372 bytes | completed |
| 系统验证 | `[]` | 只读检查，无文件改动 | completed |

**Accept 前项目目录**：只有 baseline `README.md`；`before-execution` 与 `after-execution` 快照 diff 为空（`pre_accept_invariant` 通过）。Session 在全部任务完成后进入 `phase=done`。

**系统验证结果：不通过。** 验证任务实际检查后指出：

- `index.html` 没有 `<link rel="stylesheet" href="styles.css">`，也没有 `<script src="app.js">`；内联脚本只实现“添加”，与 `app.js` 冲突。
- `styles.css` 文件语法合格，但 `index.html` 未加载它；`.add-bar` vs `.input-row` 等选择器与 DOM 不匹配，`.task-item.completed` 也不会命中。
- `app.js` 单文件逻辑通过（13 项 DOM 桩测试），但当前页面不会加载它。

这些是**多 Agent 协作/集成质量问题**，不是 U14 隔离机制问题。U14 仍把三个代码任务标成 completed，说明质量门没有把验证失败转成 correction；详见 §6。

## 3. 审查动作

| 动作 | HTTP | 项目目录 diff（相对上一步） | 任务 review |
|---|---:|---|---|
| Accept index | 200 | added `index.html` | accepted |
| Reject styles | 200 | 无变化 | rejected |
| Accept app | 200 | added `app.js` | accepted |
| Rollback app | 200 | removed `app.js` | rolled_back |
| Rollback index | 200 | removed `index.html`；下游 app 变为 blocked | rolled_back |

最终项目目录回到 baseline：**只有 `README.md`**；相对初始快照 `added/removed/modified` 全为空。Session 最终 `phase=execution`（Rollback 把完成态拉回执行态）。

说明：Accept index/app 是为了验证 U14 的写回/回滚机制，**不代表代码质量已审查通过**；系统验证已明确不通过。最终全部回滚，项目没有留下半成品。

任务级 diff 原文：

- [`diffs/index.diff`](diffs/index.diff)
- [`diffs/styles.diff`](diffs/styles.diff)
- [`diffs/app.diff`](diffs/app.diff)

## 4. 任务状态与界面

最终 API 状态：

| 任务 | status | review |
|---|---|---|
| index.html | failed | rolled_back |
| styles.css | failed | rejected |
| app.js | blocked（index 回滚后的下游失效） | rolled_back |
| 系统验证 | blocked | pending |

UI 实测截图：[`ui-session.png`](ui-session.png)。页面可见「已拒绝」「已回滚」「待合入」，回滚后不再出现「已合入」；与三个代码任务的 review 状态一致。

**开放 UI 缺口**：系统验证任务 `declaredFiles=[]`、review 仍为 pending，任务板显示「系统校验 1 / 待合入」，但该任务实际 blocked 且无法 Accept。U14 对无声明文件任务的展示/收尾需要单独产品决策。

## 5. Analytics 基线

同一 prompt 的历史 U13 run3（U14 off）与新 U14 golden path（on）对比：

| 指标 | U13 run3（off） | U14 after execution | U14 after review |
|---|---:|---:|---:|
| state sequence | idle→align_pm→align_arch→exec→done | 相同 | 相同 |
| conformance ratio | 1 | 1 | 1 |
| violations | 0 | 0 | 0 |
| entries | 4 | 10 | 11 |
| DFG edges | 4 条各 1 | 5 类边（含重试） | 增加 done→exec |

U14 的额外边来自本次环境的失败/重试，不是状态漂移：

- `align_pm>align_arch:3`：架构师两次 stall + 最终成功拆解。
- `align_arch>exec:2`：首次计划未获批准 + redo 触发。
- `exec>exec:3`：停止/redo 重试。
- `done>exec:1`：Rollback 把 phase 拉回执行态。

**结论**：规范化状态序列与 conformance 无违规一致；边权不能直接与单次 U13 基线比较，因为本次包含架构师/权限环境的多次重试。基线原始数据见 [`analytics-baseline.json`](analytics-baseline.json) 和 [`session-after-execution.json`](session-after-execution.json)。

## 6. 质量门一致性（未通过）

代码映射（`src/lib/execution/u14-pipeline.ts` vs legacy `pipeline.ts`）：

| 质量门 | legacy | U14 | 证据 |
|---|---|---|---|
| outputSchema 软校验 | ✅ | ✅ | 新旧都有 schema 警告消息 |
| structured monitor 信号 | ✅ | ✅ | Task.trace 有 `monitor` |
| structured correction | ✅ | ❌ | U14 未调用 `applyStructuredCorrection` |
| LLM review | ✅ | ❌ | U14 未调用 `runLlmReview` |
| preflight verify（opt-in） | ✅ | ❌ | U14 未调用 `recordPreflightOutcome` |
| 纠偏重试/CLI session invalidation | ✅ | ❌ | 无 correction 事件/重试回路 |
| Task.trace `start` 事件 | ✅ | ❌ | U14 trace 从 success 开始 |
| 无文件任务依赖/合入 | — | ✅（`4c5a14f`） | `not_applicable` + 跳过 ancestor/empty cherry-pick |
| Accept 传递依赖 | — | ✅（`e57006f`） | 检查完整依赖图；无文件 PM 不能绕过待合入的代码 A |
| 系统验证失败阻止 done | — | ✅（`4c5a14f`） | 失败任务标 failed，不调用 `transitionPhase(done)` |
| 验证最终结论 | — | ✅（`e57006f`） | 最终结论失败时，正文单项「语法通过」不能放行 |
| 验证失败 redo | — | ✅（`e57006f`） | redo 清理旧 worktree；失败系统任务卡开放重做 |
| 验证任务身份 | — | ✅（`6e16840`） | 使用稳定 `verify-` ID，描述被 redo 编辑不丢门禁 |
| 合法通过结论 | — | ✅（`6e16840`） | `最终结论：验证通过` 放行；最终失败优先 |
| 分支残留清理 | — | ✅（`6e16840`） | 目录已删但分支残留时 prune + 删分支，redo 可重建 |

本次 trace 计数：

- U13 run3：`start=7, success=7, monitor=3, correction=3`；消息 schema 警告 6、纠偏 3。
- U14：`success=4, review=4, monitor=3, error=3, blocked=4`；**correction=0**；消息 schema 警告 5、纠偏 0。

**结论**：U14 当前只实现 schema + structured monitor 埋点，缺少纠偏、LLM 审查、preflight 与重试回路；不能宣称质量门 parity。本次系统验证明确不通过，但任务仍 completed，正是缺少 correction/LLM review 门的直接证据。U14 继续默认 `off`；功能 golden path 也应视为**未通过**，需要先补质量门/集成纠偏后重跑。

## 7. 本次发现的代码问题

- **已修（`1f95e77`）**：U14 `handleExecutionU14` 直接把原始 Agent 传给 `executeTaskBatch`，没有注入 `session.permissionMode`。`executeTaskBatch` 从 `agent.permissionMode` 读取权限；缺失时 OpenCode 在 auto 会话里仍 auto-reject `edit`。修复后真实 CLI 成功写入 `index.html` / `styles.css` / `app.js`。
- **已修（`4c5a14f`）无文件任务**：completed 且 `files=[] && declaredFiles=[]` 的 review 改为 `not_applicable`，下游依赖视为已满足；task worktree 创建会跳过 ancestor/empty dependency commit，不再卡住下游。
- **已修（`4c5a14f`）系统验证收尾**：验证结果未通过或任务未 completed 时，验证任务标 failed，不调用 `transitionPhase(done)`，并发出 `system_verification_failed`；新增 pipeline 级回归。
- **已修（`e57006f`）传递依赖**：Accept 改为检查完整依赖图；无文件任务不能让下游绕过它自己的待合入代码依赖。
- **已修（`e57006f`）最终结论/redo**：验证门读取明确最终结论；验证失败任务 redo 会先清理旧 worktree，系统任务卡开放重做入口。
- **已修（`6e16840`）稳定身份/合法通过/分支残留**：验证任务按 `verify-` ID 识别；`最终结论：验证通过` 正常放行；目录缺失但分支残留的旧 worktree 会 prune + 删分支，redo 可重建。
- **仍开放（P1 质量门）**：U14 仍缺 structured correction、LLM review、preflight 与纠偏重试；系统验证失败现在能阻止 done，但不会自动纠偏/重做。这是功能 golden path 未通过的直接原因。
- **环境**：架构师 mimo 两次 stall、Claude Code tokenrhythm 402；已用本地 OpenCode + qwen3.8-flash 绕过，不代表产品默认配置。

## 8. 后续修复

### `4c5a14f`

- 无文件任务：review 状态改为 `not_applicable`；`isDependencySatisfied` 将其视为已满足；`dependencyCommits` 跳过 `commitSha === baseSha`；`createTaskWorktree` 跳过 ancestor 与无树变更 commit。新增真实 git worktree 回归。
- 系统验证门：`evaluateSystemVerification` 在 all-tasks 完成后检查验证任务；失败/未完成时把验证任务标 failed、发 error + `awaiting_user_input`、**不写 done**。新增 pipeline 级测试，断言未调用 `transitionPhase('done')`。

### `e57006f`

- Accept 使用 `canAcceptTaskWithGraph` 检查完整依赖图；`A → 无文件 PM → B` 中 A 未合入时 B 返回 ACCEPT_PRECONDITION，不再写项目。
- `verificationPassed` 优先读取最后一个「最终结论」；正文单项「语法通过」不能掩盖最终失败，明确结论模糊时 fail-closed。
- redo 在 U14 下先 `removeTaskWorktree` 并清 `workspacePath`，再重置任务；失败的系统验证任务卡现在显示「重做」。

### `6e16840`

- 验证任务识别改用稳定 `verify-` ID；redo 编辑描述后仍会参与完成门禁，TaskCard/task-board 也按 ID 保留系统任务展示。
- 最终结论接受「验证通过 / 全部通过」，同时保持最终失败优先。
- `removeTaskWorktree` 在目录不存在时不再提前返回：先 `worktree prune`，再删残余 `task/<id>` 分支，redo 可重建。
- 回归：**175 files / 1765 passed / 3 skipped**；build ✓；改动文件 ESLint 0 error（3 条既有 warning）。

### 下一批（收尾批次代码已实现，确定性 harness 已通过）

- 验证统一为最后非空行 `VERIFY_RESULT: PASS|FAIL`，U14/legacy 共用完成门禁。
- redo 清理以目录 + Git 注册项 + task 分支全部不存在为准；失败 409 保留现场。
- U14 质量门 parity：correction / LLM review / preflight / `start` trace；preflight 在 task worktree。
- 确定性 harness 已通过；**三次全新 DB/项目的真实 CLI 仍未跑**。实现与矩阵见 [U14 收尾批次报告](../2026-11-19-u14-closeout/README.md)。

## 9. 附件

- [`golden-report.json`](golden-report.json) — 会话、任务、每步动作与最终状态的原始记录。
- [`session-after-execution.json`](session-after-execution.json) — 执行完成、Accept 前的会话快照；含系统验证“未通过”原文。
- [`analytics-baseline.json`](analytics-baseline.json) — 旧 U13 / 新 U14 的 DFG、conformance、trace 事件计数。
- [`session-after-execution.json`](session-after-execution.json) — 执行完成、Accept 前的会话快照。
- [`ui-session.png`](ui-session.png) — 最终任务状态的 UI 截图。
- [`diffs/`](diffs/) — 三个代码任务的真实 diff。
