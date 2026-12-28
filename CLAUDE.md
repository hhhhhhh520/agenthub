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
├── app/(dashboard)/       # /、/agents、/projects、/analytics、/team；另有 /chat、/login
├── app/api/               # REST & SSE API（auth / team / sessions / agents / providers / config / analytics）
├── components/            # chat-area + chat/* / agent-panel / task-{card,dag-graph,diff-dialog} / accept-all-dialog / drawers / team/* / ui/
├── lib/
│   ├── adapter/           # ACP 唯一接法（acp-* / process-registry / process-tree / opencode-* / claude-code-env）
│   ├── contracts/         # L0 纯契约（契约/规格/证明/账本/队列/记忆/插话/合入/门禁/团队/Webhook/环境清洗，零 DB/子进程）
│   ├── execution/         # u14-pipeline + u14/* / pipeline（off 逃生门）/ code-skeleton / proof-fingerprint / audit / quality-gates / verification*
│   ├── orchestrator/      # index + llm-gateway / planner / agent-executor / dependency-budget / state-machine / prompts / decision-llm / timeout / scheduler
│   ├── services/          # chat-router / explicit-intent / alignment/* / plan-compiler* / task-proof / review / reconcile / cli-session / shadow-git / event-log / session-runner / webhook-dispatch
│   ├── u14/               # lifecycle / workspace / exclusions / node-modules / git / actions / accept-all / review / reconcile / config
│   └── hooks/             # use-chat / use-sessions / use-chat-fab / use-mounted
└── mcp-server/            # stdio MCP（read_artifact / list_files / list_tasks / post_message / read_messages / submit_task_result）
scripts/windows/           # Windows 一键启停、Edge --app 桌面图标（.ps1 须 UTF-8 BOM）与品牌 .ico
```

## CI 与平台门禁

- **CI 与 Windows 守卫**：
  - 触碰 `.ts/.tsx` 须 ESLint 0-error（`tests/` 放宽 `no-explicit-any`，`src/` 为 error）；CI 跑 `windows-latest`，本机禁并行 `vitest` 与 `next build`；`scripts/windows/*.ps1` 保 UTF-8 BOM 防 PS 5.1 乱码。
  - `phase:` 写库仅限 `orchestrator/state-machine.ts`，禁外部引 `STATE_PHASE`（`architecture-phase-guard.test.ts`）。
  - `cliSessionId: null` 清两表仅限 `services/cli-session.ts`；禁在 `u14/lifecycle.ts` 外直调 `removeTaskWorktree*`（`u14-cleanup.test.ts`）。
  - `src/` 零循环、L0 `contracts/*` 纯净、`adapter/u14/orchestrator` 单向、前端禁引服务端、单文件 ≤800 行（`architecture-cohesion-coupling.test.ts`）；`agent-panel`/`task-card` 禁 `text-[10px]`/`text-[11px]`（`ui-regression-guards.test.ts`）。

## 数据层与框架红线

- **Prisma v7**：必传 `@prisma/adapter-libsql`；导 `@/generated/prisma/client`；`db.ts` 与 `mcp-server/index.ts` 设 `PRAGMA foreign_keys=ON` / `busy_timeout=5000`；schema 变更用 `npx prisma db push`（**禁 `migrate dev`**）。
- **Next.js 16**：动态路由 `params` 是 `Promise` 必 `await`；客户端组件禁 runtime-import 含 `node:fs` 的 L0 模块；暗色走 `next-themes`，Toast 走 `sonner`。
- **禁改 `Message.rawContent` 历史文案**：展示改写走 `system-events.ts` 或 `plan-message-parser.ts`；`regenerate` 为唯一覆写路径且经 `message-regenerate.ts` 禁覆写 `taskId`/`plan-` 消息、必回溯前序提问。
- **成员与隐私**：用 per-session `SessionMember.status`（禁写 `Agent.status`）；Session GET/PUT/list 必 `omit: { decisionTrace: true }`（仅 `/process` 暴露），`GET /api/sessions/[id]` 同时返回 `isRunning` 与 `pendingPermissions`。

## ACP 适配器与进程生命周期红线

- **唯一接法**：Claude / OpenCode / Codex 全走 `AcpAdapter`（`createAdapter()` 固定返回），禁重引旧 CLI adapter 或 `AGENTHUB_AGENT_TRANSPORT`；转接程序缺失报错不降级。
- **平台隔离**：Claude 走 `_meta.claudeCode.options`（禁宿主 `CLAUDE.md`、`baseUrl` 过 `assertSafeBaseUrl`）；OpenCode 走 `OPENCODE_CONFIG_CONTENT`（常出 `permission`、后台默认拒写；默认 `XDG_CONFIG_HOME` 隔离，`AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门；`set_mode('agenthub')` 短重试）；Codex 走 `CODEX_CONFIG`（方案 C 仅策略提示，不宣称等价）。
- **权限、重试与子进程**：三助手支持 `default`/`auto`（`allow_once`）；严格模式 fail-closed；单 Agent 透传 `tools`；`spawn` 必挂 `once('error')`，`AcpAdapter` 单调 `disposed`、副作用前崩溃重试 2 次/空闲 1 次；子进程经 `buildSanitizedChildEnv()` 剥离 `NODE_ENV`/`DATABASE_URL`/`PORT`/`HOSTNAME`/`NEXT_*`/`AGENTHUB_*`；Windows 验收优先直调 Node JS 入口，回退 `cmd.exe` 带 `windowsVerbatimArguments: true` 拒 `%`。
- **ProcessRegistry 与单例**：进程级 Map/Set 挂 `globalThis`；外部 ACP 标 `state:'working'`，溢出禁杀活跃项；Windows Stop 死父 exit-128 走带 `CreationDate` 窗口的 `terminateProcessTreeConfirmed`；`terminateProcessesForTask` 仅匹配 UUID/≥16 位 taskId 并排除祖先链；`respondPermissionByRequestId` 校验 `ownerSessionId`/`behavior`。
- **UX 身份与快通道**：systemPrompt 经 `buildAgentSystemPrompt()`；`runDiscussion` 必传 `systemPrompt`/`chatSessionId`/`agentId`/`workDir`（不注 MCP）；`reviewResult` 绑 `ownerChatSessionId` 与 `TIMEOUT.MONITORING`；改名/改 prompt/换平台调 `invalidateAgentCliSessions()`；对齐与对话禁回落 `process.cwd()`（走 `alignment/work-dir.ts` 或 `useDefaultWorkspace`）。`decision-llm.ts` 固定 `enable_thinking: false`、接取消、全 Key 脱敏、失败上抛；禁硬编码模型 fallback；`callLLM*` 遇 `error` chunk 抛异常。
- **MCP 与路径**：MCP 经 `process.execPath` + 依赖内 `tsx`（`/*turbopackIgnore: true*/`）直启并透传 `AGENTHUB_TASK_ID`/`AGENTHUB_WORKSPACE_ROOT`；`read_artifact` 强检 `isPathSafe`+`isSensitivePath`+2MB，`list_files` 跳过 `node_modules`/`.git` 限 500；`isSensitivePath` 任意层级小写匹配；`isWithin` 兼容 Windows 盘符根。

## 状态机、执行与并发不变量

- **Phase 写入**：一律经 `transitionPhase()`（快照 CAS + 3 次重试 + fail-closed），非法转移 escalate；每轮决策先写 `appendDecisionTrace` 再派发（chat-router 已记路径传 `recordTrace: false`）。
- **Task 状态写入**：全部带前置条件 `updateMany where { id, status: <前置> }`，`count === 0` 弃权并重读（新增写点必补 where 形状测试）。
- **闸门与防重跑**：`idle → execute` 必过 `idleExecuteGate`（显式意图不绕过）；0 任务回退规划后停待审批态；U14 `allDone` 须全员 `completed`（不含 `blocked`）且代码任务必有 `verify-*` `VERIFY_RESULT: PASS`；`handleExecution` 保留 `preloadedIds`；`redo` 必过状态机并经 `startSessionRun` 走主链路。
- **U14 与可信交付**：
  - U14 默认开启（`AGENTHUB_U14_ISOLATION=off` 逃生门）；`pending → in_progress → reviewing → completed` 经 `verifyTaskProof` 落盘 `proof.json` 才标 `completed`（JSON 提取走 `contracts/json-extract.ts`）。
  - 跨栈失败按 `VERIFY_TARGETS` / `blocked_reason` 定向重置失配上游（拒触已 `accepted`、2B 按 trace 计预算）；并行前后端须共享前置契约（`MISSING_CROSS_STACK_CONTRACT`）并注入代码骨架；`SessionRunner` + `SessionEventBus` 与 SSE 解耦（`/events?live=1` 含 30s 终态重放，`cancel()` 清轮询），并发受 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 `3`）控制。
  - **计划、记忆与验收**：Plan Compiler 派生 `###`/编号 `##` 需求（`spec-1..N`）、校验可满足性（感知存量仓库已有文件）与路径安全、并行 `allowedScopes`↔`declaredFiles` 互斥、`>16` 报 `TASK_TOO_LARGE`；默认 `schemaMode=soft`；CommonMark 围栏落盘 `architecture.md`；依赖骨架优先（12k）；`.agenthub/{MEMORY.md,skills/*.md}` 与 `lessons.jsonl` 按预算注入（禁读 `~/.claude`）；非 verify 禁自起服务/截图，前端 `verify-*` 注入 `browser-smoke.mjs`；U14 `exclusions.ts` 排除真实 `.env*` 保留 `.env.{example,sample,template}`。
  - **通道、账本、插话与通知**：MCP `submit_task_result` 落盘 `proofs/<sid>/<tid>.result.json`（过审跳文本警告，2B 优先读 `blocked_targets`）；`attempts.jsonl` 记用量与预算熔断；`queue-state.json` 30s 续租/90m 上限；无锁 `/steer` 注入 `<mid_flight_steer>`；终态异步推 Webhook（8s 超时降级）。
  - **事务与清理**：`acceptTask`/`rejectTask`/`acceptedTaskIds` 强检 `status==='completed'`，回退/重做/阻塞置 `invalidated`；未过 `verify-*` 经 `review-readiness.ts` 对提前合入加确认门禁；Accept 从合并 `HEAD` 写盘+回滚备份，`acceptAllTasks` 复用 `acceptTask`（`new_branch` 预检干净、失败删空分支）；Rollback 重建 `accepted`；Proof 失败增量修复、同指纹两连败止损；`commitTaskChanges` 必传 `baseSha`；销毁走 `u14/lifecycle.ts`；5min 重置受 `!isSessionLocked && !isSessionRunning` 保护。
- **Session Lock 与取消**：写消息/任务 POST 路由必经 `acquireSessionLock(sessionId)`（60s 429，`lockHandedOff` + `finally` 释放）；例外：`/stop`、`/permission`、`/steer` 不等锁。**HTTP 断开 ≠ 取消**；`DELETE` 确认进程树退出且无未完成 `operation` 才删库（否则 409）。`withTimeout` 清理上限 10s。

## 安全红线

- **凭证隔离**：Key 不经浏览器（`/api/providers/import` 服务端解析），GET 排除 `apiKey`（providers `maskApiKey()`），成员查询排除 `systemPrompt`，PUT 空串不覆写（显式 `clearBaseUrl`/`clearApiKey` 才清空），baseUrl 仅 `https`/回环 `http`；团队模板剥离 `apiKey`/`baseUrl`，导入保本地密钥且变身份调 `invalidateAgentCliSessions()`。
- **Mass Assignment & 路径**：Agent PUT 禁写 `status`；Session PUT 仅限 `title/projectDir/permissionMode/isPinned/isArchived`；`/memory` 与 `/team/config` 路径恒取 DB `Session.projectDir` 且拒符号链接；ACP 走绝对路径，shadow-git 走 `execFileSync` 数组（**禁 `execSync`**）；`<dependency>`/`<authoritative_input>`/`<project_memory>`/`<mid_flight_steer>` 必过 `escapeContractTags()`。
- **输入与边界**：API 校验 JSON、类型与 `hasLoneSurrogates`，拿锁断连 `AbortError` 返 499；附件限 10MB + MIME 白名单 + UUID + 防穿越；未设 `AGENTHUB_ACCESS_TOKEN` 时本机免登（`dev` 绑 `127.0.0.1`），设置后由 `src/proxy.ts` 启用 Cookie/Bearer 门禁（`_READONLY_TOKEN` 写操作 403）；Webhook 禁非回环 HTTP 与云元数据。

## P5 受控实验开关（勿改默认值）

- 生产默认未设：`EXPERIMENT_STATE_MACHINE=off`、`EXPERIMENT_VERIFY=off`、`EXPERIMENT_SEQGATE=on`、`EXPERIMENT_PREFLIGHT_VERIFY=on`（严格字符串比对）；`EXPERIMENT_STRUCTURED_MONITOR` 默认开启（仅 `off` 关闭）。
- `experiments/p5/` 使用独立 DB 与配置：运行须带 `--config experiments/p5/vitest.config.ts`。

## 常用环境变量

| 变量 | 用途 / 默认值 |
|---|---|
| `DATABASE_URL` | SQLite 路径（默认 `file:./dev.db`） |
| `AGENTHUB_U14_ISOLATION` | U14 隔离（默认 `on`，`off` 回退） |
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
| POST | `/api/sessions/[id]/chat` | SSE 流式聊天（per-session lock） |
| GET | `/api/sessions/[id]/events` | SSE 断线重放与实时接管（`Last-Event-ID` / `seq` / `live=1`） |
| POST | `/api/sessions/[id]/permission` · `/stop` · `/steer`（GET/POST/DELETE） | 权限审批 / 强制停止 / 运行中插话纠偏 |
| GET/POST | `/api/sessions/[id]/tasks/[taskId]/{diff,accept,reject,rollback,redo}` · `/tasks/accept-all` | U14 任务级审查、回滚、重做与一键拓扑合入/建分支 |
| GET | `/api/sessions/[id]/process` · `/runs` · `/api/analytics/process` | 决策轨迹、不可变运行账本/队列状态与流程挖掘 |
| GET/PUT/DELETE | `/api/sessions/[id]/memory` | 项目 `.agenthub/MEMORY.md`、技能与跨会话排坑经验 |
| GET/POST/PUT/DELETE | `/api/agents` · `/api/providers` · `/api/providers/db` | 智能体与服务商管理 |
| GET/POST/PUT | `/api/auth/{status,session}` · `/api/team/{config,webhook}` | 局域网门禁、无密钥团队配置导入导出与 Webhook 通知 |
| GET/POST | `/api/config` · `/api/config/orchestrator` · `/api/config/test-connection` | 配置（掩码 `_apiKey`/`_secret`/`_token`/`team_webhook_url`）与连接测试 |
| GET | `/api/opencode/models` · `/api/recent-dirs` | OpenCode 模型 / 常用历史目录 |

## 常用命令

```bash
npm run dev                        # 开发服务（127.0.0.1:3000）
npm test                           # Vitest 全量 + 覆盖率（仅 tests/）
npm run build                      # 生产构建
npm run docs:check                 # 文档相对链接检查
npx prisma db push                 # 同步 Prisma schema（勿跑 migrate dev）
```
