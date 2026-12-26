# 任务执行契约：TaskContract / Proof of Done / Resource Ownership

> 状态：**v1 已实现（Phase 2.9）** | 日期：2026-12-06 | 依据：[三模型自主复刻评测基线](../reports/2026-11-26-three-model-autonomous-eval/README.md) · [Phase 2.9 复跑报告](../reports/2026-12-06-phase29-three-model-eval/README.md)

## 1. 要解决的问题

2026-11-26 的三模型评测暴露了五个现象：

1. “创建代码 + 助手”被误判为创建 Agent。
2. 架构师详细方案在计划解析失败后被有损回退，丢失 FastAPI 后端与 Codex 任务。
3. 只读产品经理被分配写文档任务。
4. 没有落盘 `docs/requirements.md` 的任务仍被标记 `completed`。
5. 纠偏清理 worktree 时遇到 `EPERM`，task 级残留进程持有目录，整条依赖链堵死。

共同根因不是模型能力，而是缺少三组跨阶段不变量：

- **任务契约**：意图、能力、交付物、验收、资源策略没有一份权威定义。
- **完成证明**：系统把“Agent 回复结束”当成“任务完成”。
- **资源所有权**：文件、进程、状态没有统一生命周期。

## 2. 总原则

任务不是一次 LLM 调用，而是一笔事务：

```text
需求清单
  → Plan Compiler（编译与校验）
  → TaskContract（权威契约）
  → Capability Scheduler（能力匹配派发）
  → Executor（隔离执行）
  → Proof Verifier（证明完成）
  → completed

Resource Lifecycle 贯穿：
spawn → 跟踪 → 停止 → 清进程 → 删 worktree → 验证清理
```

## 3. TaskContract

### 3.1 类型

新增 `src/lib/contracts/task-contract.ts`：

```ts
export interface TaskContract {
  version: 1
  taskId: string
  requirementIds: string[]

  intent: {
    goal: string
    nonGoals: string[]
  }

  capabilities: {
    requiredTools: string[]
    allowedPaths: string[]
    /** 可选目录范围（如 tests/**、frontend/src/**）；目录内普通新增文件允许进入 Diff/Accept，敏感路径仍硬拦。 */
    allowedScopes?: string[]
    allowNetwork: boolean
    allowBackgroundProcesses: boolean
  }

  deliverables: Array<{
    path: string
    kind: 'file' | 'test' | 'command-result'
    required: boolean
    mustChange: boolean
  }>

  acceptance: {
    commands: Array<{
      cwd: string
      command: string
      args: string[]
      timeoutMs: number
      required: boolean
    }>
    schemaMode: 'hard' | 'soft' | 'none'
    allowNoChange: boolean
  }

  budget: {
    maxCorrections: number
    deadlineMs: number
  }

  cleanup: {
    worktree: boolean
    terminateProcesses: boolean
  }
}
```

### 3.2 计划编译

新增 `src/lib/services/plan-compiler.ts`。职责：

1. 接收需求清单、架构方案、可用 Agent/能力。
2. 产出 `Plan { requirements, tasks: TaskContract[] }`。
3. 在创建 Task 前做硬校验。

必须校验：

- 每个 `requirementId` 至少被一个任务覆盖。
- 每个任务都有 `assignedAgent`。
- `contract.capabilities.requiredTools ⊆ agent.allowedTools`。
- 文件重叠任务必须有依赖关系；并行任务的 `allowedScopes` 互斥，且任一任务的 `allowedScopes` 不得覆盖另一并行任务的 `declaredFiles`（双向交叉检查，`OVERLAPPING_ALLOWED_SCOPES`）。
- 代码任务必须有验收命令，或显式 `tests: not-required` 理由。
- 验收命令必须可满足（`UNSATISFIABLE_ACCEPTANCE_COMMAND`）：`pytest` 需闭包内 Python 测试文件；`vitest`/`jest`/`npm test` 需 cwd 下 JS/TS 测试文件；`npm run build`/`vite build` 需 `package.json`，Vite 需 `index.html`；非 `.` cwd 需已在闭包声明路径中。
- 技术栈、`declaredFiles` 后缀、验收命令一致。
- 禁止“规格要求后端，计划只有前端”这类覆盖缺口。
- 计划任务默认 `schemaMode='soft'`（显式 `hard` 保留），format 警告不再单独触发整任务重写。

> **已知缺口（2026-12-25 根因调研，均已在本轮/后续修复）**：① 未校验验收命令与声明文件的可满足性（`pytest`/`npm test` 未声明测试文件、`npm run build` 缺入口文件会导致不可满足契约与纠偏死循环）；② `requirements` 由架构师自写、覆盖校验是自证的，规格只做关键词检测且截断 8,000/12,000 字符；③ 架构方案只进聊天消息不落盘，下游只拿被截断到 4,000–6,500 字符的依赖块；④ 纠偏是清空 worktree + 作废 CLI 会话 + 整任务重写而非增量修复。详见 [任务失败根因调研](../reports/2026-12-25-why-tasks-fail-root-cause/README.md) 与 Phase 2.10（`docs/TODO-NEXT.md`）。**2026-12-25 落地进展**：Batch 1–3 + 复核加固（`3cd291f`/`e2f25af`）后，B1 实测（[报告](../reports/2026-12-25-phase210-ab-eval/README.md)，3/8 任务）暴露 `architecture.md` 围栏解析丢失、OpenCode 宿主配置泄漏、瞬时超时死锁，已由 `88c3c7f`/`a8b29c5`/`5bbc272` 根治（全语言行锚定围栏提取、OpenCode `XDG_CONFIG_HOME` 隔离、ACP 360s 空闲/只读副作用区分、瞬时失败增量续跑 + `meta.taskBaseShas`、嵌套 `node_modules` 复用、`TASK_TOO_LARGE`）；B2 实测（[报告](../reports/2026-12-25-phase210-ab-eval-b2/README.md)，7/10 业务任务 PASS、0 业务代码失败、2B 首次自然闭环）暴露多提交依赖 cherry-pick 冲突、批次建树异常连坐、宿主 `NODE_ENV` 泄漏，已由 `c5303cf` 根治（单提交 squash 不变量 + range 兜底、按任务隔离建树异常、`child-env.ts` 子进程环境清洗、OpenCode 模式重试）。仍余：B3 零介入到达 `done` + Accept 写回独立全栈冒烟、业务型 2B 实跑、规格小节需求派生、结构化结果独立通道、更广路由守卫收敛、模型/预算/运行层。

### 3.3 禁止有损回退

当前 `alignment.ts:379-394`：

```text
架构师自由文本 → parseJSON 失败 → decomposeTasks(原始需求 + 角色名)
```

改为：

```text
架构师输出 architecture.md + plan.json
→ 解析 plan.json
→ 失败：把 architecture.md + 需求清单 + 角色能力交给同一架构师做严格 JSON repair
→ 仍失败：停止，报 PLAN_INVALID
```

不再调用信息更少的 `decomposeTasks()` 兜底。

### 3.4 持久化（v1 不改 Prisma）

- 契约文件：`<AGENTHUB_WORKSPACE_ROOT>/contracts/<sessionId>/<taskId>.json`
- `Task.trace` 追加 `contract` 事件：`contractId`、`hash`、`version`、路径。
- 每次执行前校验 hash；契约被改写则拒绝运行。
- `Task.declaredFiles` 仍保留，用于现有审计兼容；契约是权威来源。

## 4. Proof of Done

### 4.1 状态顺序

```text
pending → in_progress → reviewing → completed
              ↑             ↓
              └── correction
```

- `Task.status` 是 String，可直接扩展 `reviewing`，不需要 migration。
- 在 `reviewing` 期间跑质量门；全绿才写 `completed`。
- 现有 `u14-pipeline.ts:533-543` 先 completed、`635-650` 后质量门的顺序必须反过来。
- **任务分支提交不变量（2026-12-25 B2 后加固，`c5303cf`）**：`commitTaskChanges` 传入 `baseSha` 并在其非直接父提交时 `git reset --soft <baseSha>` + `git add -A` 重新提交，保证任务分支相对基线只有一个原子 commit（无变化时返回 `baseSha`）；`createTaskWorktree` 与 `acceptTask` 对历史多提交依赖用 `cherryPickCommitOrRange` 按 `baseSha..commitSha` squash-apply 兜底（失败时 abort + `reset --hard HEAD`）；worktree 创建异常按任务粒度隔离，仅标失败该任务并清理冲突 worktree，不再连坐同批健康任务。

### 4.2 证明器

新增 `src/lib/services/task-proof.ts`：

```ts
verifyTaskProof({
  contract,
  worktree,
  baseSha,
  commitSha,
  result,
  changedFiles,
}): Promise<TaskProof>
```

检查：

1. `required` 交付物存在。
2. `mustChange` 文件出现在 task diff；无变化必须 `allowNoChange: true`。
3. result JSON 的 `blocked_reason` 为空。
4. `schemaMode` 按契约执行：默认 `soft`（缺 JSON/字段只告警，不单独触发整任务重写）；显式 `hard` 不通过即失败。
5. 验收命令在 worktree 真实执行，记录退出码/耗时/输出摘要。
6. 文件边界与 sensitive path 审计通过；`allowedScopes` 内的额外普通文件不算越界，敏感路径始终硬拦截。
7. 独立测试/审查是第二道，不能替代文件、diff、退出码。
8. 失败按归一化指纹（如 `cmd:pytest:exit=5`）分类；同任务连续两次同指纹止损，标 `failed` 并区分实现故障/契约缺口。
9. 运行期瞬时失败（ACP 空闲无输出超时、`[withTimeout]` 单任务超时、ACP 进程异常退出）经 `classifyTransientRuntimeFailure` 分类：保留 worktree 与 `meta.taskBaseShas` 跨 turn 增量续跑（`correctionCount + 1`，受 `maxCorrections` 约束；完成/重置/回退清空 `taskBaseShas`）；敏感路径、契约校验、能力不匹配、同因止损与达到上限永不自动恢复。
10. 所有 Agent 与验收/preflight 子进程统一经 `src/lib/contracts/child-env.ts` 的 `buildSanitizedChildEnv()` 剥离宿主 `NODE_ENV`、`DATABASE_URL`、`PORT`、`HOSTNAME`、`NEXT_*`/`__NEXT_*`、`AGENTHUB_*`；OpenCode 默认用 `XDG_CONFIG_HOME` + `OPENCODE_DISABLE_CLAUDE_CODE*` 隔离宿主全局规则/MCP（`AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门），`set_mode('agenthub')` 遇异步加载 `mode not found` 短退避重试。

### 4.3 空 diff 三态

当前 `structured-monitor.ts:56-65` 在 `changedFiles.length === 0` 时跳过 S1，导致零产出可完成。改为：

```text
audit_unavailable → 重试测量，不判任务失败
no_change         → 契约不允许无变化时失败
changed           → 正常检查 declaredFiles
```

### 4.4 Proof 落盘

`<AGENTHUB_WORKSPACE_ROOT>/proofs/<sessionId>/<taskId>.json`：

```json
{
  "contractHash": "...",
  "deliverables": [{ "path": "docs/requirements.md", "exists": true, "changed": true }],
  "commands": [{ "command": "pytest -q", "exitCode": 0, "durationMs": 1234 }],
  "schema": "ok",
  "audit": "pass",
  "blockedReasons": [],
  "verifiedAt": "..."
}
```

`Task.trace` 记录 `proof` 事件和 hash。

## 5. Resource Ownership

### 5.1 唯一清理入口

新增 `src/lib/u14/lifecycle.ts`：

```ts
destroyTaskWorkspace({ sessionId, taskId, workspaceRoot }): Promise<WorkspaceCleanupResult>
```

顺序：

1. workspace 标 `cleanup_pending`。
2. 取消 ACP session。
3. 杀任务进程树。
4. 全系统扫描 task ID/路径/Claude 编码路径，杀残留。taskId 命令行 needle 只允许足够具体的 ID（UUID / ≥16 位含数字与分隔符的长 slug），路径 needle 有最小长度护栏；当前进程及其祖先进程链与 ≤4 PID 永不进入杀进程集合；配套 Windows PEB CWD 精确匹配（见 `src/lib/adapter/process-tree.ts`）。
5. 等待进程退出与文件句柄释放。
6. `git worktree remove`。
7. 删除 `task/<taskId>` 分支。
8. 验证目录/注册项/分支均不存在。
9. 标 `clean`，记录证据。

所有入口必须使用它：`actions.ts`、`u14-pipeline.ts` 纠偏、redo route、`reconcile.ts`、session delete、启动恢复。禁止在 lifecycle 外直接调用 `removeTaskWorktreeStrict()`。

### 5.2 清理状态与内容状态分离

- `Task.status`：`pending / in_progress / reviewing / completed / failed / blocked`
- workspace 状态放 U14 `meta.json`：`active / cleanup_pending / clean`

清理失败不能把内容任务标 `failed`；应保留 proof/result，进入 `cleanup_pending` 并重试。redo 先确保 workspace clean，再重置内容状态。

### 5.3 进程 containment

- **v1**：统一 reaper + 三重匹配 + 1s/3s/9s 重试。
- **v2**：Windows Job Object，每 task 一个 Job，ACP 根进程及后代加入，禁止 breakaway，关闭 Job 强杀全部。Job Object 或容器才是真正的资源边界。

## 6. 能力调度

新增 `validateTaskAssignment(contract, agent)`：

```text
contract.capabilities.requiredTools ⊆ agent.allowedTools
```

不满足则拒绝计划。

文档角色有两种处理：

1. 给产品经理/架构师增加 `Write/Edit`，用 U14 worktree + `declaredFiles` 限制到 `docs/**`。
2. 保持只读，由服务端把结构化返回落盘。

推荐 1；派发前校验比 prompt 可靠。

## 7. 落地顺序

### Phase 0：回归测试

- `tests/task-contract.test.ts`：后端缺失、能力不匹配时拒绝计划。
- `tests/task-proof.test.ts`：无文件/`blocked_reason` 不能 completed；显式 `allowNoChange` 才允许零变更。
- `tests/u14-cleanup.test.ts`：纠偏先回收进程；模拟残留进程进入 `cleanup_pending`；重试成功。
- `tests/chat-router.test.ts`：“创建可运行代码 + 助手”不误路由。

### Phase 1：TaskContract + Plan Compiler

计划正确、能力匹配、契约落盘。

### Phase 2：Proof of Done

completed 后移，所有任务先 reviewing，proof 通过才 completed。

### Phase 3：Resource Lifecycle

统一清理入口，补 Job Object，清理失败可重试。

### Phase 4：自主批准

新增 `autonomy: supervised | auto`。`auto` 只自动批准通过契约、能力、预算校验的计划。

## 8. 验收标准

用同一份 `EVAL_SPEC.md` 重跑，必须同时满足：

- 计划包含 FastAPI 后端、React 前端、Codex 后端任务。
- 只读角色不会接到写文件任务。
- 没落盘的任务不可能 completed。
- 纠偏清理先杀残留进程，不再 `EPERM`。
- 清理失败不会把内容任务误标 failed。
- 所有 completed 任务都有 `proof.json` 和真实命令退出码。

## 9. 明确不做

- 不为了通过评测放宽 `blocked_reason`、schema 或文件检查。
- 不把 LLM 审查当作唯一完成证明。
- 不在没有 Job Object/容器时宣称“安全沙箱”。
- 不新增永久双写兼容；v1 用现有字段与 workspace 文件，后续如加 DB 字段需单独决策。
