# 术语表

> 目的：AgentHub 里有 5 套状态词汇、3 套 trace/event、4 个 “session” 语义。先分清名字，再读代码。
>
> 读法：先看第 1 节的状态词汇，再看第 5 节的“最容易混淆的 5 组”。所有定义以 `prisma/schema.prisma` + `src/lib/orchestrator/state-machine.ts` + 当前代码为准。

---

## 1. 状态词汇：phase / phaseStep / State / Action

| 名字 | 存在哪里 | 取值 | 谁写 | 用途 |
|---|---|---|---|---|
| `phase` | `Session.phase` | `idle` / `alignment` / `execution` / `done` | 只能经 `transitionPhase` | 对话/任务的大阶段；UI Header、恢复逻辑、分析图都用它 |
| `phaseStep` | `Session.phaseStep` | `""` / `pm_confirm` / `architect_plan` / `agent_qa` | 只能经 `transitionPhase` | `alignment` 的子步骤；其他 phase 为空 |
| `State` | 代码派生 | `idle` / `align_pm` / `align_arch` / `align_qa` / `exec` / `done` | `stateFromSession(phase, phaseStep)` | 状态机的复合状态；**不是 DB 字段** |
| `Action` | LLM 决策 / 代码 | `self` / `delegate` / `discuss` / `align_confirm` / `align_decompose` / `align_qa` / `execute` / `verify` / `done` | LLM 提议；代码可纠正 | 状态机转移表的输入 |

### 映射

```text
idle + ""                     → idle
alignment + pm_confirm        → align_pm
alignment + architect_plan    → align_arch
alignment + agent_qa          → align_qa
execution + ""                → exec
done + ""                     → done
未知 phase / 未知 phaseStep    → idle（兜底，防止脏数据卡死）
```

### 关键区别

- **`phase` 是持久化字段；`State` 是运行时派生值。** 看到代码里的 `state`，不要以为 DB 里有一列叫 `state`。
- **`Action` 不是 `Task.status`。** `Action` 描述“下一步流程”；`Task.status` 描述“某个任务做到哪”。
- `self` / `delegate` / `discuss` / `verify` 是 **NON_TRANSITIONING**：合法于任意状态，不写 `phase`。
- `escalate` **不是** `Action` 类型；它是代码在非法转移时发出的 `awaiting_user_input` 内容，表示“需人工介入”。
- 合法转移表在 [`state-machine.ts`](../src/lib/orchestrator/state-machine.ts) 的 `TRANSITIONS`；表外 action 默认 fail-closed，不写 phase。

---

## 2. 任务与成员状态

### Task.status

`Task.status` 共 6 个值（U14 路径严格顺序 `pending → in_progress → reviewing → completed`）：

| 值 | 含义 | 常见入口 |
|---|---|---|
| `pending` | 等待执行 | 架构师创建；取消/纠偏/复活/redo 回退 |
| `in_progress` | 正在执行 | `pending → in_progress` 条件写（互斥闸门） |
| `reviewing` | 执行结束，正在做 Proof of Done 与质量门验收 | `in_progress → reviewing` 条件写（U14 路径） |
| `completed` | 交付已验证，`result` 与 `proof.json` 已持久化 | U14 经 `task-proof.ts` + 质量门通过后 `reviewing → completed`；legacy 经批次审计后条件写 |
| `failed` | 失败 | 契约/能力拒绝、批次异常、审计不可用、敏感越界、proof 失败且纠偏耗尽等 |
| `blocked` | 被上游失败阻塞 | 依赖任务 `failed` 时级联；依赖补齐后自动复活 |

重要：

- **所有状态写入都带前置条件**（`updateMany where { id, status: <前置> }`）。`count === 0` 表示已被其他写者转移，调用方必须弃权并重读，不能盲目覆盖。
- `redo` 只接受 `failed` / `blocked`；`completed` 不会走 redo，自动纠偏才可能把 `completed → pending`。
- `blocked` 在依赖全部 `completed` 后会自动复活为 `pending`，不是永久终态。

### SessionMember.status

`SessionMember.status` 是 **per-session** 的成员状态，不是全局 `Agent.status`：

| 值 | 含义 |
|---|---|
| `idle` | 当前会话空闲 |
| `working` | 正在执行 |
| `done` | schema 允许；当前运行时代码主要用 `working` / `idle` |
| `error` | schema 允许；当前运行时代码主要用 `working` / `idle` |

- 运行时通过 `updateAgentSessionStatus()` 在 Agent 执行前后写 `working` / `idle`。
- 前端 Agent 面板的“在线/工作中”是 `SessionMember.status` + 会话/任务聚合，不是 `Agent.status`。
- `Agent.status` 列仍在 schema 里，但客户端圆点已移除，**已弃用**；不要恢复它作为在线状态。

---

## 3. 三套 trace / event

| 名字 | 存储 | 内容 | 消费者 |
|---|---|---|---|
| `Session.decisionTrace` | JSON 数组字符串 | 每次 Orchestrator 决策：`decisionPoint` / `inputState` / `llmProposal` / `corrections` / `validation` / `actualTransition` | `/api/sessions/[id]/process`、`/api/analytics/process`、流程挖掘；**不回客户端**（GET/list/PUT 全部 omit） |
| `Task.trace` | JSON 数组字符串 | 任务执行事件：`contract` / `start` / `proof` / `cleanup` / `redo` / `error` / `success` / `blocked` / `correction` / `monitor` / `preflight` / `review` / `verification` / `audit_unavailable` | 任务卡 trace Dialog、契约哈希校验、审计、纠偏与同因止损截断、分析 |
| `AgentProcessEvent` | 独立表 | 过程事件：`thinking` / `tool_use` / `tool_result` / `permission_request` / `permission_cancel` | SSE 实时推送 + 刷新后按 `seq` 补发；UI thinking / tool call 区块 |

补充：

- `Task.trace` 的类型里还留了 `retry`，当前主链路没有写这个值；不要把它当现状。
- `decisionTrace` 先落库再派发 handler；写入失败时，后续 `transitionPhase` 会补记（`recordTrace` 逻辑），保证“每个实际 phase 写入都入 trace，且不双记”。
- `AgentProcessEvent.seq` 在**单 Node 进程内**每 session 单调（跨实例不保证），最多 500 条；thinking 单条截断 4KB。`text` / `error` / `done` 流式帧不在这里；最终 result 和系统失败/告警/纠偏消息会写入 `Message`。

### SSE 事件类型

| 类型 | 是否持久化 | 用途 |
|---|---|---|
| `text` / `error` | 否（最终 result/系统消息才进 Message） | 流式文本 / 错误 |
| `done` | 否 | 一条 Agent/Orchestrator 输出结束 |
| `thinking` | 是 | 思考过程 |
| `tool_use` / `tool_result` | 是 | 工具调用与结果 |
| `permission_request` / `permission_cancel` | 是 | 权限确认/取消；补发时不重新弹窗 |
| `status` | 否 | “执行中… / 重试中…”等噪音，UI 过滤 |
| `session` | 否 | CLI 原生 session ID，用于恢复 |
| `task_status` | 否 | 任务看板状态变化 |
| `phase_transition` | 否 | 阶段变化 |
| `awaiting_user_input` | 否 | 等待用户输入 / `escalate` |

---

## 4. 流程词汇

### alignment（对齐）

`alignment` 是 `phase` 的 umbrella，不是单一函数。包含：

- `align_confirm` / `handlePMConfirm` — 产品经理复述需求，等用户确认。
- `align_decompose` / `handleArchitectPlan` — 架构师拆任务；代码任务自动追加 `verify-*` 验证任务；Task + verify 同一事务创建。
- `align_qa` / `handleAgentQA` — 各 Agent 对方案提问；无问题则直接进执行。

`transitionToExecution` 分两条路：

- **任务已存在**：先 `ensureExecutableState`。phase 停在 `align_pm` / `align_arch` / `align_qa` 时，沿合法边恢复到 `exec`；计划未展示/未批准则重新展示计划，**绝不自动执行未批准的计划**。
- **任务为空**：先 `handleArchitectPlan` 补拆并停在 `align_arch` 等待用户明确批准，不跳过审批自动执行；拆解失败则中止。

### discussion（讨论）

`runMultiAgentDiscussion` → `runDiscussion` 让多个 Agent 分轮讨论，结果以 `[DISCUSSION_SUMMARY][STATUS:success|failed]` 写入 `Message.rawContent`。

> 注意：`buildDiscussionSummary` 读取端已退役；`review.ts` 仍写这个前缀，`message-parser` / `buildContextFromHistory` 仍做旧前缀兼容。不要因为“没人读”就删写端或兼容逻辑。

### review（审查）

`reviewResult` 调 Orchestrator LLM 检查单个 Agent 的输出质量；`needsCorrection` 时可自动重试（最多 `MAX_CORRECTION_RETRIES = 3`）。`delegateToAgent` 和 `runMultiAgentDiscussion` 也在这个文件里。

> 注意：自 2026-12-29（`ebbf585` / `d6de952`）起，私聊、`@某人`、群聊讨论与 `delegateToAgent` 全部生产主链路均已停用 `reviewResult` 二次 500 字文本质检，仅保留函数导出供历史单测覆盖；代码任务质量由 `Proof of Done`、项目自带 Lint 硬门禁与独立只读审阅官保障。

### structured monitor（结构化监控）

`structuredMonitorVerdict` 用代码信号与三态 diff（`audit_unavailable / no_change / changed`）判断任务是否“声称完成但没产出”：

- **S1 `declared_files_untouched`**：声明了文件且未显式 `allowNoChange` 时，`no_change` 或 `declared ∩ changed = ∅` 均触发；`audit_unavailable` 不视为空 diff 跳过。
- **S2 `output_schema_violation`**：`outputSchema` 校验失败（no-json / parse-error / missing-fields）；遵循 `schemaMode`（`soft`/`none` 模式下仅告警不升级纠偏）。

默认 **on**（未设 env 即启用），显式 `EXPERIMENT_STRUCTURED_MONITOR=off` 才关闭。U14 路径先跑 `task-proof.ts` 硬校验，通过后 `runCompletionQualityGates` 按 `proofVerified` 跳过冗余 LLM review。

### TaskContract / Proof of Done / cleanup_pending（Phase 2.9）

- **TaskContract**：由 `plan-compiler.ts` 编译并落盘到 `<AGENTHUB_WORKSPACE_ROOT>/contracts/<sessionId>/<taskId>.json` 的任务契约（意图、所需工具、交付物、`acceptance_commands`、`schemaMode`、`allowNoChange`），哈希写入 `Task.trace` `contract` 事件；解析或校验失败直接报 `PLAN_INVALID`，不做有损回退。
- **Proof of Done**：由 `task-proof.ts` 在 `reviewing` 阶段产出并落盘到 `proofs/<sessionId>/<taskId>.json` 的完成证明；要求交付文件存在、`mustChange` 真实变动、`blocked_reason` 为空、schema 通过、验收命令退出码为 `0` 且无越界敏感文件，全绿才进入 `completed`。
- **cleanup_pending**：`u14/lifecycle.ts` 统一清理 worktree 遇句柄或受限子目录无法立即删除时的诚实状态（落盘于 `meta.json` 与 `Task.trace` `cleanup` 事件）；受限子目录可同卷腾退到 `cleanup-pending/` 以释放任务槽位，**绝不把内容任务标 `failed`**。

### preflight（预检）

任务完成后按项目 `package.json` 的 `scripts.{test,build,lint}` 跑命令，结果只写 `Task.trace` 的 `preflight` 事件。

- 默认 **关闭**；`EXPERIMENT_PREFLIGHT_VERIFY=on` 才启用。
- 命令来自白名单键，不来自 LLM。
- 失败只采数据，不自动纠偏（当前 3A 拍板）。

### audit（批次审计）

`auditBatchChanges` 在每批任务结束后用影子 git diff 做**批次级归责**：

| 结果 | 含义 | 处理 |
|---|---|---|
| `pass` | 无敏感越界；普通未声明文件只告警 | 允许写 `result` / `completed` |
| `violation` | 本批声明并集之外出现敏感路径 | 整批 `failed`，清 CLI session，下游 `blocked` |
| `unavailable` | 影子 git 读取失败 | 整批 `failed`，**绝不**当成“没有改动”继续 |

- 审计通过前，不写 `Task.result` / `completed`，不发 `task_status completed` / `done`。
- 共享 `projectDir` 绝不自动删除文件；`cleanupUndeclared` 仅保留给 U14 隔离工作区，且有护栏。
- **空声明边界**：即使本批所有任务的 `declaredFiles` 都为空，`auditBatchChanges` 仍会调用 `getChangedFilesDetailed`（失败仍是 `unavailable`）并对所有变更文件执行 `pickSensitive` 敏感路径检查；仅跳过普通未声明白名单判定。
- 影子 git 会在 `projectDir` 下创建 `.agenthub/shadow-git/` 元数据目录（不在项目根 `git init`，并用 `.agenthub/.gitignore` 自排除）；它不是零文件、零副作用的。

### correction / replan / redo

| 名字 | 谁触发 | 触发条件 | 结果 |
|---|---|---|---|
| **correction（纠偏）** | 自动 | 结构化监控命中（S1/S2）/ LLM 审查 `needsCorrection` | 任务回 `pending`，`correctionCount + 1`，清 CLI session，注入上次问题后重试；最多 3 次 |
| **replan（重拆）** | 自动 | 架构师 0 任务或拆解超时 | 写 `[REPLAN]` 消息，等用户重述；连续 3 次写 `[REPLAN-EXHAUSTED]` 硬停转人工 |
| **redo（重做）** | 用户 | `POST /api/sessions/[id]/tasks/[taskId]/redo`，任务为 `failed` / `blocked` | 重置任务、解锁下游、走主链路 `handleExecution`；**不直接调 executeSingleAgent** |

> `correction` 是“系统认为产出不合格，自动重来”；`redo` 是“用户认为需要重来，手动触发”；`replan` 是“连任务都没拆出来，重走架构师”。
>
> 敏感路径越界**不是** correction：它走 `failBatchForAudit`，整批直接 `failed`，不会回 `pending` 重试。普通未声明文件只告警，可能经 LLM 审查间接触发 correction。

---

## 5. 四个 “session / agent” 语义

| 名字 | 是什么 | 存在哪里 |
|---|---|---|
| **Session** | AgentHub 的聊天会话（群聊 / 私聊），有 `phase`、`projectDir`、`permissionMode` | `Session` 表 |
| **CLI session** | ACP 统一恢复标识 `acp:v1:<platform>:<cwdScope>:<sessionId>`（历史 `cli:` 已停止产生） | `Task.cliSessionId`、`SessionMember.cliSessionId` |
| **member** | 某个 Agent 在某个 Session 中的成员关系，带 per-session 状态 | `SessionMember` 表 |
| **agent** | 全局 Agent 配置：名称、平台、模型、systemPrompt、工具白名单 | `Agent` 表 |

关键规则：

- `Session.projectDir` 是 Agent 的工作目录；任务型会话默认写 task worktree，Accept 才回写 `projectDir`。显式 `AGENTHUB_U14_ISOLATION=off` 时回退为直接写 `projectDir`。
- 执行时优先用 `Task.cliSessionId`；没有则 fallback 到 `SessionMember.cliSessionId`（对齐阶段的 CLI 历史）。
- CLI session 失效/切换必须走 `invalidateCliSession()` 统一入口；不要手写两表 `cliSessionId: null`。
- `SessionMember.status` 不是 `Agent.status`；`Agent.status` 已弃用。
- `Session.type` 当前主要是 `group` / `private`（schema 还允许 `orchestrator`）。

### ACP 相关

| 名字 | 含义 |
|---|---|
| **agent transport** | 统一 ACP v1；三助手共用，旧 Claude/OpenCode CLI adapter 与 `AGENTHUB_AGENT_TRANSPORT` 开关已移除 |
| **ACP resume id** | `acp:v1:<platform>:<cwdScope>:<sessionId>`，复用 `Task.cliSessionId` / `SessionMember.cliSessionId`；平台或目录变化即新会话 |
| **stopReason** | ACP `session/prompt` 的结束原因；只有 `end_turn` 算完整，`max_tokens` / `max_turn_requests` / `refusal` 必须失败 |
| **external ProcessRegistry entry** | 适配器自己读 stdout 的 ACP 进程登记项：只用于会话归属、stop/delete、`session/cancel` 和权限 requestId 路由 |
| **unconfirmed termination** | 父进程已退出但进程树未确认；entry 必须保留，二次 stop 重试确认，不能报“没有进程” |

### U14 相关

| 名字 | 含义 |
|---|---|
| **workspace meta** | `<workspace>/<session>/meta.json`：`projectDir`、`baselineSha`、`acceptedSha`、`acceptedOrder`、`activeBatch`、`operation` |
| **task worktree** | 每个任务的独立 git worktree；从 `accepted` + 依赖闭包创建；`Task.workspacePath` 指向它 |
| **review** | `Task.trace` 里的 `review` 事件：`pending` / `accepted` / `rejected` / `rolled_back` / `invalidated` / `not_applicable`（回退/重做/阻塞重置显式置 `invalidated` 防误 Accept） |
| **VERIFY_RESULT** | 系统验证任务最后非空行的机器标记：`VERIFY_RESULT: PASS` 或 `VERIFY_RESULT: FAIL`；缺失/冲突/格式错误均 FAIL |
| **verification trace** | `Task.trace` 里的 `verification` 事件：判定状态（pass/fail/waiting）、原始标记、摘要；等待上游时不写 failed |
| **operation journal** | `meta.operation`：Accept/Reject/Rollback 的 stage、备份、prevAccepted、projectDir；恢复/删除前必须先处理 |
| **quarantine** | 把普通未声明文件移出 task worktree 到 `backups/undeclared`，不进入 commit/Accept |

---

## 6. 最容易混淆的 5 组

| 容易混淆 | 正确理解 |
|---|---|
| `phase` vs `State` | `phase` 是 DB 字段；`State` 是 `phase × phaseStep` 的派生值 |
| `Task.status` vs `Action` | 任务做到哪 vs 流程下一步做什么 |
| `decisionTrace` vs `Task.trace` vs `AgentProcessEvent` | 决策审计 vs 任务生命周期 vs CLI 过程事件 |
| `correction` vs `replan` vs `redo` | 自动纠偏 vs 自动重拆 vs 用户重做 |
| `Session` vs `CLI session` | 应用聊天会话 vs CLI 原生恢复 ID |

---

## 7. 不要破坏的不变量

- `phase` / `phaseStep` 只能经 `transitionPhase` 写；绕过会被架构守卫拦截。
- Task 状态写入必须带 `status` 前置条件；新增写点补 where 形状测试。
- 每个实际 phase 写入都要进 `decisionTrace`，且不双记。
- `Message.rawContent` 不允许因系统提示/历史文案变更而改写；展示层改写/标记。唯一会覆盖 rawContent 的用户路径是 `regenerate`（`chat/route.ts` 重新生成后 update）。
- 审计 `unavailable` 等于基础设施失败，不等于“没改动”。
- 停止/删除必须等 CLI 进程真实退出；未确认不能删 DB。
