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
├── proxy.ts               # 可选局域网门禁（AGENTHUB_ACCESS_TOKEN / _READONLY_TOKEN）
├── app/(dashboard)/       # /、/agents、/analytics（含 /diagnostics）、/team（/projects 仅保留直链）；另有 /chat、/login
├── app/api/               # REST & SSE API（auth / team / sessions / agents / providers / config / analytics）
├── components/            # chat-area + chat/* / agent-panel / task-{card,dag-graph,diff-dialog} / accept-all-dialog / drawers / team/* / ui/
├── lib/
│   ├── adapter/           # ACP 唯一接法（acp-* / process-registry / process-tree / opencode-* / claude-code-env）
│   ├── contracts/         # L0 纯契约（契约/规格/证明/账本/队列/记忆/插话/合入/门禁/团队/Webhook/环境清洗，零 DB/子进程）
│   ├── execution/         # u14-pipeline + u14/* / pipeline（off 逃生门）/ code-skeleton / proof-fingerprint / audit / quality-gates / verification*
│   ├── orchestrator/      # index + llm-gateway / planner / agent-executor / dependency-budget / state-machine / prompts / decision-llm / timeout / scheduler
│   ├── services/          # chat-router / explicit-intent / alignment/* / plan-compiler* / task-proof / review / reconcile / cli-session / shadow-git / event-log / session-runner / webhook-dispatch
│   ├── u14/               # lifecycle / workspace / fast-workspace / worktree-setup / exclusions / node-modules / git / actions / accept-all / review / reconcile / config
│   └── hooks/             # use-chat / use-sessions / use-chat-fab / use-mounted
└── mcp-server/            # stdio MCP（read_artifact / list_files / list_tasks / post_message / read_messages / submit_task_result）
scripts/windows/           # Windows 一键启停、Edge --app 桌面图标（.ps1 须 UTF-8 BOM）与品牌 .ico
```

## CI 与平台门禁

- **CI 与 Windows 守卫**：
  - 触碰 `.ts/.tsx` 须 ESLint 0-error（`tests/` 放宽 `no-explicit-any`）；CI 跑 `windows-latest`，禁并行 `vitest` 与 `next build`；`scripts/windows/*.ps1` 保 UTF-8 BOM。
  - `phase:` 写库仅限 `orchestrator/state-machine.ts`，禁外部引 `STATE_PHASE`（`architecture-phase-guard.test.ts`）。
  - `cliSessionId: null` 清两表仅限 `services/cli-session.ts`；禁在 `u14/lifecycle.ts` 外直调 `removeTaskWorktree*`（`u14-cleanup.test.ts`）。
  - `src/` 零循环、L0 `contracts/*` 纯净、`adapter/u14/orchestrator` 单向、前端禁引服务端、单文件 ≤800 行（`architecture-cohesion-coupling.test.ts`）；`agent-panel`/`task-card` 禁 `text-[10px]`/`text-[11px]`。

## 数据层与框架红线

- **Prisma v7**：必传 `@prisma/adapter-libsql`；导 `@/generated/prisma/client`；`db.ts` 与 `mcp-server/index.ts` 设 `PRAGMA foreign_keys=ON` / `busy_timeout=5000`；schema 变更用 `npx prisma db push`（**禁 `migrate dev`**）。
- **Next.js 16**：动态路由 `params` 是 `Promise` 必 `await`；客户端组件禁 runtime-import 含 `node:fs` 的 L0 模块；暗色走 `next-themes`，Toast 走 `sonner`。
- **禁改 `Message.rawContent` 历史文案**：展示改写走 `system-events.ts` 或 `plan-message-parser.ts`；`regenerate` 为唯一覆写路径且经 `message-regenerate.ts` 禁覆写 `taskId`/`plan-` 消息、必回溯前序提问。
- **成员与隐私**：用 per-session `SessionMember.status`（禁写 `Agent.status`）；Session GET/PUT/list 必 `omit: { decisionTrace: true }`（仅 `/process` 暴露），`GET /api/sessions/[id]` 同时返回 `isRunning` 与 `pendingPermissions`。

## ACP 适配器与进程生命周期红线

- **唯一接法**：Claude/OpenCode/Codex 全走 `AcpAdapter`（`createAdapter()` 固定返回），禁旧 CLI adapter 或 `AGENTHUB_AGENT_TRANSPORT`；转接缺失报错不降级。
- **平台隔离**：Claude 走 `_meta.claudeCode.options`（禁宿主 `CLAUDE.md`、`baseUrl` 过 `assertSafeBaseUrl`）；OpenCode 走 `OPENCODE_CONFIG_CONTENT`（常出 `permission`、后台拒写；默认 `XDG_CONFIG_HOME` 隔离，`AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门；`set_mode('agenthub')` 短重试）；Codex 走 `CODEX_CONFIG`（方案 C 仅策略提示，不等价）。
- **权限与子进程**：三助手支持 `default`/`auto`（`allow_once`）；严格模式 fail-closed；单 Agent 透传 `tools`；`spawn` 挂 `once('error')`，`AcpAdapter` 单调 `disposed`、副作用前崩溃重试 2/空闲 1；子进程经 `buildSanitizedChildEnv()` 剥离 `NODE_ENV`/`DATABASE_URL`/`PORT`/`HOSTNAME`/`NEXT_*`/`AGENTHUB_*`；Windows 优先直调 Node JS，回退 `cmd.exe` 带 `windowsVerbatimArguments` 拒 `%`。
- **ProcessRegistry 与单例**：进程级 Map/Set 挂 `globalThis`；`ProcessRegistry` 仅承载外部 ACP 生命周期（`registerExternal`/`terminateByKey`/`cancelByOwnerSession`/`cancelByTaskWorkDir`，无连接池/定时器）；Windows Stop 死父 exit-128 走带 `CreationDate` 窗口的 `terminateProcessTreeConfirmed`；`terminateProcessesForTask` 仅匹配 UUID/≥16 位 taskId 并排祖先链；`respondPermissionByRequestId` 校验 `ownerSessionId`/`behavior`。
- **UX 身份与快通道**：systemPrompt 经 `buildAgentSystemPrompt()`；`runDiscussion` 默认 1 轮传 `systemPrompt`/`chatSessionId`/`agentId`/`workDir`（无 MCP、无 `[DISCUSSION_SUMMARY]` 写端）；私聊/`@某人`/讨论/委派均禁 `reviewResult`；改身份调 `invalidateAgentCliSessions()`；禁回落 `process.cwd()`。`decision-llm.ts` 设 `enable_thinking: false`+`json_object`（400 回退）、接取消、Key 脱敏、失败上抛；禁硬编码 fallback；`callLLMForAnalysis` 遇 `error` 抛错；`architect-plan.ts` 统一 `compilePlan`（无架构师复用 `getOrchestratorAgent()`）。
- **MCP 与路径**：内置 MCP 经 `process.execPath`+`tsx`（`/*turbopackIgnore: true*/`）直启，`buildMCPConfig` 直接返回结构化 `McpServer[]` 并透传 `AGENTHUB_TASK_ID`/`AGENTHUB_WORKSPACE_ROOT`；支持全局/项目 `.agenthub/mcp.json` 外部 MCP（禁覆盖 `agenthub`/shell/SSRF）；`read_artifact` 检 `isPathSafe`+`isSensitivePath`+2MB，`list_files` 跳 `node_modules`/`.git` 限 500；`isSensitivePath` 任意层级小写匹配；`isWithin` 兼容盘符根。

## 状态机、执行与并发不变量

- **Phase 写入**：经 `transitionPhase()`（CAS+3 次重试+fail-closed），非法转移 escalate；清晰需求直进 `align_decompose`、`self` 纯文字直回免二跳；确定性按钮前置直通并记 `explicit-intent-direct`；先写 `appendDecisionTrace` 再派发（已记传 `recordTrace: false`）。
- **Task 状态写入**：带前置条件 `updateMany where { id, status: <前置> }`，`count === 0` 弃权并重读（新增写点补 where 形状测试）。
- **闸门与防重跑**：`idle → execute` 过 `idleExecuteGate`（显式意图不绕过）；0 任务回退规划停待审批；U14 `allDone` 须全员 `completed`（不含 `blocked`）且代码任务过 `verify-*` `VERIFY_RESULT: PASS`；`handleExecution` 保 `preloadedIds`；`redo` 过状态机经 `startSessionRun`。
- **U14 与可信交付**：
  - **隔离与大仓**：默认开（`AGENTHUB_U14_ISOLATION=off` 回退）；干净大 Git 仓（≥500/`_WORKSPACE_MODE=fast`）走 `git-shared`（零改 `projectDir/.git`、`git ls-tree` 索引），否则 `copy`；支持 `.agenthub/workspace.json`（`copyFiles`/白名单 `worktreeSetup`）、`pnpm --offline`、2 级 `node_modules` 及同仓 `file:../` Junction 重映射（阻断仓外逃逸）；`pending→in_progress→reviewing→completed` 经 `verifyTaskProof`（含项目 lint/typecheck、共享包消费方 typecheck 与静态审阅，无旧 Gate 2）落盘 `proof.json`，失败指纹按目标路径/命令锚点归一止损。
  - **跨栈与并发**：跨栈失败按 `VERIFY_TARGETS`/`blocked_reason` 定向重置失配上游（拒触已 `accepted`、2B 按 trace 计预算）；并行前后端须共享前置契约（`MISSING_CROSS_STACK_CONTRACT`）并注代码骨架；`SessionRunner`+`SessionEventBus` 解耦 SSE（`?live=1` 30s 重放、`cancel()` 清轮询），并发上限 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 3）。
  - **计划与验收**：Plan Compiler 派生 `###`/编号 `##`（`spec-1..N`，跳纯只读联合验收/验收标准，勿重复拆空验证）、校可满足性（感知存量文件）与路径、并行 `allowedScopes`↔`declaredFiles` 互斥、`>16` 报 `TASK_TOO_LARGE`；默认 `schemaMode=soft`；CommonMark 落盘 `architecture.md`；依赖骨架优先（12k）；`.agenthub/{MEMORY.md,skills/*.md}`+`lessons.jsonl` 按预算注入（禁读 `~/.claude`）；非 verify 禁自启服务，前端 `verify-*` 注 `browser-smoke.mjs`；`exclusions.ts` 排 `.env*` 保模板。
  - **通道、账本与插话**：MCP `submit_task_result` 落盘 `proofs/<sid>/<tid>.result.json`（2B 优先读 `blocked_targets`）；`attempts.jsonl` 记用量/熔断；`queue-state.json` 30s 续租/90m 上限；无锁 `/steer` 注 `<mid_flight_steer>`；终态异步 Webhook（8s）。
  - **事务与清理**：`acceptTask`/`rejectTask`/`acceptedTaskIds` 强检 `status==='completed'`，回退/重做/阻塞置 `invalidated`；`git-shared` Accept/Rollback 预检走 `buffersEqualForConflictCheck`（非二进制 CRLF↔LF 归一，二进制逐字节）；未过 `verify-*` 经 `review-readiness.ts` 门禁；Accept 从合并 `HEAD` 写盘+备份，`acceptAllTasks` 复用 `acceptTask`（`new_branch` 预检干净、失败删空分支）；Rollback 重建 `accepted`；Proof 失败增量修、同指纹两连败止损；`commitTaskChanges` 必传 `baseSha`；销毁走 `u14/lifecycle.ts`；5m 重置受锁+运行态保护。
- **Session Lock 与取消**：写消息/任务 POST 路由必经 `acquireSessionLock(sessionId)`（60s 429，`lockHandedOff` + `finally` 释放）；例外：`/stop`、`/permission`、`/steer` 不等锁。**HTTP 断开 ≠ 取消**；`DELETE` 确认进程树退出且无未完成 `operation` 才删库（否则 409）。`withTimeout` 清理上限 10s。

## 安全红线

- **凭证隔离**：Key 不经浏览器（`/api/providers/import` 服务端解析），GET 排 `apiKey`（providers `maskApiKey()`），成员排 `systemPrompt`，PUT 空串不覆写（显式 `clearBaseUrl`/`clearApiKey` 清空），baseUrl 仅 `https`/回环 `http`；Orchestrator 以 `Agent(isOrchestrator=true)` 为唯一真相源（无 `AppConfig` 双写/CC-Switch 隐式覆盖，`AppConfig` 走 `prisma.appConfig`）；团队模板剥离密钥，导入变身份调 `invalidateAgentCliSessions()`。
- **Mass Assignment & 路径**：Agent PUT 禁写 `status`；Session PUT 仅限 `title/projectDir/permissionMode/isPinned/isArchived`；`/memory` 与 `/team/config` 路径取 DB `Session.projectDir` 且拒符号链接；ACP 走绝对路径，shadow-git 走 `execFileSync` 数组（**禁 `execSync`**）；`<dependency>`/`<authoritative_input>`/`<project_memory>`/`<mid_flight_steer>` 过 `escapeContractTags()`。
- **输入与边界**：API 校验 JSON、类型与 `hasLoneSurrogates`，拿锁断连 `AbortError` 返 499；附件限 10MB+MIME 白名单+UUID+防穿越；未设 `AGENTHUB_ACCESS_TOKEN` 本机免登（`dev` 绑 `127.0.0.1`），设置后 `src/proxy.ts` 启 Cookie/Bearer 门禁（`_READONLY_TOKEN` 写 403）；Webhook 禁非回环 HTTP 与云元数据。

## 常用环境变量

| 变量 | 用途 / 默认值 |
|---|---|
| `DATABASE_URL` | SQLite 路径（默认 `file:./dev.db`） |
| `AGENTHUB_U14_ISOLATION` / `_WORKSPACE_MODE` | U14 开关（默认 `on`/`off`）与模式（`auto`≥500/`fast`/`copy`） |
| `AGENTHUB_WORKSPACE_ROOT` | worktree / contracts / proofs / runs / memory 根 |
| `AGENTHUB_MAX_PARALLEL_TASKS` | 同批并发上限（默认 `3`，范围 `1–32`） |
| `AGENTHUB_ACP_HOME` | 外部 ACP 转接包目录（默认 `D:\agenthub-acp`） |
| `AGENTHUB_DECISION_MODEL` | `decision-llm.ts` 快通道模型（配套 `_BASE_URL`/`_API_KEY`） |
| `AGENTHUB_AGENT_TASK_TIMEOUT_MS` / `_EXECUTION_DEADLINE_MS` / `_ACP_IDLE_TIMEOUT_MS` | 单批 15m / 单轮 90m（1m–12h）/ ACP 空闲 6m |
| `AGENTHUB_SESSION_MAX_TOKENS` / `_COST_USD` / `_ATTEMPTS` | 会话级批前预算熔断上限 |
| `AGENTHUB_ACCESS_TOKEN` / `_READONLY_TOKEN` | 可选局域网门禁（管理员 / 只读；未设免登） |
| `AGENTHUB_WEBHOOK_URL` / `_SECRET` / `_FORMAT` | 可选飞书/钉钉/Slack/通用 Webhook 覆盖 |
| `AGENTHUB_OPENCODE_INHERIT_USER_CONFIG` | OpenCode 继承宿主配置逃生门（默认隔离，`on` 继承） |

## 核心 API 路由

| 方法 | 路径 | 功能 |
|---|---|---|
| GET/POST/PUT/DELETE | `/api/sessions` · `/api/sessions/[id]` | 会话 CRUD |
| POST / GET | `/api/sessions/[id]/chat` · `/events` | SSE 聊天（会话锁）/ 断线重放与 `live=1` |
| POST / GET/DELETE | `/api/sessions/[id]/{permission,stop,steer}` | 权限审批 / 强制停止 / 运行中插话纠偏 |
| GET/POST | `/api/sessions/[id]/tasks/[taskId]/{diff,review,accept,reject,rollback,redo}` · `/tasks/accept-all` | 任务审查、只读 AI 复核、合入/回滚/重做与一键拓扑合入 |
| GET/PUT/DELETE | `/api/sessions/[id]/{process,runs,memory}` · `/api/analytics/{runs,process}` | 运行统计、决策轨迹、账本/队列与项目记忆 |
| GET/POST/PUT/DELETE | `/api/agents` · `/api/providers` · `/api/providers/db` | 智能体与服务商管理 |
| GET/POST/PUT | `/api/auth/{status,session}` · `/api/team/{config,webhook}` | 门禁、无密钥团队模板与 Webhook |
| GET/POST | `/api/config` · `/config/{orchestrator,test-connection}` · `/opencode/models` · `/recent-dirs` | 配置（掩码密钥）、连接测试与模型/目录 |

## 常用命令

```bash
npm run dev                        # 开发服务（127.0.0.1:3000）
npm test                           # Vitest 全量 + 覆盖率（仅 tests/）
npm run build                      # 生产构建
npm run docs:check                 # 文档相对链接检查
npx prisma db push                 # 同步 Prisma schema（勿跑 migrate dev）
```
