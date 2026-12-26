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
│   ├── contracts/         # L0 纯契约与规则（task-contract / file-scopes / session-artifacts / child-env / state-machine-spec / verification-spec / agent-capabilities / task-trace / plan-schema / json-extract / workspace-config）
│   ├── execution/         # u14-pipeline + u14/* / pipeline（legacy 逃生门）/ code-skeleton / proof-fingerprint / transient-failure / audit / quality-gates / trace / verification*
│   ├── orchestrator/      # index + llm-gateway / planner / agent-executor / dependency-budget / state-machine / prompts / decision-llm / decision-trace / timeout / scheduler
│   ├── services/          # chat-router / explicit-intent / alignment + alignment/* / plan-compiler + plan-satisfiability + architect-plan-prompts / project-spec / task-proof / review / reconcile / cli-session / shadow-git / event-log / session-event-bus / session-runner
│   ├── u14/               # lifecycle / workspace / node-modules / git / actions / review / reconcile / config
│   └── hooks/             # use-chat / use-sessions / use-chat-fab / use-mounted
└── mcp-server/            # stdio MCP 工具服务（read_artifact / list_files / list_tasks / post_message / read_messages）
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

- **Prisma v7**：必传 `@prisma/adapter-libsql`；导入 `@/generated/prisma/client`；`db.ts` 与 `mcp-server/index.ts` 设 `PRAGMA foreign_keys=ON`；schema 变更用 `npx prisma db push`（**禁 `migrate dev`**，drift 会触发 reset 丢库）。
- **Next.js 16**：动态路由 `params` 是 `Promise` 必 `await`；暗色走 `next-themes`，Toast 走 `sonner`。
- **禁改 `Message.rawContent` 历史系统文案**：协议/提示变更在 `src/lib/system-events.ts` 做展示层改写（唯一覆盖用户路径为 `chat/route.ts` 的 `regenerate`）。
- **成员状态与隐私**：用 per-session `SessionMember.status`（禁写 `Agent.status`）；Session GET/PUT/list 必 `omit: { decisionTrace: true }`，仅经 `/process` 暴露。

## ACP 适配器与进程生命周期红线

- **唯一接法**：Claude / OpenCode / Codex 全走 `AcpAdapter`（`createAdapter()` 固定返回 `AcpAdapter`），禁重引旧 CLI adapter 或 `AGENTHUB_AGENT_TRANSPORT`；转接程序缺失直接报错不降级。
- **平台边界与隔离**：Claude 走 `_meta.claudeCode.options`（禁用宿主 `CLAUDE.md`）；OpenCode 走 `OPENCODE_CONFIG_CONTENT`（inline provider + primary agent + ask），默认按 `XDG_CONFIG_HOME` + `OPENCODE_DISABLE_CLAUDE_CODE*` 隔离宿主全局规则/MCP（`AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门），`set_mode('agenthub')` 遇 `mode not found` 短退避重试；Codex 走 `CODEX_CONFIG`（方案 C：`Agent.tools` 仅策略提示，**不加 fail-closed、不宣称等价**）。
- **权限、重试与子进程环境**：三助手支持 `default` 逐次确认与 `auto`（仅 `allow_once`，不升级 `always`）；未传 `permissionMode` 的后台 ask 自动拒；副作用前（纯只读 `read/glob/grep/list/ls` 不计副作用）进程崩溃最多重试 2 次、空闲断流最多重试 1 次，之后禁重放；所有 Agent 与验收/preflight 子进程须经 `buildSanitizedChildEnv()` 剔除宿主 `NODE_ENV`/`DATABASE_URL`/`PORT`/`HOSTNAME`/`NEXT_*`/`AGENTHUB_*`。
- **ProcessRegistry 外部生命周期**：
  - Key 格式固定为 `${sessionId}:${agentId}:${workDir}`，chat 与 permission 路由必须一致；`executeTaskBatch` 的 agents 数组必含 `id`。
  - 超时清理统一调 `processRegistry.gracefulKillEntry(adapter.getRegistryKey())`，内部路径仅用私有 `killEntryIfCurrent` 防误删新 entry。
  - `respondPermissionByRequestId` 必须校验 `ownerSessionId` 防跨会话审批；未确认终止保留 `terminationUnconfirmed` 供二次 stop 重试。
  - **进程清理防误杀**：`terminateProcessesForTask` 仅对 UUID 或 ≥16 位含数字/分隔符的 taskId 生成命令行 needle，强制排除当前进程及整条祖先链；短通用 ID（如 `code`）禁做全机子串匹配。
- **UX 身份与会话失效**：systemPrompt 必须经 `buildAgentSystemPrompt()`；`runDiscussion` 必传 `systemPrompt`、`chatSessionId`、`agentId: agent.name`、`workDir`（不注 MCP）；Agent 改名/改 prompt/换平台必须调 `invalidateAgentCliSessions()`；创建会话必须透传 `projectDir`（禁回落 `process.cwd()`）。
- **快通道与模型配置**：`getOrchestratorDecision` / `callLLM` 在配置 `AGENTHUB_DECISION_MODEL` 时走 `decision-llm.ts` 直连，**请求体固定 `enable_thinking: false`**，失败显性化上抛不静默；严禁硬编码模型名 fallback（空 model 返回 `""`）；chunk 累加只拼 `type === 'text'`，不拼 `status`/`error`。
- **MCP 与路径**：stdio command 须为绝对路径（Windows `.cmd` 用绝对 `cmd.exe` 包装）；路径校验走 `isPathSafe()`（`realpathSync` + `sep` 防 symlink 与前缀绕过）。

## 状态机、执行与并发不变量

- **Phase 写入**：一律经 `transitionPhase()`（快照 CAS + 3 次重试 + fail-closed），非法转移 escalate 不静默；每轮决策先写 `appendDecisionTrace` 再派发 handler，`transitionPhase` 对代码驱动转移补记（chat-router 已记路径传 `recordTrace: false` 防双记）。
- **Task 状态写入**：全部带前置条件 `updateMany where { id, status: <前置> }`，`count === 0` 必须弃权并重读（新增写点必补 where 形状断言测试）。
- **闸门与防重跑**：`idle → execute` 必过 `idleExecuteGate`；有代码任务时 `exec → done` 必有 `verify-*` 任务 `completed` 且最后非空行为 `VERIFY_RESULT: PASS`；`handleExecution` 必须保留 `preloadedIds` 守卫禁重跑已完成任务；`redo` 路由必过状态机校验并走主链路 `handleExecution`（禁直调 `executeSingleAgent`）。
- **Phase 2.9 与 U14**：
  - U14 默认开启（`AGENTHUB_U14_ISOLATION=off` 为逃生门，勿删隔离或回退代码）。
  - 任务状态 `pending → in_progress → reviewing → completed`：须经 `verifyTaskProof` 并落盘 `proofs/<sid>/<tid>.json` 才标 `completed`；U14 `proofVerified` 跳过冗余 LLM review，`structuredMonitorVerdict` 尊重 `schemaMode`。
  - 跨栈失败优先按 `VERIFY_TARGETS` / 非 `verify-*` `blocked_reason`/`blocked_targets` 定向重置失配上游（禁盲退全量）；并行前后端须有前置共享契约（`MISSING_CROSS_STACK_CONTRACT`）并注入上游代码签名骨架。
  - 执行经 `SessionRunner` + `SessionEventBus` 与单次 SSE 解耦（`GET /api/sessions/[id]/events?live=1` 实时接管），并发受 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 `3`）控制。
  - **计划与事实源**：Plan Compiler 校验收命令可满足性、并行 `allowedScopes`↔`declaredFiles` 双向互斥与非 verify 单任务 `declared_files > 16`（`TASK_TOO_LARGE`）；默认 `schemaMode=soft`；`parseArchitectPlanOutput` 全语言围栏落盘 `contracts/<sid>/architecture.md`；依赖块骨架优先（12k 上限）；非 verify 代码子任务禁自起 dev server/无头截图；预设角色去技术栈并清洗旧 DB。
  - **增量纠偏、单提交与续跑**：常规 Proof 失败保留 worktree + CLI 会话增量修复，同指纹连败两轮直标 `failed`；运行期瞬时失败（`transient-failure.ts`）保留 worktree + `meta.taskBaseShas` 跨 turn 续跑（受 `maxCorrections` 约束，完成/重置/回退清空）；`commitTaskChanges` 必传 `baseSha` 守住单任务单原子 commit（下游与 Accept 保留范围兜底）；建 worktree 异常按任务粒度隔离禁连坐并清理残骸，嵌套 `node_modules` 跨依赖复用；Gate 2 达上限标 `failed`；redo 补 `declaredFiles` 须 patch 原契约保留 `acceptance.commands` 并同步 `allowNoChange=false`/`Write`；显式意图走 `explicit-intent.ts`。仍**不宣称可零人工介入完成大型复杂项目**。
  - worktree 销毁统一经 `src/lib/u14/lifecycle.ts`（Windows 进程树 + PEB CWD 清理、腾退 `cleanup_pending` 不标内容任务 `failed`）；启动 `reconcileInterruptedSessions()` 恢复 `in_progress`/`reviewing`；`GET /api/sessions/[id]` 5min 兜底保留 `status:'in_progress'` 前置条件。
- **Session Lock 与取消**：
  - 写消息/任务的 POST 路由必经 `acquireSessionLock(sessionId)`（60s 超时 429 fail-closed，显式队列，`lockHandedOff` + `finally` 释放）；**例外**：`POST /api/sessions/[id]/stop` 不等锁，走 `requestSessionCancel` + `cancelByOwnerSession`。
  - **HTTP 断开 ≠ 取消**（禁把 `request.signal` 当停止信号）；`DELETE` 按「取消 → 确认进程树退出 → 等锁 30s → 清 worktree/附件/shadow-git → 删 DB → 清取消标记」执行，未确认退出回 409 且禁删 DB。
  - `withTimeout` 的 `onTimeout` 与 `iterator.return()` 各 10s 上限，超时只警告不覆盖 `TimeoutError`、不跳过锁释放。

## 安全红线

- **凭证隔离**：Key 不经浏览器（`/api/providers/import` 服务端解析），GET 排除 `apiKey`（providers `maskApiKey()`），成员查询排除 `systemPrompt`，PUT 空值不覆盖凭证，baseUrl 仅 `https`/回环 `http`。
- **Mass Assignment**：Agent PUT 禁写 `status`；Session PUT 仅允许 `title / projectDir / permissionMode / isPinned / isArchived`。
- **命令与注入**：ACP 走绝对路径，shadow-git 走 `execFileSync` 数组（**禁 `execSync`**）；`<dependency>`/`<authoritative_input>` 必过 `escapeContractTags()`。
- **输入与边界**：`POST /api/sessions` 校 `hasLoneSurrogates(title)`；附件限 10MB + MIME 白名单 + UUID + 路径遍历防护；本机无认证，`dev` 绑 `127.0.0.1`、访问 `http://localhost:3000`，禁公网暴露。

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
| GET | `/api/sessions/[id]/process` · `/api/analytics/process` | 决策轨迹与流程挖掘 |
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
