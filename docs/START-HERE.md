# 从这里开始

> 面向：第一次接手 AgentHub 的人类或 AI。目标：**2 小时内画出完整调用链，并知道改 UI / 审计 / adapter 分别去哪。**
>
> 当前基线（2026-12-29）：**217 个测试文件（215 passed / 2 skipped）/ 1,930 passed / 4 skipped**，`npm run build` ✓（31/31 路由）；PR #2 已合入 `master`（`97a3f0c`）且主线 CI 全绿。U1–U13 已完成，U14 默认开启（`AGENTHUB_U14_ISOLATION=off` 可回退）；ACP 三助手唯一接法；Phase 2.9/2.10、30 项底盘审查清零（`76a38fe`/`63bb917`/`b4d15e1`）、交付质量三件套（`44326c4`）、运行记录/记忆抽屉（`49f3c0c`/`dce8149`）、一键拓扑 `Accept All` / `Mid-flight Steer`（`33881c3`）、B4-Go 全 OpenCode Go 0 修补全栈全绿实证（[B4-Go 报告](reports/2026-12-26-phase210-ab-eval-b4-go/README.md)）、小团队三件套（`7c6fffa`）、**任务 DAG + Quiet Studio P0/P1 全站升级（`b1bd0ed`/`422c5e6`）**、**Windows 一键启停及桌面图标（`4a955e1`/`0f87b02`）**、**日常桌面调优与 6 项主流程漏洞修复（`1f8b26a`/`2d0222f`）**、**23 项跨层接缝审计清零（`926f2ad..0f87b02`，[审计报告](reports/2026-12-27-cross-layer-seam-audit/README.md)）**、**首轮存量老库硬改造压测与 5/5 缺口闭环（`8fba4e0`/`26f67f7`，[老库评测报告](reports/2026-12-28-brownfield-interview-eval/README.md)）**、**Phase 2.11 #1/#2/#3（`ebec634`/`86417c2`/`ababf67`，#4 已搁置）**、**运行统计重构与上半身交互瘦身（`bee18cc`/`ebbf585`）**、**编排路由/协议现代化（`d6de952`）** 及 **HomeRail 6 包 TS Monorepo 实战验收与 4/4 缺口闭环（`383db45`，[HomeRail 评测报告](reports/2026-12-29-monorepo-homerail-eval/README.md)）** 均已落地；仍不宣称三平台工具限制等价或超大型存量库全自动交付。
>
> 下一阶段唯一执行清单：[TODO-NEXT.md](TODO-NEXT.md)。已退役代码：[design/legacy-inventory.md](design/legacy-inventory.md)。功能真实状态：[FEATURE-TRUTH.md](FEATURE-TRUTH.md)。

---

## 1. 5 分钟产品模型

AgentHub 是一个**本地优先的 IM 风格多 Agent 工作区**：用户在聊天里描述任务，Orchestrator 决定“自己回答 / 委派 / 讨论 / 对齐 / 执行 / 验证 / 结束”，架构师把需求拆成带依赖与 `TaskContract` 的任务，执行层按 DAG 分批通过 ACP v1 调用 Claude Code / OpenCode / Codex。

任务型会话默认走 `src/lib/u14/` 的隔离 worktree + `Proof of Done` + 任务级 Accept/Reject/Rollback（固定输入真实 CLI 3/3 PASS）；显式设置 `AGENTHUB_U14_ISOLATION=off` 时回退到所有 Agent 直接写共享 `Session.projectDir` + 影子 git 审计的旧路径。

### 一条消息的完整路径

```text
浏览器 /chat
  └─ ChatArea → useChat → POST /api/sessions/[id]/chat（SSE）
      ├─ acquireSessionLock（同会话串行；等待超时 429）
      ├─ /permission auto|default → 直接改 Session.permissionMode，返回短流，不进入 Agent
      ├─ 写 user Message；createEventLogger（过程事件落库 + seq）
      └─ 分支
          ├─ regenerate      → executeSingleAgent
          ├─ @所有人        → runMultiAgentDiscussion
          ├─ @某人 / 私聊    → handleDirectAgentChat → executeSingleAgent（无冗余二次质检）
          └─ 群聊默认        → handleOrchestratorDecision（不再劫持聊天动态创建 Agent）
                ├─ 前置显式意图直通（confirm_requirements / confirm_execution / resume_execution → 0 延迟直进状态机）
                ├─ 否则 getOrchestratorDecision（LLM 返回 JSON action）
                ├─ 规范化纠正 + 确定性闸门 + done 守卫
                ├─ appendDecisionTrace（先落库，再派发 handler）
                └─ switch(action)
                     ├─ self / delegate / discuss / verify
                     ├─ align_confirm   → handlePMConfirm
                     ├─ align_decompose → handleArchitectPlan（Task + verify 同事务）
                     ├─ align_qa        → handleAgentQA
                     ├─ execute         → transitionToExecution
                     │     ├─ 0 任务      → handleArchitectPlan（停在待用户批准，不自动执行）
                     │     ├─ 已有任务    → ensureExecutableState
                     │     └─ handleExecution
                     └─ done            → transitionPhase('done')
```

> `regenerate` 会覆盖原 `Message.rawContent`（`chat/route.ts:232`）；这是唯一允许改写 rawContent 的用户路径。系统提示/历史文案变更仍只做展示层改写，不改 rawContent。

### 执行层

```text
handleExecution（默认 U14：src/lib/execution/u14-pipeline.ts；off 回退 pipeline.ts）
  ├─ 读取全部 Task；按 dependencies 找 readyTasks（依赖全部 completed）
  ├─ 准备隔离工作区：U14 按 accepted + 依赖闭包建 task worktree（off 路径做 shadow-git 快照）
  ├─ pending → in_progress 条件写（互斥闸门）
  ├─ executeTaskBatch
  │    ├─ createAdapter → AcpAdapter.connect（spawn + 登记 ProcessRegistry external entry + initialize）
  │    ├─ AcpAdapter.send（session/new|resume + session/prompt；副作用前最多重试 2 次）
  │    └─ Agent 在 task worktree（或 off 路径的 projectDir）读写
  ├─ U14 验收门禁（in_progress → reviewing → completed）
  │    ├─ 隔离未声明普通文件（quarantine），拦截敏感路径越界
  │    ├─ verifyTaskProof（交付文件存在、三态 diff、blocked_reason、schemaMode、验收命令退出码 → proof.json）
  │    ├─ runCompletionQualityGates（proofVerified 时跳过冗余 LLM review；尊重 schemaMode）
  │    └─ 验证任务失败按 VERIFY_TARGETS 定向重置失配上游子集（无标记时回退全量上游）
  └─ 全员 completed（不含 blocked）且系统验证 PASS → phase done；否则诚实收尾并提示 redo/续跑
```

### 事件与持久化

- 流式 `text` / `error` 帧本身不落库；最终 `result`、系统失败/告警/纠偏消息会写入 `Message.rawContent`，`done` 帧只表示结束。刷新后从 messages 重新加载。
- `thinking` / `tool_use` / `tool_result` / `permission_request` / `permission_cancel` → `AgentProcessEvent`，单 Node 进程内每 session `seq` 单调（跨实例不保证），刷新后按 seq 补发；每 session 最多 500 条，thinking 单条截断 4KB。
- `task_status` / `phase_transition` / `awaiting_user_input` / `session` / `status` 是控制帧；`task_status` 不进聊天文本，任务面板靠轮询 `/api/sessions/[id]` 和 `/tasks` 同步。

---

## 2. 必读 12 个文件（按顺序）

| # | 文件 | 为什么读 | 关键出口 |
|---|---|---|---|
| 1 | [`prisma/schema.prisma`](../prisma/schema.prisma) | 先认清 Session / Agent / SessionMember / Task / Message / AgentProcessEvent | `phase`、`phaseStep`、`projectDir`、`Task.status`、`trace`、`result` |
| 2 | [`src/app/api/sessions/[id]/chat/route.ts`](../src/app/api/sessions/[id]/chat/route.ts) | HTTP/SSE 入口；锁、消息落库、分支路由都在这里 | `handleOrchestratorDecision` / `handleDirectAgentChat` / `handleMentionAllDiscussion` |
| 3 | [`src/lib/services/chat-router.ts`](../src/lib/services/chat-router.ts) | LLM 决策 → 纠正/守卫 → trace → action handler | `handleOrchestratorDecision` |
| 4 | [`src/lib/orchestrator/state-machine.ts`](../src/lib/orchestrator/state-machine.ts) | `phase` 与 `State` 的映射、合法转移、CAS 写入 | `stateFromSession` / `applyTransition` / `transitionPhase` |
| 5 | [`src/lib/orchestrator/index.ts`](../src/lib/orchestrator/index.ts) | Orchestrator 门面，下分 `llm-gateway` / `planner` / `agent-executor` | `getOrchestratorDecision` / `executeTaskBatch` / `executeSingleAgent` |
| 6 | [`src/lib/services/alignment.ts`](../src/lib/services/alignment.ts) | 对齐门面，下分 `alignment/{plan-protocol,pm-confirm,architect-plan,agent-qa,execution-entry}` | `handlePMConfirm` / `handleArchitectPlan` / `handleAgentQA` / `transitionToExecution` |
| 7 | [`src/lib/services/execution.ts`](../src/lib/services/execution.ts) | DAG 批次、审计、schema、监控、纠偏、收尾 | `handleExecution` / `auditBatchChanges` |
| 8 | [`src/lib/services/review.ts`](../src/lib/services/review.ts) | 单 Agent 质量审查、自动重试、讨论 | `reviewResult` / `delegateToAgent` / `runMultiAgentDiscussion` |
| 9 | [`src/lib/adapter/index.ts`](../src/lib/adapter/index.ts) | 平台到适配器的唯一分叉 | `createAdapter` |
| 10 | [`src/lib/adapter/process-registry.ts`](../src/lib/adapter/process-registry.ts) | ACP 外部进程生命周期登记、权限 requestId 跨会话校验、真实进程树退出确认 | `registerExternal` / `cancelByOwnerSession` / `cancelByTaskWorkDir` / `gracefulKillEntry` / `respondPermissionByRequestId` |
| 11 | [`src/lib/services/shadow-git.ts`](../src/lib/services/shadow-git.ts) | 批次文件证据；在 `projectDir` 下创建 `.agenthub/shadow-git/` 元数据，但不在项目根 `git init`，并用 `.agenthub/.gitignore` 自排除 | `getGitSnapshotDetailed` / `getChangedFilesDetailed` |
| 12 | [`src/lib/services/event-log.ts`](../src/lib/services/event-log.ts) | 过程事件落库、seq、500 条封顶、重放 | `createEventLogger` / `flush` |

### UI / 交互再看 4 个

| 文件 | 作用 |
|---|---|
| [`src/components/chat-area.tsx`](../src/components/chat-area.tsx) | 聊天容器（子视图拆在 `src/components/chat/{chat-composer,message-content,live-activity-stream,composer-panels,plan-confirm-card,context-action-bar,batch-broadcast-card,steer-queue-bar}.tsx`） |
| [`src/lib/hooks/use-chat.ts`](../src/lib/hooks/use-chat.ts) | SSE 分发、seq 门、会话切换复位 |
| [`src/components/agent-panel.tsx`](../src/components/agent-panel.tsx) | 可拖宽/收起的 Agent 与任务看板（辅助块在 `agent-panel-parts.tsx`），含纯 SVG 任务 DAG 流程图与运行中节点实时工具流透视（[`task-dag-graph.tsx`](../src/components/task-dag-graph.tsx)、[`dag-node-live-inspector.tsx`](../src/components/dag-node-live-inspector.tsx)、[`task-dag-layout.ts`](../src/lib/task-dag-layout.ts)） |
| [`src/components/task-card.tsx`](../src/components/task-card.tsx) | 任务状态/批次/trace/redo 入口 |

### U14 与 Phase 2.9（默认开启；`AGENTHUB_U14_ISOLATION=off` 时回退）

| 文件 | 作用 |
|---|---|
| [`src/lib/contracts/`](../src/lib/contracts/) | L0 纯契约与规则基石（`task-contract` / `state-machine-spec` / `verification-spec` / `agent-capabilities` / `plan-schema` / `task-trace` / `json-extract` / `workspace-config`，零上层/DB 依赖） |
| [`src/lib/services/plan-compiler.ts`](../src/lib/services/plan-compiler.ts) | 架构师计划纯编译器（命令解析与白名单在 `plan-commands.ts`、Prompt 模板与输出提取在 `architect-plan-prompts.ts`；硬校验失败报 `PLAN_INVALID`） |
| [`src/lib/services/task-proof.ts`](../src/lib/services/task-proof.ts) | `Proof of Done` 校验器（文件存在/三态 diff/`blocked_reason`/schema/项目自带 Lint 硬门禁/静态密钥与膨胀审阅/真实命令退出码/`proof.json`） |
| [`src/lib/services/independent-reviewer.ts`](../src/lib/services/independent-reviewer.ts) | 合入前独立只读 AI 审阅官（全新无偏置会话、`Read`/`Grep`/`Glob` + `default`，接 `POST /api/sessions/[id]/tasks/[taskId]/review`） |
| [`src/lib/u14/lifecycle.ts`](../src/lib/u14/lifecycle.ts) | 统一工作树销毁与进程树回收入口（`destroyTaskWorkspace` / `cleanup_pending` 腾退与重试） |
| [`src/lib/u14/workspace.ts`](../src/lib/u14/workspace.ts) | 会话私有 git / 共享对象大仓快速模式（`fast-workspace.ts`）、task worktree、`worktree-setup.ts`、`node-modules.ts`、diff、quarantine、meta/operation |
| [`src/lib/u14/actions.ts`](../src/lib/u14/actions.ts) | 任务级 Accept / Reject / Rollback |
| [`src/lib/u14/reconcile.ts`](../src/lib/u14/reconcile.ts) | 启动恢复、孤儿工作区、缩短目录识别 |
| [`src/lib/execution/u14-pipeline.ts`](../src/lib/execution/u14-pipeline.ts) | U14 主循环编排（子职责在 `execution/u14/{graph-helpers,task-review-stage,verification-rollback}.ts`） |
| [`src/components/task-diff-dialog.tsx`](../src/components/task-diff-dialog.tsx) | 宽屏按文件切分 + 合并/左右分栏高亮 Diff / Accept / Reject / Rollback UI（解析见 [`diff-parser.ts`](../src/lib/diff-parser.ts)，批量拓扑合入见 `accept-all-dialog.tsx`） |
| [`src/components/session-runs-drawer.tsx`](../src/components/session-runs-drawer.tsx) | 运行账本、队列断点续跑、耗时/Token/成本遥测抽屉（`/api/sessions/[id]/runs`） |
| [`src/components/project-memory-drawer.tsx`](../src/components/project-memory-drawer.tsx) | 项目记忆（`.agenthub/MEMORY.md`）编辑、仓库技能与跨会话排坑经验抽屉（`/api/sessions/[id]/memory`） |
| [`src/proxy.ts`](../src/proxy.ts) · `src/app/(dashboard)/team/page.tsx` | 可选局域网访问门禁（管理员/只读口令）、仓库级零密钥团队配置共享与飞书/钉钉/Slack Webhook 通知 |

> 不要先读：`PROGRESS.md` 全文、20+ handoff、`experiments/p5`、`docs/archive`。它们是历史或实验记录，不是当前主链路。

---

## 3. 改哪里

| 想改 | 先去 | 配套测试 / 注意 |
|---|---|---|
| 聊天消息、Markdown、代码块、流式展示 | `src/components/chat-area.tsx`、`markdown-message.tsx`、`src/lib/message-parser.ts` | `markdown-message.test.ts`、`message-parser.test.ts`、`ui-regression-guards.test.ts` |
| SSE 事件、断线重放、游标 | `src/lib/hooks/use-chat.ts`、`src/lib/events-replay.ts`、`src/app/api/sessions/[id]/events/route.ts` | `events-replay.test.ts`、`event-log-*.test.ts` |
| 会话列表 / Header / 权限横幅 | `session-sidebar.tsx`、`session-header.tsx`、`src/lib/session-list.ts` | `session-list.test.ts`、`session-header.test.ts` |
| Orchestrator 决策、提示词 | `src/lib/orchestrator/index.ts`、`prompts.ts`、`chat-router.ts` | `chat-router.test.ts`、`orchestrator-*.test.ts` |
| 对齐流程 / 计划编译与批准 | `src/lib/services/alignment.ts`、`plan-compiler.ts`、`contracts/task-contract.ts`、`state-machine.ts` | `alignment.test.ts`、`task-contract.test.ts`、`state-machine.test.ts`、`transition-*.test.ts` |
| 任务执行 / 交付证明 / 工作树清理 | `src/lib/execution/u14-pipeline.ts`、`services/task-proof.ts`、`u14/lifecycle.ts`、`services/execution.ts`、`orchestrator/timeout.ts` | `task-proof.test.ts`、`u14-cleanup.test.ts`、`execution-*.test.ts`、`u14-*.test.ts` |
| 文件审计 / 敏感路径 | `src/lib/services/shadow-git.ts`、`sensitive-paths.ts` | `shadow-git*.test.ts`、`execution-audit.test.ts`、`sensitive-paths.test.ts` |
| outputSchema / 结构化监控 / preflight | `schema-validator.ts`、`structured-monitor.ts`、`preflight-verify.ts` | `schema-validator.test.ts`、`structured-monitor*.test.ts`、`preflight-*.test.ts` |
| CLI 适配器 / 进程生命周期 / 权限 | `src/lib/adapter/*` | `adapter.test.ts`、`acp-*.test.ts`、`permission-mode.test.ts`、`opencode-permissions.test.ts`、`process-registry-*.test.ts` |
| 外部 MCP 与内置 MCP 工具 | `src/lib/contracts/external-mcp.ts`、`src/lib/mcp-config.ts`、`src/mcp-server/` | `mcp-*.test.ts`、`phase211-external-mcp-and-monorepo.test.ts` |
| Monorepo Setup / Lint 门禁 / 独立审阅 / 大仓快速模式 | `contracts/{workspace-setup,project-lint-gate,diff-review-audit}.ts`、`u14/{worktree-setup,node-modules,fast-workspace}.ts`、`services/independent-reviewer.ts`、`task-diff-review-panel.tsx` | `phase211-*.test.ts` |
| 运行统计 / 状态机诊断 | `src/lib/contracts/run-analytics.ts`、`src/app/api/analytics/runs/route.ts`、`src/lib/orchestrator/{decision-trace,process-mining}.ts`、`src/app/(dashboard)/analytics/{page,diagnostics/page,sessions/[id]/page}.tsx` | `run-analytics.test.ts`、`decision-trace.test.ts`、`process-mining.test.ts`、`api-analytics-process.test.ts` |
| 数据库 / 新字段 | `prisma/schema.prisma`、`src/lib/db.ts` | 先读 `AGENTS.md` 的 Prisma 规则；系统提示/历史文案不改 `Message.rawContent`（regenerate 是唯一覆盖路径） |

> 架构守卫：`phase` 字面量只允许在 `state-machine.ts` 写库（`tests/architecture-phase-guard.test.ts`）；全仓零循环依赖、L0 `contracts/` 零上层/DB 依赖、`adapter/u14/orchestrator` 单向分层且单文件 ≤ 800 行（`tests/architecture-cohesion-coupling.test.ts`）。
>
> 任务状态写入必须带 `status` 前置条件（`updateMany where {id, status}`）；新增写点要补 where 形状测试。详见 [CLAUDE.md](../CLAUDE.md) 与 [design/phase2-3.2-write-points.md](design/phase2-3.2-write-points.md)。

---

## 4. 当前能力边界

| 能力 | 状态 | 证据 / 说明 |
|---|---|---|
| 多 Agent 编排、对齐、DAG 执行、批次审计 | ✅ 可用 | 3 次 golden path + 测试；见 [FEATURE-TRUTH.md](FEATURE-TRUTH.md) |
| 三助手 ACP（Claude Code / OpenCode / Codex） | ✅ 可用 | 统一 ACP v1；普通/U14 混合、逐次确认、失败重做、中文路径、角色改名均验收；旧 CLI adapter 已删除 |
| 停止 / 删除时杀真实 CLI 进程 | ✅ 已验证 | 真实 stop 测试：`total=1, exited=1, unconfirmed=[]`；私聊停止文案已收口（`f4cb3a5`） |
| Diff Accept / Reject | ✅ 任务级默认启用 | 任务级 diff/accept/reject/rollback 已实现（固定输入真实 CLI 3/3 PASS）；旧 `workspaces/<sessionId>` 与内联 artifact diff 已于 2026-12-07 退役 |
| 隔离工作区 / 任务级回滚 | ✅ 已验收并默认开启 | 代码见 `src/lib/u14/` + `src/lib/execution/u14-pipeline.ts`；固定输入真实 CLI 3/3 PASS；`AGENTHUB_U14_ISOLATION=off` 可回退 |
| 任务完成语义（Phase 2.9） | ✅ 单任务已证明 | `pending → in_progress → reviewing → completed`；经 `task-proof.ts` 校验文件落盘、三态 diff、schema、`blocked_reason` 与真实命令退出码并落盘 `proof.json`；跨栈验证失败支持 `VERIFY_TARGETS` 定向回退，仍不宣称全自动一次交付大型复杂项目 |
| outputSchema | ✅ 默认软校验 / 显式 hard 可选 | Plan Compiler 编译的任务默认 `TaskContract.acceptance.schemaMode='soft'`（显式 `schema_mode:"hard"` 仍按硬门执行）；交付真实性由 `verifyTaskProof` 的文件存在/diff/真实命令退出码硬兜底，`blocked_reason` 始终独立强解析；legacy 路径保持软警告 + 结构化监控纠偏 |
| preflight 命令 | ⚠️ 默认关闭 | `EXPERIMENT_PREFLIGHT_VERIFY=on` 才执行；只记 trace，不纠偏 |
| 认证 / 多用户 | 🟡 最小局域网门禁 | 未设环境变量时本机免登；设置 `AGENTHUB_ACCESS_TOKEN` / `AGENTHUB_READONLY_TOKEN` 后由 `src/proxy.ts` 启用 Cookie/Bearer 双级校验（只读 403 拦截写操作）；非多租户 SaaS，勿直接裸暴露公网 |

完整逐条核对见 [FEATURE-TRUTH.md](FEATURE-TRUTH.md)。

---

## 5. 文档地图：当前 vs 历史

### 当前（先读）

- [START-HERE.md](START-HERE.md) — 本文件
- [GLOSSARY.md](GLOSSARY.md) — 状态、事件、流程词汇
- [TODO-NEXT.md](TODO-NEXT.md) — 下一阶段执行清单与 U14 gate
- [FEATURE-TRUTH.md](FEATURE-TRUTH.md) — README 功能声明的证据与缺口
- [design/legacy-inventory.md](design/legacy-inventory.md) — 已退役 / 未接线 / 仅测试使用的代码
- [design/task-execution-contract.md](design/task-execution-contract.md) — Phase 2.9 已实现（v1）：TaskContract / Proof of Done / Resource Ownership
- [design/u14-isolated-workspace.md](design/u14-isolated-workspace.md) — U14 已实现并默认开启（`AGENTHUB_U14_ISOLATION=off` 可回退）：隔离、任务级 Diff/Accept/Reject/Rollback、恢复
- [design/workspace-and-permissions.md](design/workspace-and-permissions.md) — 当前直接写 `projectDir` 的权限模型
- [discussions/agenthub-contract-v1.md](discussions/agenthub-contract-v1.md) — Contract v1 原始契约

### 历史 / 按需（不要当现状）

- [PROGRESS.md](../PROGRESS.md) — 项目进度日志；只查“什么时候做过什么”
- [TODO-ux.md](TODO-ux.md) — U1–U13 已完成；U14/U15 是遗留
- [design/roadmap-to-excellence.md](design/roadmap-to-excellence.md) — 历史工程路线图，v59 快照
- [design/handoff-*.md](design/) — 历史交接记录，修复已完成
- [reports/](reports/)、[qa-reports/](qa-reports/)、[archive/](archive/) — 历史审查/QA/归档
- `experiments/p5/` — 独立实验装置，不在 `npm test` 内

---

## 6. 本地跑起来

```bash
npm install
npx prisma db push
npx tsx prisma/seed.ts
npm run dev          # http://localhost:3000（绑定 127.0.0.1）
npm test             # Vitest 全量；根配置只收 tests/**/*.test.ts
npm run build
node scripts/check-doc-links.mjs   # 文档相对链接检查
# Windows 日常一键静默启动（Edge 独立应用窗口）与生成桌面图标：
# powershell -ExecutionPolicy Bypass -File scripts/windows/start-agenthub.ps1
# powershell -ExecutionPolicy Bypass -File scripts/windows/create-desktop-shortcut.ps1
```

- 默认本机免登（绑定 `127.0.0.1`）；局域网共用请设置 `AGENTHUB_ACCESS_TOKEN`（及可选 `AGENTHUB_READONLY_TOKEN`）再监听 `0.0.0.0`。
- 测试在 Windows 上有平台假设（进程信号、路径、opencode 虚拟路径）；CI 跑 `windows-latest`。
- `experiments/p5` 用自己的 vitest config 和独立 DB，不要用根 `npm test` 跑。

---

## 7. 下一步

1. 读 [TODO-NEXT.md](TODO-NEXT.md) 的 **Phase 2.7 U14**、**Phase 2.8 ACP 三助手**、**Phase 2.9 任务执行可信化**。
2. U14 核心与收尾批次代码已实现，**默认开启**；固定输入真实 CLI Run11/24/25 3/3 PASS。`AGENTHUB_U14_ISOLATION=off` 保留为逃生门。
3. ACP 三助手是唯一接法，旧 CLI adapter 与 `AGENTHUB_AGENT_TRANSPORT` 开关已删除。验收项已通过；Codex 任意工具白名单按方案 C 接受差异（`Agent.tools` 仅策略提示，不是安全边界）。证据见 [ACP 验收](reports/2026-11-22-acp-three-agent-acceptance/README.md)。
4. Phase 2.9（TaskContract / Proof of Done / Resource Ownership）已落地 v1 并完成三模型复跑校验与定向跨栈回退复验（`VERIFY_TARGETS` 实测定向重置 3/5 上游、保留 2 个健康后端零重跑，4 核心任务 Accept 写回后实跑全栈测试与构建全绿）。设计见 [任务执行契约](design/task-execution-contract.md)，报告见 [Phase 2.9 评测报告](reports/2026-12-06-phase29-three-model-eval/README.md) 与 [定向跨栈回退复验报告](reports/2026-12-07-targeted-rollback-eval/README.md)。
5. 下一步（2026-12-29）：23 项跨层接缝清零（`926f2ad..0f87b02`）、首轮 102 文件老库压测及 5/5 缺口闭环（`8fba4e0`/`26f67f7`）、Phase 2.11 #1/#2/#3（`ebec634`/`86417c2`/`ababf67`）及运行统计重构、全站去 AI 味与上半身交互瘦身（`bee18cc`/`ebbf585`）均已落地；后续优先核实推送远端 CI、用多包 TS Monorepo 脱敏副本（如 `homerail`）实测 Phase 2.11 实战表现、按需决定 Phase 2.11 #4 容器沙箱（Dagger `container-use`/`.devcontainer`）、推进 Mac/Linux 跨平台解绑与 Docker 分发、Codex 额度恢复后的三平台混编验收及 `v0.1.0` Release；仍不宣称“三家工具限制完全等价”或“可零人工介入自主完成超大型存量库”，不做 P2–P6 独立重构。
