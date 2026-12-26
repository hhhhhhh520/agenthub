# AgentHub — AI 协作规则手册

IM 风格的多 Agent 协作平台（Next.js 16 App Router · TypeScript · TailwindCSS 4 · shadcn/ui · Prisma 7 + SQLite · ACP SDK）。全局编码准则见 `~/.claude/CLAUDE.md`。

## 深入文档指针

| 主题 | 权威文档 |
|---|---|
| 调用链 / 必读 12 文件 / 改哪里 | [`docs/START-HERE.md`](docs/START-HERE.md) |
| 术语表 / 阶段 TODO / 功能真相 | [`GLOSSARY`](docs/GLOSSARY.md) · [`TODO-NEXT`](docs/TODO-NEXT.md) · [`FEATURE-TRUTH`](docs/FEATURE-TRUTH.md) |
| 已退役清单 / 威胁模型 / 测试地图 | [`legacy-inventory`](docs/design/legacy-inventory.md) · [`threat-model`](docs/security/threat-model.md) · [`tests/README`](tests/README.md) |
| ACP / U14 / Phase 2.9 契约 | [`acp-agent-transport`](docs/design/acp-agent-transport.md) · [`u14-isolated-workspace`](docs/design/u14-isolated-workspace.md) · [`task-execution-contract`](docs/design/task-execution-contract.md) |
| Contract v1 / 写入点 §3.2 / 已知踩坑 | [`agenthub-contract-v1`](docs/discussions/agenthub-contract-v1.md) · [`phase2-3.2-write-points`](docs/design/phase2-3.2-write-points.md) · [`issues/`](issues/) |

## 目录速览

```text
src/
├── app/(dashboard)/       # 首页 /、/agents、/projects、/analytics
├── app/chat/page.tsx      # 聊天主界面（SessionSidebar + ChatArea + AgentPanel）
├── app/api/               # REST & SSE API 路由
├── components/            # chat-area + chat/* 子视图 / agent-panel / task-card / task-diff-dialog / system-event-* / ui/
├── lib/
│   ├── adapter/           # ACP 唯一接法（acp-adapter / acp-support / acp-agents / process-registry / process-tree / opencode-* / claude-code-env）
│   ├── contracts/         # L0 纯契约与规则（task-contract / spec-requirements / task-result-channel / browser-smoke-spec / run-ledger / execution-queue / project-memory / file-scopes / session-artifacts / child-env / state-machine-spec / verification-spec / agent-capabilities / task-trace / plan-schema / json-extract / workspace-config）
│   ├── execution/         # u14-pipeline + u14/* / pipeline（legacy 逃生门）/ code-skeleton / proof-fingerprint / transient-failure / audit / quality-gates / trace / verification*
│   ├── orchestrator/      # index + llm-gateway / planner / agent-executor / dependency-budget / state-machine / prompts / decision-llm / decision-trace / timeout / scheduler
│   ├── services/          # chat-router / explicit-intent / alignment + alignment/* / plan-compiler + plan-satisfiability + architect-plan-prompts / project-spec / task-proof / review / reconcile / cli-session / shadow-git / event-log / session-event-bus / session-runner
│   ├── u14/               # lifecycle / workspace / node-modules / git / actions / review / reconcile / config
│   └── hooks/             # use-chat / use-sessions / use-chat-fab / use-mounted
└── mcp-server/            # stdio MCP 工具服务（read_artifact / list_files / list_tasks / post_message / read_messages / submit_task_result）
```

## CI 与平台门禁

- **ESLint 0-error**：触碰的 `.ts/.tsx` 禁 eslint error（`tests/` 放宽 `no-explicit-any`，`src/` 为 error）。
- **静态架构守卫**（随 `vitest` 进 CI）：
  - `phase:` 写库仅限 `src/lib/orchestrator/state-machine.ts`，禁外部引用 `STATE_PHASE`（`architecture-phase-guard.test.ts`）。
  - `cliSessionId: null` 清两表仅限 `src/lib/services/cli-session.ts`（`invalidateCliSession` / `invalidateAgentCliSessions`）。
  - 禁在 `src/lib/u14/lifecycle.ts` 外直调 `removeTaskWorktree*`（`u14-cleanup.test.ts`）。
  - `src/` 零循环依赖、L0 `contracts/*` 零上层/DB 依赖、`adapter/u14/orchestrator` 单向分层且单文件 ≤800 行（`architecture-cohesion-coupling.test.ts`）。
- **Windows 平台**：CI test 跑 `windows-latest`（`.github/workflows/ci.yml`：`npm ci → prisma generate → db push → vitest run → next build`）。

## 数据层与框架红线

- **Prisma v7**：必传 `@prisma/adapter-libsql`；导入 `@/generated/prisma/client`；`db.ts` 与 `mcp-server/index.ts` 设 `PRAGMA foreign_keys=ON` 与 `PRAGMA busy_timeout=5000`；schema 变更用 `npx prisma db push`（**禁 `migrate dev`**）。
- **Next.js 16**：动态路由 `params` 是 `Promise` 必 `await`；暗色走 `next-themes`，Toast 走 `sonner`。
- **禁改 `Message.rawContent` 历史系统文案**：协议/提示变更在 `src/lib/system-events.ts` 做展示层改写（唯一覆盖用户路径为 `chat/route.ts` 的 `regenerate`）。
- **成员状态与隐私**：用 per-session `SessionMember.status`（禁写 `Agent.status`）；Session GET/PUT/list 必 `omit: { decisionTrace: true }`，仅经 `/process` 暴露。

## ACP 适配器与进程生命周期红线

- **唯一接法**：Claude / OpenCode / Codex 全走 `AcpAdapter`（`createAdapter()` 固定返回 `AcpAdapter`），禁重引旧 CLI adapter 或 `AGENTHUB_AGENT_TRANSPORT`；转接程序缺失直接报错不降级。
- **平台边界与隔离**：Claude 走 `_meta.claudeCode.options`（禁宿主 `CLAUDE.md`、`baseUrl` 必过 `assertSafeBaseUrl`）；OpenCode 走 `OPENCODE_CONFIG_CONTENT`（始终输出 `permission`，后台默认拒写；默认 `XDG_CONFIG_HOME` + 清宿主 `OPENCODE_CONFIG*` 隔离，`AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门；`set_mode('agenthub')` 遇 `mode not found` 短退避重试）；Codex 走 `CODEX_CONFIG`（方案 C：仅策略提示，不宣称等价）。
- **权限、重试与子进程环境**：三助手支持 `default` 与 `auto`（仅 `allow_once`）；严格模式（Codex `read-only` / Claude `default`）设置失败 fail-closed；单 Agent 对话/委派/重生成必透传 `tools`；所有 `spawn` 必挂 `once('error')`，`AcpAdapter` 单调 `disposed`、副作用前崩溃最多重试 2 次/空闲 1 次；全部子进程经 `buildSanitizedChildEnv()` 清洗宿主 `NODE_ENV`/`DATABASE_URL`/`PORT`/`HOSTNAME`/`NEXT_*`/`AGENTHUB_*`（Windows 覆写键大小写去重）；Windows 验收命令优先直调 Node JS 入口，回退 `cmd.exe` 必带 `windowsVerbatimArguments: true` 并拒 `%`。
- **ProcessRegistry 与进程级单例**：
  - 全部进程级 Map/Set（`ProcessRegistry`/`requestIdToKey`/`sessionEventBus`/`activeRuns`/`sessionMutexes`/`controls`/`deletingSessions`/`event-log`）无条件挂 `globalThis`；外部 ACP 条目标记 `state:'working'`，溢出清理禁杀活跃项。
  - Windows Stop 死父 exit-128 改走带 `CreationDate` 窗口的 `terminateProcessTreeConfirmed`（禁对死 PID 重打 `taskkill`）；`terminateProcessesForTask` 仅匹配 UUID/≥16 位 taskId 并排除祖先链；`respondPermissionByRequestId` 校验 `ownerSessionId` 且前置校验 `behavior`。
- **UX 身份与会话失效**：systemPrompt 必经 `buildAgentSystemPrompt()`；`runDiscussion` 必传 `systemPrompt`/`chatSessionId`/`agentId`/`workDir`（不注 MCP）；`reviewResult` 必绑 `ownerChatSessionId` 与 `TIMEOUT.MONITORING`；Agent 改名/改 prompt/换平台必调 `invalidateAgentCliSessions()`；禁回落 `process.cwd()`。
- **快通道与模型配置**：`decision-llm.ts` 固定 `enable_thinking: false`、接 `getSessionCancelSignal`、脱敏精确 `apiKey` 与任意 `Bearer`，失败上抛不静默；禁硬编码模型名 fallback；`callLLM`/`callLLMForAnalysis` 遇 `chunk.type==='error'` 抛异常不拼正文。
- **MCP 与路径**：MCP Server 经 `process.execPath` + 依赖内 `tsx`（`/*turbopackIgnore: true*/`）直启，绕开 `npx`/`cmd.exe`；`read_artifact` 强制 `isPathSafe` + `isSensitivePath` + 2MB 上限，`list_files` 跳过 `node_modules`/`.git` 并限 500 项；`isSensitivePath` 任意目录层级小写匹配；`isWithin` 兼容 Windows 盘符根与大小写。

## 状态机、执行与并发不变量

- **Phase 写入**：一律经 `transitionPhase()`（快照 CAS + 3 次重试 + fail-closed），非法转移 escalate 不静默；每轮决策先写 `appendDecisionTrace` 再派发 handler，`transitionPhase` 对代码驱动转移补记（chat-router 已记路径传 `recordTrace: false` 防双记）。
- **Task 状态写入**：全部带前置条件 `updateMany where { id, status: <前置> }`，`count === 0` 必须弃权并重读（新增写点必补 where 形状断言测试）。
- **闸门与防重跑**：`idle → execute` 必过 `idleExecuteGate`（显式意图不绕过 `idle`）；0 任务回退规划后停在待审批态；U14 `allDone` 须全员 `completed`（不含 `blocked`）且代码任务必有 `verify-*` `VERIFY_RESULT: PASS`；`handleExecution` 保留 `preloadedIds`；`redo` 必过状态机并经 `startSessionRun` 走主链路 `handleExecution`。
- **Phase 2.9 与 U14**：
  - U14 默认开启（`AGENTHUB_U14_ISOLATION=off` 为逃生门）；`pending → in_progress → reviewing → completed` 经 `verifyTaskProof` 落盘 `proof.json` 才标 `completed`（结构化 JSON 提取统一走 `contracts/json-extract.ts`）。
  - 跨栈失败按 `VERIFY_TARGETS` / `blocked_reason` 定向重置失配上游（拒触已 `accepted` 上游、2B 按 trace 计预算防无限弹回）；并行前后端须有共享前置契约（`MISSING_CROSS_STACK_CONTRACT`）并注入上游代码签名骨架。
  - 执行经 `SessionRunner` + `SessionEventBus` 与 SSE 解耦（`/events?live=1` 含 30s 终态重放，`cancel()` 必清轮询），并发受 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 `3`）控制。
  - **计划与事实源**：Plan Compiler 自动派生规格 `###`/编号 `##` 强制需求（`spec-1..spec-N`）、校验验收命令可满足性（Vite `index.html` 限定前端子目录）、声明路径防 `..`、并行 `allowedScopes`↔`declaredFiles` 互斥与 `>16` 报 `TASK_TOO_LARGE`；默认 `schemaMode=soft`；CommonMark 围栏落盘 `architecture.md` 并剥离坏 JSON；依赖块骨架优先（12k 上限）；支持项目内 `.agenthub/{MEMORY.md,skills/*.md}` 与外置 `memory/<hash>/lessons.jsonl` 按预算注入；非 verify 子任务禁自起 dev server/无头截图，前端 `verify-*` 注入 `scripts/browser-smoke.mjs` 真实无头浏览器布局/控制台验收。
  - **独立通道、账本与运行队列**：MCP `submit_task_result` 落盘 `proofs/<sessionId>/<taskId>.result.json`（权威优先于自然语言噪音，2B 回退优先读其 `blocked_targets`，重试/redo/回退自动清理）；不可变尝试账本 `runs/<sessionId>/attempts.jsonl` 聚合耗时/ACP 用量与预算熔断（`AGENTHUB_SESSION_MAX_*`）；`runs/<sessionId>/queue-state.json` 记录租约/心跳并在启动 `reconcile` 标记 `interrupted`，默认执行上限 90 分钟（`AGENTHUB_EXECUTION_DEADLINE_MS`），经 `GET /api/sessions/[id]/runs` 暴露。
  - **事务、增量纠偏与续跑**：`acceptTask`/`rejectTask`/`acceptedTaskIds` 强检 `status==='completed'`，回退/重做/阻塞重置显式置 review `invalidated`；Accept 从合并 `HEAD` 写盘+失败回滚备份，Rollback 先 `cherryPickCommitOrRange` 重建 `accepted` 再写盘；审查按单任务隔离、Stop `resetBatch` 不毁已完成兄弟、心跳延至审查结束；常规 Proof 失败增量修复，同指纹两连败止损（`redo` 截断）；`commitTaskChanges` 必传 `baseSha` 守单原子 commit；工作树复用校 `taskDepFingerprints`；`redo` 传递解锁且 CAS 后落盘契约。不宣称零介入交付大型复杂项目。
  - worktree 销毁统一经 `src/lib/u14/lifecycle.ts`；启动 `reconcileInterruptedSessions()` 单会话隔离恢复；`GET /api/sessions/[id]` 5min 重置仅在 `!isSessionLocked && !isSessionRunning` 时生效。
- **Session Lock 与取消**：
  - 写消息/任务的 POST 路由必经 `acquireSessionLock(sessionId)`（60s 超时 429 fail-closed，显式队列，`lockHandedOff` + `finally` 释放）；**例外**：`POST /api/sessions/[id]/stop` 不等锁，走 `requestSessionCancel` + `cancelByOwnerSession`。
  - **HTTP 断开 ≠ 取消**（禁把 `request.signal` 当停止信号）；`DELETE` 按「取消 → 确认进程树退出 → 等锁 30s → 清 worktree/附件/shadow-git → 删 DB → 清取消标记」执行，未确认退出回 409 且禁删 DB。
  - `withTimeout` 的 `onTimeout` 与 `iterator.return()` 各 10s 上限，超时只警告不覆盖 `TimeoutError`、不跳过锁释放。

## 安全红线

- **凭证隔离**：Key 不经浏览器（`/api/providers/import` 服务端解析），GET 排除 `apiKey`（providers `maskApiKey()`），成员查询排除 `systemPrompt`，PUT 空值不覆盖凭证，baseUrl 仅 `https`/回环 `http`。
- **Mass Assignment**：Agent PUT 禁写 `status`；Session PUT 仅允许 `title / projectDir / permissionMode / isPinned / isArchived`。
- **命令与注入**：ACP 走绝对路径，shadow-git 走 `execFileSync` 数组 + `-c core.quotepath=false` + `buildSanitizedChildEnv`（**禁 `execSync`**）；`<dependency>`/`<authoritative_input>` 必过 `escapeContractTags()`。
- **输入与边界**：Session/Chat/Permission API 校验 JSON 与字段类型/`hasLoneSurrogates`，拿锁断连 `AbortError` 返 499；附件限 10MB + MIME 白名单 + UUID + 路径遍历防护；本机无认证，`dev` 绑 `127.0.0.1`、访问 `http://localhost:3000`，禁公网暴露。

## P5 受控实验开关（勿改默认值）

- 生产默认均未设：`EXPERIMENT_STATE_MACHINE=off`、`EXPERIMENT_VERIFY=off`、`EXPERIMENT_SEQGATE=on`、`EXPERIMENT_PREFLIGHT_VERIFY=on`（均严格字符串比对，禁真值判断）。
- `EXPERIMENT_STRUCTURED_MONITOR` 已转正为默认开启（仅显式 `off` 关闭）。
- `experiments/p5/` 使用独立 DB 与配置：运行须带 `--config experiments/p5/vitest.config.ts`，新增文件须同步其 `include`。

## 常用环境变量

| 变量 | 用途 / 默认值 |
|---|---|
| `DATABASE_URL` | SQLite 路径（默认 `file:./dev.db`） |
| `AGENTHUB_U14_ISOLATION` | U14 隔离开关（默认 `on`，显式 `off` 回退共享目录） |
| `AGENTHUB_WORKSPACE_ROOT` | U14 worktree / contracts / proofs 根目录 |
| `AGENTHUB_MAX_PARALLEL_TASKS` | 同批任务并发上限 semaphore（默认 `3`，范围 `1–32`） |
| `AGENTHUB_ACP_HOME` | 外部 ACP 转接包目录（默认 `D:\agenthub-acp`，启动不联网下载） |
| `AGENTHUB_DECISION_MODEL` | 启用 `decision-llm.ts` 快通道的模型名（配套 `_BASE_URL` / `_API_KEY`） |
| `AGENTHUB_AGENT_TASK_TIMEOUT_MS` | 单批任务超时（默认 15min） |
| `AGENTHUB_EXECUTION_DEADLINE_MS` | 单轮执行总时长上限（默认 90min，范围 1m–12h） |
| `AGENTHUB_SESSION_MAX_TOKENS` / `_COST_USD` / `_ATTEMPTS` | 可选会话级预算熔断上限（批前检查，超限 fail-closed） |
| `AGENTHUB_ACP_IDLE_TIMEOUT_MS` | ACP 无数据静默超时（默认 6min） |
| `AGENTHUB_OPENCODE_INHERIT_USER_CONFIG` | OpenCode 继承宿主全局配置逃生门（默认隔离，`on` 继承） |

## 核心 API 路由

| 方法 | 路径 | 功能 |
|---|---|---|
| GET/POST/PUT/DELETE | `/api/sessions` · `/api/sessions/[id]` | 会话 CRUD |
| POST | `/api/sessions/[id]/chat` | SSE 流式聊天（per-session lock） |
| GET | `/api/sessions/[id]/events` | SSE 断线重放（`Last-Event-ID` / `seq`） |
| POST | `/api/sessions/[id]/permission` · `/stop` | 权限审批 / 强制停止 |
| GET/POST | `/api/sessions/[id]/tasks/[taskId]/{diff,accept,reject,rollback,redo}` | U14 任务级审查、回滚与重做 |
| GET | `/api/sessions/[id]/process` · `/runs` · `/api/analytics/process` | 决策轨迹、不可变运行账本/队列状态与流程挖掘 |
| GET/POST/PUT/DELETE | `/api/agents` · `/api/providers` · `/api/providers/db` | 智能体与服务商管理 |
| GET/POST | `/api/config` · `/api/config/orchestrator` · `/api/config/test-connection` | 配置与连接测试 |
| GET | `/api/opencode/models` · `/api/recent-dirs` | OpenCode 模型 / 最近目录 |

## 常用命令

```bash
npm run dev                        # 开发服务（127.0.0.1:3000）
npm test                           # Vitest 全量 + 覆盖率（仅 tests/）
npm run build                      # 生产构建
npm run docs:check                 # 文档相对链接检查
npx prisma db push                 # 同步 Prisma schema（勿跑 migrate dev）
```
