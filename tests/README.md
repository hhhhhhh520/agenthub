# 测试地图

> 基线（2026-12-29）：**217 个测试文件（215 passed / 2 skipped）/ 1,926 passed / 4 skipped**。根 `npm test` = `vitest run --coverage`，只收 `tests/**/*.test.ts`。
>
> 目标：知道“改哪块，跑哪组”，而不是每次全量盲跑。

---

## 1. 怎么跑

```bash
npm test                                  # 全量 + coverage（根配置）
npx vitest run tests/chat-router.test.ts  # 单个文件
npx vitest run tests/execution-audit.test.ts tests/shadow-git.test.ts
npm run test:e2e                         # Playwright UI E2E（e2e/app.spec.ts，端口 3000）
```

- 根配置：[`vitest.config.ts`](../vitest.config.ts)；`@` 指向 `src/`。
- 测试在 Windows 假设下编写（进程信号、路径、opencode 虚拟路径、元字符目录名）；CI 跑 `windows-latest`。
- 覆盖率门槛：lines 70 / branches 60 / functions 65 / statements 70。
- `experiments/p5` **不在**根 `npm test` 内；它有自己的 [`vitest.config.ts`](../experiments/p5/vitest.config.ts)、独立 DB（`p5.db`）和 35 分钟级 timeout。跑它必须带 `--config experiments/p5/vitest.config.ts`。

---

## 2. 分组

> 同一文件可能跨组；下表按“主要保护对象”归类。完整文件清单：`Get-ChildItem tests -Filter *.test.ts` 或 `npx vitest list`。

### core-flow（编排主链路）

改 Orchestrator 决策、对齐、执行、状态机、纠偏时先跑这组。

代表文件：

- `chat-router.test.ts`
- `alignment.test.ts`
- `state-machine.test.ts`
- `transition-phase-cas.test.ts`、`transition-reject-trace.test.ts`
- `decision-trace.test.ts`
- `execution-audit.test.ts`、`execution-edge-cases.test.ts`、`execution-trace.test.ts`
- `e2e-contract.test.ts`、`task-result-persistence.test.ts`
- `review.test.ts`、`review-extended.test.ts`
- `scheduler.test.ts`、`prompts.test.ts`、`context-builder.test.ts`
- `reconcile.test.ts`、`startup-reconcile.test.ts`、`chat-recovery-route.test.ts`
- `session-lock.test.ts`、`chat-lock-release.test.ts`、`session-stop-delete.test.ts`
- `chassis-batch-a.test.ts`、`chassis-batch-b.test.ts`、`chassis-batch-c.test.ts`（30 项底盘对抗审查回归锁死）
- `workflow-logic-guards.test.ts`（6 项主流程逻辑漏洞防回归：开始对话合法类型、对齐工作目录隔离与自动分配独立项目目录、`regenerate` 回溯前序提问与计划/任务禁覆写、`ProcessRegistry` 存活权限索引、未过 `verify-*` 提前合入门禁）
- `cross-layer-seam-batch1.test.ts`、`cross-layer-seam-batch2.test.ts`、`cross-layer-seam-batch3.test.ts`（23 项跨层接缝与演化漂移全量回归锁死：含 Proof 停服取消、架构师追问上下文、`/steer` 执行期门禁、成员响应剥离 `apiKey`、ChatFab 建私聊、实时消息 ID 对齐、SSE 重放去重、预设改名与在途删人守卫、只读门禁/中文错误、Agent 显式清空凭证、SQLite 单事务原子回退与 U14 直连编辑提醒）
- `task-conditional-write.test.ts`
- `architect-output-schema.test.ts`、`escape-contract-tags.test.ts`
- `u14-blocked-upstream-rollback.test.ts`、`cross-stack-contract-and-skeleton.test.ts`、`runner-bus-semaphore.test.ts`
- `plan-satisfiability.test.ts`、`shared-truth-and-prompt-budget.test.ts`、`architect-plan-persist.test.ts` — Phase 2.10 P0：验收命令可满足性（含存量已有文件 BFS 与 ≥600 行大文件模块化提示）/allowedScopes/`TASK_TOO_LARGE`/schema 默认 soft/32k 规格、全语言围栏架构落盘与多依赖水桶配额/`verify-*` 最低保底、预设角色去技术栈
- `spec-requirements.test.ts`、`structured-result-channel.test.ts`、`browser-smoke.test.ts` — Phase 2.10 交付质量闭环：规格 `###`/编号 `##` 需求自动派生、MCP `submit_task_result` 独立通道（含 `verify-*` `verify_result: PASS|FAIL` 归一化与业务型 2B 确定性回退）、真实无头浏览器布局/控制台验证（复现 B3-Go `.compare-tray` 出屏与 favicon 404）
- `run-ledger-and-queue.test.ts`、`project-memory.test.ts`、`api-session-memory.test.ts` — 阶段 B 运行时、记忆与接口：不可变 Run/Attempt 账本、ACP 用量提取（含非缓存/缓存读 Token 独立聚合）与预算熔断、90 分钟可配执行上限与持久队列租约回收、`GET /api/sessions/[id]/runs`、`GET/PUT/DELETE /api/sessions/[id]/memory`、项目级 `.agenthub/{MEMORY.md,skills/*.md}` 与外置跨会话排坑记忆
- `accept-all.test.ts`、`mid-flight-steer.test.ts` — 一键拓扑 `Accept All`（脏工作区护栏、独立 Git 分支提交、首任务冲突删空分支、Proof 摘要 PR）与无锁运行中插话纠偏（持会话锁即时入队/撤回、`runId` 隔离、预算截断下 `<mid_flight_steer>` 保全）
- `explicit-intent.test.ts`、`transient-failure.test.ts` — 显式创建 Agent / 确认需求拆解 / 继续执行 / 确认执行前置确定性直通表（含 UI 审批/确认需求/续跑按钮文案与 `isExplicitPlanApproval` 防漂移守卫）；运行期瞬时失败分类与非瞬时失败隔离
- `run-analytics.test.ts` — 跨会话运行统计纯聚合与中文失败归类、`listLedgerSessionIds` 安全枚举、`GET /api/analytics/runs` 路由、`/analytics` 与 `/analytics/diagnostics` 去黑话、`TaskCard` 细线图标、建群秒开与主侧栏去重守卫
- `phase211-external-mcp-and-monorepo.test.ts`、`phase211-lint-gate-and-reviewer.test.ts`、`phase211-fast-git-worktree.test.ts` — Phase 2.11 #1/#2/#3：外部 MCP 透传与安全护栏、`.agenthub/workspace.json` Worktree Setup 与 pnpm 离线硬链/2 级 `node_modules`、`turbo`/`nx`/`make` 放行、项目自带 Lint/Typecheck 硬门禁与合入前静态+独立只读 AI 审阅、共享对象原生 `git worktree` 大仓快速模式（含 550 文件自动切换）

### adapters（ACP / 进程生命周期 / 权限）

改 ACP 适配器（Claude Code / OpenCode / Codex）、ProcessRegistry、工具白名单、权限模式时跑这组。

代表文件：

- `adapter.test.ts`
- `acp-adapter.test.ts`、`acp-agents.test.ts`、`acp-batch-wiring.test.ts`、`acp-platform.test.ts`、`child-env-sanitization.test.ts`
- `acp-process-registry.test.ts`、`acp-close-process-tree.test.ts`、`process-tree.test.ts`
- `process-registry-cancel.test.ts`、`process-registry-tree-races.test.ts`
- `permission-mode.test.ts`、`opencode-permissions.test.ts`、`opencode-provider-config.test.ts`
- `claude-code-env.test.ts`、`claude-cfg-maintenance-sweep.test.ts`
- `multi-provider-isolation.test.ts`
- `cli-detect.test.ts`、`cli-session-*.test.ts`

### audit（文件边界 / 质量门）

改影子 git、敏感路径、schema、结构化监控、preflight、accept 路径时跑这组。

代表文件：

- `shadow-git.test.ts`、`shadow-git.integration.test.ts`、`shadow-git-evidence.test.ts`
- `shadow-git-injection.test.ts`、`shadow-git-orphan.test.ts`、`startup-shadow-git-cleanup.test.ts`
- `sensitive-paths.test.ts`、`execution-boundary-cleanup.test.ts`
- `structured-monitor.test.ts`、`structured-monitor-wiring.test.ts`、`monitoring-prompt-audit.test.ts`
- `schema-validator.test.ts`
- `preflight-verify.test.ts`、`preflight-wiring.test.ts`
- `attachments-path-guard.test.ts`、`path-safety.test.ts`
- `execution-audit.test.ts`（也属 core-flow）

### ui（展示与交互）

改聊天区、任务卡、会话列表、系统事件、SSE 前端、引导时跑这组。

代表文件：

- `ui-regression-guards.test.ts`
- `task-dag-layout.test.ts`、`plan-message-parser.test.ts`、`diff-parser.test.ts`、`quiet-studio-p1.test.ts`、`daily-ux-polish.test.ts` — 纯 SVG 任务 DAG 拓扑布局与传递边折叠、架构师计划展示层确认卡与 MCP 零冗余告警、宽屏分栏 Diff 解析、批次播报卡摘要与 DAG 运行中节点实时工具流映射、日常桌面工作流（草稿/建群直发、动态标题与后台桌面通知、命令/@提及键盘导航、中文输入法防误发与粘贴/拖拽附件）
- `markdown-message.test.ts`、`message-parser.test.ts`
- `session-header.test.ts`、`session-list.test.ts`
- `task-card.test.ts`、`task-board.test.ts`、`task-timing.test.ts`、`task-poller.test.ts`
- `system-events.test.ts`、`system-event-notice.test.ts`
- `events-replay.test.ts`、`events-polling.test.ts`、`use-chat-session-switch.test.ts`
- `agent-presence.test.ts`、`agent-colors.test.ts`
- `onboarding.test.ts`
- `waiting-state.test.ts`、`message-time.test.ts`

### infra（API / DB / 配置 / 守卫）

改 API 路由、Prisma、Provider、会话 CRUD、CI 门禁时跑这组。

代表文件：

- `database.test.ts`、`migration-v2-backfill.test.ts`
- `api-agents-*.test.ts`、`api-sessions-*.test.ts`、`api-members.test.ts`
- `api-messages-system-filter.test.ts`、`api-message-pin.test.ts`
- `api-permission.test.ts`、`api-events-stream.test.ts`、`api-task-redo.test.ts`
- `api-providers-*.test.ts`、`provider-api.test.ts`、`provider-import-integration.test.ts`
- `app-config.test.ts`、`app-config-extended.test.ts`、`cc-switch-import.test.ts`
- `event-log.test.ts`、`event-log-seq.test.ts`、`event-log-replay-order.test.ts`、`event-log-wiring.test.ts`
- `architecture-phase-guard.test.ts`、`architecture-cohesion-coupling.test.ts`、`ci-coverage-gate.test.ts`
- `api-safety.test.ts`、`http-error.test.ts`、`url-safety.test.ts`、`utils.test.ts`
- `team-access-auth.test.ts`、`team-config.test.ts`、`team-webhook.test.ts` — 小团队内网共用三件套：`AGENTHUB_ACCESS_TOKEN` / `AGENTHUB_READONLY_TOKEN` 门禁与 HttpOnly 签名 Cookie、无密钥 `.agenthub/team-config.json` 导出导入、飞书/钉钉/Slack/通用 HMAC 签名 Webhook 与 SSRF 护栏
- `p5-config.test.ts`（只校验实验配置，不跑 p5 harness）

### u14（隔离工作区 / 审查恢复）

U14 默认开启；这些测试用临时目录 + 真实 git，不启动真实 CLI。需要旧路径时显式 `AGENTHUB_U14_ISOLATION=off`。

- `u14-config.test.ts` — U14 默认开启、显式 `off`/`on` 开关
- `task-contract.test.ts` — Phase 2.9 计划编译器：后端覆盖、能力匹配、文件重叠、验收命令、严格 JSON repair 与 `PLAN_INVALID`
- `task-proof.test.ts` — Phase 2.9 Proof of Done：`reviewing → completed`、无文件/`blocked_reason` 拦截、三态 diff、隔离临时目录运行验收命令、`proof.json` 落盘
- `u14-cleanup.test.ts` — Phase 2.9 资源生命周期：先杀进程后删 worktree、`cleanup_pending` 重试与解耦、Claude 编码路径匹配、禁止外部直调 `removeTaskWorktree*` 架构守卫
- `u14-workspace.test.ts` — workspace 复制、私有 git、task worktree、依赖 cherry-pick/多提交 range 兜底、单提交 squash、嵌套 `node_modules` 跨依赖复用、建树异常按任务隔离、redo 三段严格清理
- `u14-reject-orphan-cleanup.test.ts` — 孤儿后代 worktree 严格清理后不假报 `recoveryPending`，删除前终止 task 级残留进程
- `u14-review.test.ts` — review 状态解析与 Accept 前置条件
- `u14-execute-task-batch.test.ts` — `workDirByTaskId` 路由
- `u14-diff-files.test.ts` — 暂存/删除/重命名/大小写 Diff 文件集合
- `u14-quarantine-tracked.test.ts` — tracked/staged/deleted 文件隔离
- `u14-binary.test.ts` — 二进制字节保真
- `u14-dependency-order.test.ts` — 依赖边拓扑顺序
- `u14-rollback-targets.test.ts` — 同文件级联回滚目标版本
- `u14-reconcile.test.ts` — 启动清理保留不可读目录、隔离单条 lstat 失败、关闭开关后仍恢复已有日志
- `u14-review-delete-guard.test.ts` — 删除期间及排队拿锁后 accept/reject/rollback 都拒绝；ACCEPT_FILE_LOCKED 映射 409
- `u14-accept-file-lock.test.ts` — Accept 写回遇 EBUSY 重试成功；重试耗尽返回 ACCEPT_FILE_LOCKED 且项目文件不变
- `u14-file-retry.test.ts` — 100/300/900ms 重试计划、锁错误重试、非锁错误不重试
- `u14-evidence-permissions.test.ts` — evidence 目录/子目录 0o700、证据文件 0o600
- `execution-verification.test.ts` — `VERIFY_RESULT` 行尾标记解析、冲突/缺失/格式错误、pass/fail/waiting
- `verification-gate-waiting.test.ts` — 等待上游时不写 failed、不发失败事件
- `u14-verification-gate.test.ts` — 验证 PASS 才 done；验证 FAIL 阻止 done；未启动的验证任务保持 pending
- `legacy-verification-gate.test.ts` — legacy 共用标记门禁
- `quality-gate-parity.test.ts` — schema→monitor→correction/LLM→preflight 顺序；验证任务只读
- `u14-correction-retry.test.ts` — U14 Gate 2 增量纠偏、保留 worktree/会话、重试描述带 `[增量修复]` 原因、最多 3 次
- `u14-incremental-correction.test.ts` — Phase 2.10：常规 Proof 失败保留 worktree+CLI 会话增量修复、同因两连击止损分类、audit 越界重置重建、Gate 2 上限明确 failed、Gate 1 竞态不悬挂、截止时间错序修复；瞬时运行失败增量续跑、`meta.taskBaseShas` 跨 turn 恢复与完成清理、非瞬时失败与 `maxCorrections` 上限不恢复
- `allowed-scopes-review.test.ts` — `allowedScopes` 内额外文件进入 Diff/Accept 不进隔离、敏感路径仍硬拦截、Gate 2 `batchUndeclared` 口径
- `proof-fingerprint.test.ts` — 归一化失败指纹与连续同因计数
- `u14-verification-correction.test.ts` — 验证失败 → 上游代码任务纠偏 → 验证重跑 → PASS 才 done
- `retry-input.test.ts` — 双流水线重试描述携带上一轮纠偏原因
- `acp-adapter.test.ts` — ACP 握手/流式/恢复/replay 抑制/权限 allow_once/reject_once/stop/提前退出/超时/副作用前安全重试、空闲断流无副作用与只读工具（read/glob/grep/list/ls）不置副作用重试/写副作用不重试、宿主子进程环境清洗（受控 fake agent；`child-env-sanitization.test.ts` 另测纯清洗规则）
- `acp-batch-wiring.test.ts` — `executeTaskBatch` 按任务传 `sessionId`，不回退到其他任务/agent
- `acp-platform.test.ts` — 恢复标识作用域、旧标识兼容、三平台标签
- `acp-agents.test.ts` — ACP 启动配置、缺失转接程序显式报错、OpenCode 默认 `XDG_CONFIG_HOME`/禁用 Claude 开关隔离与 `AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门
- `acp-process-registry.test.ts` — 未确认停止记录不被 `unregisterExternal` 删除，二次 stop 可发现
- `acp-close-process-tree.test.ts` — ACP 根进程退出后仍清理 Windows 后代进程
- `process-tree.test.ts` — Windows 父树遍历、task 级残留清理、短通用 taskId 不误匹配、保护当前进程及祖先进程链
- `acp-real-smoke.test.ts` / `acp-real-mcp.test.ts` — 可选真实助手冒烟（默认 skip，需 `AGENTHUB_ACP_REAL=1`）

### experiments（独立实验，不在 npm test）

- `experiments/p5/`：P5/P6/P9 实验装置；独立 vitest config、独立 `p5.db`、真实 LLM run。
- 根 `npm test` 不会收这里的文件；从根直接跑 p5 文件会报 “No test files found”。
- 只在做实验/复核报告时运行，不要把 p5 结果当生产回归。

### e2e（独立 Playwright）

- `e2e/app.spec.ts`，`npm run test:e2e`。
- 用 `playwright.config.ts`，默认端口 3000，`webServer.command = npm run dev`。
- 不属于 `npm test`；需要浏览器与本地 dev server。

---

## 3. 按改动选测试

| 改动 | 最小测试集 |
|---|---|
| `chat/route.ts` / `chat-router.ts` | `chat-router`、`session-lock`、`chat-lock-release`、`events-replay` |
| `alignment.ts` / `plan-compiler.ts` | `alignment`、`task-contract`、`state-machine`、`transition-*`、`architect-output-schema` |
| `u14-pipeline.ts` / `task-proof.ts` / `u14/lifecycle.ts` | `task-proof`、`u14-cleanup`、`u14-*`、`execution-*`、`structured-monitor*` |
| `state-machine.ts` | `state-machine`、`transition-*`、`decision-trace`、`architecture-phase-guard` |
| `adapter/*` | `adapter`、`acp-*`、`permission-mode`、`opencode-*`、`claude-code-env`、`process-registry-*`、`child-env-sanitization` |
| `review.ts` | `review*`、`monitoring-prompt-audit`、`chat-router` |
| UI 组件 | 对应组件测试 + `ui-regression-guards` + `markdown-message` / `message-parser` |
| Prisma schema / API | 对应 `api-*` + `database` + `migration-v2-backfill` |
| 文档 | `npm run docs:check`（不需要跑测试） |

---

## 4. 写新测试的约定

- 新文件放 `tests/`，命名 `<feature>.test.ts`；根配置只收这个目录。
- 适配器/进程测试优先 mock 或本地脚本，**不要把真实 LLM 调用塞进 `npm test`**；真实 CLI 验证放手工/golden path。
- 涉及 Task 状态写入的测试，要断言 `updateMany` 的 `where.status` 形状（防转发 shim 剥掉前置条件）。
- 涉及 `phase` 写入的测试，必须走 `transitionPhase`；架构守卫会拦截散点写入。
- 实验测试放 `experiments/p5/`，并同步扩它的 `include`；不要混进根测试。
