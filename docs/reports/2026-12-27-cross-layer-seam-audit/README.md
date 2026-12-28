# AgentHub 全仓跨层接缝与演化漂移审计报告（2026-12-27）

> 审计基线：`master @ 2d0222f`（全量 210 测试文件 / 1,845 passed / 4 skipped，`npm run build` ✓ 29/29 路由）
> 清零状态：**23/23 全部修复并验证闭环（`master @ 0f87b02`，213 文件 / 211 passed / 2 skipped / 1,878 passed / 4 skipped，`npm run build` ✓ 29/29 路由，Playwright 3100 端口与 Windows 启动器 3105 端口真机实测全通过）**
> 审计方式：3 路并行只读审计（UI↔API 契约、Auth/Config/Team/Launcher、Orchestrator↔Alignment↔U14↔Recovery）+ 主对话核心 P0 逐行复核
> 范围说明：本报告专注「架构演进导致新旧规则失步」与「单模块全绿但跨层接缝失配」两类真实缺陷；`2d0222f` 已修复的 6 项流程漏洞（开始对话非法 `type`、留空目录回落 `process.cwd()`、`regenerate` 覆写计划/旧答回发、刷新恢复 `isRunning`/`pendingPermissions`、未验先合入门禁）已排除。

---

## 总览

- **共定位 23 项已实证跨层缺陷**：**8 项 P0**（直接打断主流程、丢数据或明文泄密）/ **10 项 P1**（高频状态失步、旧页/向导漂移与生命周期漏口）/ **5 项 P2**（次级一致性边界）。
- **零 Prisma Schema 变更**：全部 23 项均可按 3 个独立批次外科手术式收口，不影响数据库迁移，且须严守单文件 `≤ 800` 行红线（高水位警戒：`workspace.ts` 799、`plan-compiler.ts` 793、`u14-pipeline.ts` 788、`acp-adapter.ts` 787、`agent-panel.tsx` 787、`chat-area.tsx` 756、`process-registry.ts` 753）。

---

## 一、P0 — 核心主链路阻断 / 数据破坏 / 密钥泄露（8 项）

### P0-1. 进入执行前发送空 `awaiting_user_input: ''` 把前端 `loading` 置为 `false`
- **双端定位**：
  - 后端：`src/lib/services/alignment/execution-entry.ts:270-272`（在 `await handleExecution(...)` 之前发出 `awaiting_user_input: ''`）。
  - 前端：`src/lib/hooks/use-chat.ts:169-174, 352-356`（未判 `event.content` 非空即执行 `setLoading(false)`）。
- **根因**：跨层语义冲突（后端用空串清空等待态，前端一律按“进入人工等待、停止加载”处理；活跃 POST 流分支内不会再把 `loading` 翻回 `true`）。
- **失效场景**：点「批准并开始执行」后任务一开跑，输入框立刻退回普通「发送」模式（无「插话/停止」按钮），用户试图插话会走 `POST /chat` 撞 429 `SESSION_BUSY`；底部 `ContextActionBar` 误弹「断点继续执行」；顶栏目录编辑与权限切换在持锁期误解锁。
- **修复方向**：`use-chat.ts` 仅在 `Boolean(event.content)` 时 `setLoading(false)`（空串仅 `setAwaitingInput(null)`），并移除 `execution-entry.ts:271` 冗余空事件（前一行 `phase_transition: 'execution'` 已清 `awaitingInput`）。

### P0-2. Proof 验收命令跑超 15 秒时点「停止」，会话永久锁死在 `cancelled` 态
- **双端定位**：
  - 验收端：`src/lib/services/task-proof.ts:207-360`（`runContractAcceptanceCommand` 用裸 `spawn()`，未登记 `processRegistry`，也未接 `getSessionCancelSignal(sessionId)`）。
  - 停止/回收端：`src/app/api/sessions/[id]/stop/route.ts:25-44`（等锁 15s 超时返回 `202` 并跳过 `clearSessionCancel`）；`src/lib/services/session-runner.ts:126-135`（`finally` 释放锁但不清取消标记）；`src/app/api/sessions/[id]/route.ts:281-291, 349`（`DELETE` 409 后 `finally` 仅清 `deleting` 漏清 `cancelled`）。
- **根因**：进程归属与取消生命周期接缝遗漏。
- **失效场景**：`pytest`/`npm test`/`npm run build` 运行超过 15 秒时点「停止」，`/stop` 返回 202 保留 `isSessionCancelled(id) === true`；等命令结束锁释放后，UI 回到空闲无停止按钮，但该会话后续一切 `POST /chat`、`/redo`、`/steer` 永久报 `409 会话正在停止或删除` 直到重启服务。
- **修复方向**：将 `sessionId` / `getSessionCancelSignal(sessionId)` 传入 `verifyTaskProof → runContractAcceptanceCommand` 在取消时立即终止子进程树；在 `session-runner.ts` `finally`（释放锁后）当 `!isSessionDeleting(sessionId)` 且 `processRegistry` 无未确认残留时调用 `clearSessionCancel(sessionId)`。

### P0-3. `handleArchitectPlan` 丢弃用户当前消息与 PM 追问回复，非 `[REPLAN]` 时永远只读第 1 轮提问
- **双端定位**：
  - 规划端：`src/lib/services/alignment/architect-plan.ts:55-68`（仅当上条 orchestrator 消息以 `[REPLAN]`/`[REPLAN-EXHAUSTED]` 开头时 `isReplan = true`，否则写死 `history.find(m => m.role === 'user')?.rawContent || message`），且 L95-169 未写回 `SessionMember.cliSessionId`。
  - 路由/提示端：`src/lib/services/chat-router.ts:336-341`、`src/app/api/sessions/[id]/chat/route.ts:261`（明确告知用户「请直接发送修改意见重新拆解」）。
- **根因**：状态机上下文传递断层。
- **失效场景**：(1) `align_pm → align_decompose` 回答 PM 澄清问题后架构师完全看不到第 2 轮补充；(2) `align_arch → align_decompose` 提计划修改意见被丢弃，原样重出计划 1；(3) `done → align_decompose` 追做新功能被丢弃，重拆早已完工的第 1 轮需求。
- **修复方向**：向 `buildArchitectPlanPrompt` / `decomposeTasks` 传入结构化对齐上下文（原始需求 + PM 确认与后续用户补充/修改意见 + 当前 `message`），且 `done → align_decompose` 以新用户消息为主需求。

### P0-4. 无锁 `POST /steer` 在对齐/QA 期间写入 `role: 'user'` 消息，击穿 `[PLAN_APPROVED]` 批准门禁
- **双端定位**：
  - 写入端：`src/components/chat-area.tsx:400-414`（只要 `loading === true` 一律走 `/steer`）；`src/app/api/sessions/[id]/steer/route.ts:44-51, 91-98`（不校验 `isSessionRunning && session.phase === 'execution'`，直接写入 `role: 'user'` 消息 `[运行中插话] ...`）。
  - 门禁端：`src/lib/services/alignment/execution-entry.ts:81-91`（`ensureExecutableState` 检查 `approvalIndex >= latestUserIndex`）、`src/lib/services/alignment/plan-protocol.ts:116-120`（`findLastUserIndex`）、`src/lib/services/alignment/architect-plan.ts:67`。
- **根因**：新加无锁插话通道与既有计划审批时间序门禁冲突。
- **失效场景**：点「确认执行」写入 `[PLAN_APPROVED]` 后进入 `handleAgentQA`，此时用户插话会追加一条 `role: 'user'` 记录在 `[PLAN_APPROVED]` 之后；QA 无问题尝试 `transitionToExecution` 时被 `ensureExecutableState` 拒绝并打回 `align_arch`。此外空闲态写入的 steer 会残留为 `pending` 并污染未来不相关的执行。
- **修复方向**：`POST /steer` 仅允许 `isSessionRunning(sessionId) && session.phase === 'execution'`（否则 409）；`findLastUserIndex` 与 `architect-plan.ts` 排除 `[运行中插话]` 消息；执行结束或重拆时过期未消费的 `pending` 插话。

### P0-5. 聊天侧栏 `AgentPanel` 编辑智能体清空 `systemPrompt`，且 `CreateAgentDialog` 残留脏 `providerRef` 串用他人密钥
- **双端定位**：
  - 列表/编辑端：`src/app/api/sessions/[id]/agents/route.ts:12` 与 `src/app/api/agents/route.ts:18` 省略 `systemPrompt`；`src/components/agent-panel.tsx:136-150, 404, 636-650` 直接把列表项传给 `CreateAgentDialog`；`src/components/create-agent-dialog.tsx:92-110, 153-172, 218, 324-343` 未拉详情且在 `reset()` / 切回「手动配置」时漏清 `providerRef`。
  - 后端覆盖端：`src/app/api/agents/route.ts:62-95` 与 `src/app/api/agents/[id]/route.ts:44-80` 优先使用 `providerRef` 覆盖 `baseUrl` 与 `apiKey`。
- **根因**：演化漂移（列表瘦身与 #34 `providerRef` 脱敏未补齐弹窗详情加载与状态重置）。
- **失效场景**：(1) 在右侧栏点任意 Agent「编辑」，`System Prompt *` 恒空白，改个模型/颜色点保存直接被拦，用户被迫重写导致永久覆写原提示词；(2) 先选服务商 A 再切回「手动配置」或复用弹窗新建/编辑 Agent B，服务端收到残留 `providerRef`，静默把服务商 A 的密钥和 `baseUrl` 写入 Agent B。
- **修复方向**：`CreateAgentDialog` 在 `open && editAgent?.id` 时 `GET /api/agents/${editAgent.id}` 回填完整字段（加载完前禁保存）；在 `reset()`、弹窗开关、下拉切回 `""` 及手动改 `baseUrl` 时一律 `setProviderRef(null)`。

### P0-6. `POST /api/sessions/[id]/members` 原样返回 `agent: true`，明文泄露 `agent.apiKey`
- **双端定位**：
  - 泄漏端：`src/app/api/sessions/[id]/members/route.ts:36-41`（`include: { agent: true }`）。
  - 参照/调用端：同文件 `GET`（L13）明确 `select` 排除 `apiKey`；`src/components/agent-panel.tsx:632, 659` 新建/导入 Agent 后即刻触发该 `POST`。
- **根因**：#34 密钥脱敏遗漏同文件 `POST` 响应体（同时缺少 `session` 存在性检查，传入不存在 ID 撞外键 `P2003` 报 500）。
- **修复方向**：`POST` 改用与 `GET` 一致的 `agent.select` 白名单（排除 `apiKey`），写入前校验 `session` 存在（缺失回 404）。

### P0-7. 首页右下角 `ChatFab` 发起新私聊漏传 `agentIds` 必报 `400` 彻底不可用
- **双端定位**：
  - 前端：`src/lib/hooks/use-chat-fab.ts:38-41, 55, 62-79`（沿用旧版两步建房：`POST /api/sessions` 不传 `agentIds`、不检 `res.ok`，拿 `undefined` 调 `/members`）。
  - 后端：`src/app/api/sessions/route.ts:58-66`（P3 #17 要求 `type === 'private'` 必传非空 `agentIds`）。
- **根因**：P3 #17 接口收紧未同步改造 `use-chat-fab.ts`。
- **失效场景**：首页右下角悬浮聊天选任一尚未建过私聊的智能体，建房恒 400，`sessionId` 变 `undefined`，界面看似正常但发消息/点示例毫无响应。
- **修复方向**：单步 `POST /api/sessions` 传 `agentIds: [agent.id]`，删除多余 `/members` 调用，补全 `res.ok` / `Array.isArray` 校验与 toast 回退，建房后派发 `agenthub:sessions-changed`。

### P0-8. 实时新消息挂前端随机 UUID，未刷新页面前「回复 / 重新生成 / 置顶」全线报错
- **双端定位**：
  - 前端：`src/lib/hooks/use-chat.ts:132-145, 372-377`、`src/components/chat-area.tsx:440, 463-473`。
  - 后端：`src/app/api/sessions/[id]/chat/route.ts:53-63, 183, 249-252`、`src/lib/services/chat-router.ts:428-431, 506-508`、`src/app/api/sessions/[id]/messages/[messageId]/route.ts:18-36`。
- **根因**：前端用 `crypto.randomUUID()` 乐观渲染，后端 `done` 帧除 `regenerate` 外不透传真实落库 `messageId`，回合结束也未对齐 ID。
- **失效场景**：同会话未刷新前，对刚发/刚收的消息点「回复」报 400 `Referenced message not found`、点「重新生成」报「原消息不存在」、点「置顶」404 静默失败。
- **修复方向**：后端发送 `user_message` / `done` 帧时透传真实 DB `messageId`（或在 `send()` 正常结束时静默对齐真实 ID）。

---

## 二、P1 — 高频状态失步 / 演进漂移 / 运维生命周期漏洞（10 项）

### P1-1. 后端从未发 `phase_transition: 'done'`（`redo` 也不发 `'execution'`）；Diff 审阅不刷新聊天区且把 `AgentPanel` 锁死在 1 秒狂刷
- **双端定位**：`src/lib/execution/u14-pipeline.ts:766-780`、`src/lib/execution/pipeline.ts:650-690`、`src/app/api/sessions/[id]/tasks/[taskId]/redo/route.ts:212`、`src/lib/u14/actions.ts:365-368, 535-538` ↔ `src/components/agent-panel.tsx:167-180, 744-757`、`src/components/chat-area.tsx:226-227`、`src/lib/hooks/use-chat-session-helpers.ts:46-52`。
- **失效场景**：任务全部完成后不刷新页面，顶栏永久停在「执行」步、后台完工桌面通知永远不触发；Diff 审阅/回滚后 `BatchBroadcastCard` 与 `SessionHeader` 不刷新，且 `AgentPanel` 用 `setRedoPollFast(v => !v)` 导致点一次 Diff 后永久每秒轮询 `/tasks`。
- **修复方向**：`transitionPhase(..., 'done')` 后发 `phase_transition: 'done'`，`redo`/`reject`/`rollback` 回退执行态发 `phase_transition: 'execution'`；`AgentPanel` 改独立 `refreshTick` 刷新并派发 `agenthub:tasks-changed` 同步 `ChatArea`。

### P1-2. `events/route.ts` ↔ `SessionEventBus` ↔ `use-chat.ts` 重放与直播三处接缝
- **双端定位**：`src/lib/services/session-event-bus.ts:27, 57-59`、`src/app/api/sessions/[id]/events/route.ts:95-154`、`src/lib/services/event-log.ts:196-202` ↔ `src/lib/hooks/use-chat.ts:127-166, 346-374`。
- **失效场景**：(a) 30 秒内刷新页面会把终态 `done`/`error` 重放帧追加成**重复气泡**；(b) 单 Agent 私聊/`@Agent`/`delegate`/`regenerate` 刷新后因终态非 `orchestrator`，`loading` 永久卡死为 `true`；(c) 异步 SQLite 写入与同步总线推送之间 `cursor` 提前跨过未落盘 `seq` 致事件丢帧。
- **修复方向**：`use-chat.ts` 收到 `event.replay` 终态帧时清 `loading` + 调 `loadMessages()` 而非追加假气泡；`SessionRunner` 收尾发统一 `run_finished` 信号；`events/route.ts` 遇 `ev.seq > cursor + 1` 先回补 DB 再推进游标。

### P1-3. `SetupWizard` 与 `/api/config/{detect-platform,test-connection,orchestrator}` 严重滞后于 ACP-only
- **双端定位**：`src/components/setup-wizard.tsx:65, 84-165, 259-263, 331, 360-380`、`src/lib/cli-detect.ts:127-173`、`src/app/api/config/test-connection/route.ts:24-69`、`src/app/api/config/orchestrator/route.ts:37-65` ↔ `src/lib/adapter/acp-agents.ts:249-265`、`prisma/seed.ts:17-67`。
- **失效场景**：(1) 仅装 OpenCode/Codex 或下拉切换平台时，6 个预设角色留在 `claude-code` 必挂，且向导发送空凭据清空已有 Orchestrator 密钥、`POST /api/config/orchestrator` 换平台未调 `invalidateAgentCliSessions`；(2) 装了 CLI 但缺 `D:\agenthub-acp` 转接包时仍假绿；(3) CC-Switch 导入后点测试连接发空草稿必假红；(4) 残留已不存在的「LLM API 模式」引导。
- **修复方向**：探测与默认选中优先 `acpAvailable === true`，`test-connection` 校验 `acpAvailable` 并支持 `{ useSaved: true }`；向导清理「LLM API 模式」、默认把所选 CLI 同步至预设角色且不清空既有凭据；`orchestrator` 路由持久化 `orchestrator_platform` 并失效 CLI 会话。

### P1-4. 允许修改预设角色 / `Orchestrator` 名称，且删 Agent / 踢成员缺在途任务与私聊守卫
- **双端定位**：`src/app/api/agents/[id]/route.ts:71-86, 104-121`、`src/app/api/sessions/[id]/members/route.ts:69-76` ↔ `src/lib/services/alignment/{architect-plan.ts:71,253,432, pm-confirm.ts:70}`、`src/lib/services/plan-compiler.ts:311,653`、`src/app/api/sessions/[id]/tasks/[taskId]/redo/route.ts:289,435-441`、`src/app/api/sessions/[id]/chat/route.ts:271,314`。
- **失效场景**：改名「架构师」「产品经理」「前端/后端工程师」直接击穿 Plan Compiler 与对齐流；删除挂着待办任务的自定义 Agent 后 `redo` 把 `phase` 推进到 `execution` 再早退卡死；私聊唯一成员被删后退化为群聊决策。
- **修复方向**：`PUT /api/agents/[id]` 禁改 `isPreset`/`isOrchestrator` 的 `name`（前端置灰），补 `XSS_TAG_RE` 与 `P2002 → 409`，自定义 Agent 改名同步更新 `Message.agentId`；`DELETE /api/agents/[id]` 拦截 `isOrchestrator` 及在途任务/运行中会话（409）；`DELETE /members` 拦截 `isOrchestrator` 与私聊最后成员。

### P1-5. `DELETE /api/sessions/[id]` 与执行后重拆残留磁盘/DB 脏产物，启动 `reconcile` 误扫新顶层目录
- **双端定位**：`src/app/api/sessions/[id]/route.ts:310-344`、`src/lib/u14/lifecycle.ts:429-460`、`src/lib/u14/reconcile.ts:80-108`、`src/lib/services/reconcile.ts:39`、`src/lib/services/alignment/architect-plan.ts:170-179, 270-338` ↔ `src/lib/contracts/verification-spec.ts:127-189`。
- **失效场景**：(1) 删会话漏清 `contracts/<sid>`、`proofs/<sid>`、`runs/<sid>`、`agenthub-scratch/<sid>`；(2) 启动 `reconcile` 只跳过 `contracts`/`proofs`，漏排 `runs`/`memory`/`projects`/`.opencode-isolated-config` 每次刷日志告警，且 `reconcileStaleQueueRuns` 反复扫已删会话；(3) 执行后重拆保留旧 `failed` 的 `verify-1` 与旧 `architecture.md`，即使新方案和 `verify-2` 全过也永远进不了 `done`。
- **修复方向**：抽共享保留目录表并在 `DELETE` 与启动清扫一并移除会话级外置产物，向 `reconcileStaleQueueRuns` 传入 `validSessionIds`；重拆时清理旧契约/`architecture.md` 并退役旧 `failed`/`pending` `verify-*`。

### P1-6. `redo` 越权/早退、`getOrchestratorDecision` 6 分钟静默死锁、残留 `process.cwd()` 与空目录 `@Agent` 崩溃
- **双端定位**：`src/app/api/sessions/[id]/tasks/[taskId]/redo/route.ts:231-238, 420-430`、`src/lib/orchestrator/planner.ts:71-88`、`src/lib/services/review.ts:160-188`、`src/lib/services/chat-router.ts:387-389`、`src/lib/execution/pipeline.ts:58-59`、`src/app/api/sessions/[id]/chat/route.ts:122-128, 281, 300`。
- **失效场景**：(1) 无 `*测试*` 角色时重做 `verify-*` 翻到 `execution` 后因 `!task.assignedAgentId` 早退返 200 不执行，`redo` 还拉全库 Agent 且可在 `align_arch` 绕过未批计划；(2) `getOrchestratorDecision` 传 `permissionMode: 'default'` 配空 `onChunk` 遇工具请求挂死 6 分钟，`delegateToAgent` 重试则丢失 `permissionMode` 全拒工具；(3) 3 处旧路径仍回落 `process.cwd()`，而空目录群聊 `@Agent`/`regenerate` 传空串触发 ACP 崩溃。
- **修复方向**：`redo` 移除 `!task.assignedAgentId` 早退、按 `sessionMember` 取成员并限制仅在 `exec`/`done` 或过 `ensureExecutableState`；`planner.ts` 传 `permissionMode: undefined`、`review.ts` 透传 `permissionMode`；统一走 `resolveAlignmentWorkDir` 且 legacy `pipeline.ts` 拒空目录。

### P1-7. `handleExecutionU14` 缺 `try/finally` 收尾、预算熔断死循环、同批 2B 级联误报 `failed` 与 U14 漏唤醒 `blocked`
- **双端定位**：`src/lib/execution/u14-pipeline.ts:154-182, 363-396, 524, 738-785`、`src/app/api/sessions/[id]/runs/route.ts:33-36`、`src/lib/execution/u14/verification-rollback.ts:365-370, 421-438`、`src/lib/execution/u14/task-review-stage.ts:127-143, 183-190`。
- **失效场景**：(1) U14 主循环抛未捕获异常时 `queue-state.json` 永久卡 `running` 且 `GET /runs` 不检 `isSessionRunning`；(2) 预算熔断后点「继续执行」每次仍先烧决策 LLM 再撞熔断并重复发 Webhook；(3) 同批 2B 级联毁掉 `in_progress` 兄弟工作树后，审阅循环未跳过非 `in_progress` 导致报错并把该任务标 `failed`；(4) U14 缺 legacy `pipeline.ts:242-255` 的 `blocked → pending` 唤醒循环。
- **修复方向**：外层 `try/finally` 保证 `finalizeQueue` + 清 `activeBatch`，`GET /runs` 对失活 `running` 合成 `interrupted`；超预算时「继续执行」前置拦截；`task-review-stage` 跳过非 `in_progress` 且 `markTaskStageError` 检查 CAS `count === 1`；移植 `blocked → pending` 唤醒并统一 `blocked` 完成口径。

### P1-8. 只读令牌与 `src/proxy.ts` 接缝 + 错误提取丢弃后端中文 `message`
- **双端定位**：`src/proxy.ts:27-30, 38`、`src/lib/contracts/access-auth.ts:42, 171-180`、`src/app/(dashboard)/page.tsx:97-105`、`src/app/(dashboard)/agents/[id]/page.tsx:55`、`src/app/api/sessions/[id]/route.ts:48-87`；前端错误解析见 `src/lib/http-error.ts:4-11`、`src/lib/hooks/use-sessions.ts:25-33`、`src/components/task-diff-dialog.tsx:85, 160` 等。
- **失效场景**：(1) `/icon.svg` 未放行致登录页 307 重定向；(2) 只读用户进首页被 `SetupWizard` 拦死、进 `/agents/[id]` 调 `POST /detect-platform` 必 403、`GET /api/sessions/[id]` 对只读请求仍写库重置任务；(3) 前端多处只展示 `READ_ONLY_ACCESS`/`ACCEPT_CONFLICT` 等英文码，丢弃后端已拼好的中文原因。
- **修复方向**：`/icon.svg` 加入 `PUBLIC_PATHS` 与 `proxy.ts` matcher 排除；`/api/config/detect-platform` 补 `GET`；`WorkspacePage` 对 `readonly` 不弹引导、`GET /sessions/[id]` 对 `readonly` 跳过写库恢复；统一错误提示优先级为 `data.message || data.error || fallback`。

### P1-9. 旧页面/次级入口演进漂移（`/projects/[id]`、`/projects`、`ProviderImportDialog`、`TaskDagGraph`、`respondPermission`）
- **双端定位**：`src/app/(dashboard)/projects/[id]/page.tsx:61-261`、`src/app/(dashboard)/projects/page.tsx:43-51`、`src/app/chat/page.tsx:166-172`、`src/components/provider-import-dialog.tsx:33-79`、`src/app/api/providers/import/route.ts:13-49`、`src/components/task-dag-graph.tsx:385`、`src/lib/hooks/use-chat.ts:472-486`。
- **失效场景**：(1) `/projects/[id]` 用 UUID 映射 `Message.agentId` 角色名致全员显示「智能体」、吞 `POST /chat` 403/429、`@提及` 未接、账本「断点继续执行」无反应；(2) `/projects`「创建项目」与 `/chat`「开始对话」漏传 `useDefaultWorkspace: true`；(3) `ProviderImportDialog` 点无 key 预置项 404、按提示重导撞 `P2002` 报 500、忽略 `agentType: 'opencode'`；(4) `TaskDagGraph` 对 `completed` 节点错露「重做」按钮点即 400；(5) `respondPermission` 失败仍清掉审批条导致后台继续死等。
- **修复方向**：`/projects/[id]` 复用 `ChatArea`（或重定向 `/chat?session=[id]`）；两个建群入口补 `useDefaultWorkspace: true` 与错误处理；`/api/providers/import` 过滤/提示空 key、支持 `upsert` 或 409 并映射 `agentType`；`TaskDagGraph` `canRedo` 对齐 `TaskCard`；`respondPermission` 仅在 `res.ok` 时移除权限条。

### P1-10. Windows 启动脚本与团队配置导入边界缝隙
- **双端定位**：`scripts/windows/{start-agenthub.ps1:22-27,99-101,116-125,148-150,182,188-214, stop-agenthub.ps1:34-50}`；`src/app/api/team/config/route.ts:35-79, 175-183`、`src/lib/contracts/team-config.ts:51, 132`、`src/components/team/team-config-card.tsx:36, 96-109`。
- **失效场景**：(1) `start-agenthub.ps1` 复用运行中实例时不比对 `-Lan` / `AGENTHUB_ACCESS_TOKEN`，新设门禁静默不生效；`stop-agenthub.ps1` 不校验 `$meta.port -eq $Port` 多端口启动会误杀另一端口；新克隆缺 `.env` 跑 `db push` 报错且漏跑 `seed`；传具体 `-HostAddr` IP 时硬编码探测 `127.0.0.1` 必超时并漏进程；(2) 团队配置导入无条件把队友的 `platform` 覆盖到本机密钥上造出混血配置、空库导入丢 `isPreset`、纯 ASCII 正则丢弃中文技能文件、`import_from_project` 默认用旧快照反覆写本地 `MEMORY.md`。
- **修复方向**：复用检测核对 `host` 与 `enabled`、按端口隔离 PID 文件、缺 `.env` 兜底 `DATABASE_URL` 并补 `seed`、适配 `$ProbeUrl` 并给 `$nextBin` 加引号；团队导入默认保留本机 `platform`/`model`、`tools` 变更同步失效 CLI 会话、允许合法 Unicode 技能名、`import_from_project` 默认不回写同仓库文档。

---

## 三、P2 — 次级一致性与边界收尾（5 项）

1. **`reject` / `rollback` / `redo` 解锁下游漏清 `cliSessionId`**：`src/lib/u14/actions.ts:331-355, 512-535`、`src/app/api/sessions/[id]/tasks/[taskId]/redo/route.ts:388-415` 未走 `invalidateCliSession`，下游续跑携带已回滚上游的旧会话记忆。
2. **`acceptAllTasks` 分支模式部分冲突停在脏分支无法重试**：`src/lib/u14/accept-all.ts:498-561` 首任务后冲突既不提交也不清理，重试触发 `DIRTY_WORKTREE`/`BRANCH_EXISTS`。
3. **Webhook 边界补齐**：legacy `pipeline.ts` 漏发通知；`POST /api/team/webhook` 测临时 URL 时回落复用已存 `effective.secret`；`webhook-dispatch.ts:160-176` 缺 `redirect: 'error'` 且未判飞书 `code===0`/钉钉 `errcode===0`；`WebhookSettingsCard` 无法清空密钥/URL 且保存后未回填服务端归一化状态。
4. **`ChatFab` 残留已退役 `OpencodeReadOnlyHint`**：`src/components/chat-fab.tsx:309` 仍展示 pre-ACP 的只读误导提示（移除时同步更新 `tests/opencode-readonly-hint.test.ts`）。
5. **次级状态同步与事务补齐**：`handleCreateAgent` 建人后发事件同步刷新 `AgentPanel` 与 `@提及`；改目录刷新项目记忆徽章；`runsBadge` 随任务状态变化刷新；`PUT /api/agents/[id]` 与 `PUT /api/providers/db/[id]` 捕获 `P2002 → 409`；`Agent` 编辑提供显式清空 `baseUrl`/`apiKey` 开关与修复 `/agents/[id]` 死按钮；`TaskDagGraph`/`BatchBroadcastCard` 仅对 `pending || accepted` 开放 Diff；`verification-rollback.ts` 多任务 DB 重置进单事务；U14 审查期对直连 `@Agent`/`delegate` 直写 `projectDir` 加提醒或防护。

---

## 四、分批修复收口记录（23/23 全部清零）

| 批次 | 提交 SHA | 覆盖范围 | 核实结果 |
|---|---|---|---|
| **Batch 1（先止血）** | `926f2ad` | 全部 **8 项 P0**（P0-1~P0-8） | 新增 `tests/cross-layer-seam-batch1.test.ts`（12/12）；Playwright 实测 ChatFab 201 建私聊、空闲 `/steer` 409、侧栏编辑回填 `System Prompt` 并锁预设名 |
| **Batch 2（内核与实时同步）** | `c589ff8` | **6 项核心 P1**（P1-1、P1-2、P1-4、P1-5、P1-6、P1-7） | 新增 `src/lib/execution/u14/pipeline-helpers.ts` 与 `tests/cross-layer-seam-batch2.test.ts`（8/8）；清零 1s 轮询泄漏、SSE 重放重复气泡与单 Agent `loading` 卡死 |
| **Batch 3（入口、配置与运维）** | `bf84d5b` | **剩余 4 项 P1**（P1-3、P1-8、P1-9、P1-10）+ **P2-1~P2-4 + P2-5 主体** | 新增 `tests/cross-layer-seam-batch3.test.ts`（9/9）；Playwright 验证 `/projects/[id]` 重定向、只读模式 `/icon.svg` 200 与零 403 |
| **P2-5 扫尾闭环** | `d62ff37` | **P2-5 剩余 3 项**（Agent 显式 `clearBaseUrl`/`clearApiKey`、`invalidateCliSessionsBatch` 单事务原子回退、U14 待审阅直连 `@Agent`/`delegate` 提醒） | `tests/cross-layer-seam-batch3.test.ts` 扩至 12/12（含真实 SQLite 事务回滚实测）；全量 Vitest **213 文件（211 passed / 2 skipped），1,878 passed / 4 skipped**，`npm run build` 29/29 路由 ✓ |
| **Windows 启动器真机加固** | `0f87b02` | 修复 `Start-Process -RedirectStandardOutput` 导致后台 `node.exe` 继承调用方 stdout/stderr 管道句柄挂起，改经 ShellExecute + `scripts/windows/spawn-detached.mjs` 独立无句柄继承拉起 | 3105 端口真机 4 阶段全过（冷启动 200 → 幂等复用同 PID → `authMismatch=True` 自动重启生效 → 停服后端口监听 0 且 PID 文件清零）；BOM 与 PS 5.1 AST 0 error |
