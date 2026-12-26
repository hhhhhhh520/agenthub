# AgentHub 全仓底盘对抗式 Code Review 报告（2026-12-26）

> **审查基线**：`feature/acp-agent-transport @ 2c85563`（代码基线 `c5303cf`，Windows 平台）
> **修复状态（2026-12-26）**：**30/30 项全部清零**，已分三批落盘并由确定性集成测试锁死：
> - **Batch A**（`76a38fe`）：P0-1~P0-6, P0-12 → `tests/chassis-batch-a.test.ts`
> - **Batch B**（`63bb917`）：P0-7~P0-11, P1-6~P1-8, P1-13 → `tests/chassis-batch-b.test.ts`
> - **Batch C**（`b4d15e1`）：P1-1~P1-5, P1-9~P1-12, P2-1~P2-5 → `tests/chassis-batch-c.test.ts`
> - **复验基线**：ESLint 0-error；`npx vitest run` **191 passed / 2 skipped（193 文件），1,759 passed / 4 skipped**；`npm run build` ✓（22/22 路由）；`npm run docs:check` ✓。
> **审查方式**：3 路并行只读审计（适配器与进程层 / U14 Git 与执行管线 / 规划路由与运行层）+ 主线程逐行交叉核实 + 关键 Windows 运行时行为本机实测复现。
> **口径**：不含风格建议；全部 **30 项（12 P0 / 13 P1 / 5 P2）** 均为经源码核实的真实不变量漏洞、边界缺陷或资源泄漏。

---

## 0. 背景与总结

[B3-Go 终验](../2026-12-26-phase210-ab-eval-b3-go/README.md) 走通了 10/10 任务 1 次启动 Proof PASS、9/9 拓扑 Accept 与独立后端/API 冒烟，但属于 **0 失败、0 停止、0 回滚、0 重做、0 带空格引号验收命令** 的 Happy Path。本轮专门针对非 Happy Path、中断/并发恢复、Windows 命令行与路径边界、权限/敏感路径护栏开展对抗式代码审查，共定位 30 项潜在底盘缺陷（均可通过秒级确定性集成测试锁死，无需重复 1 小时真实 LLM 实跑）。

---

## 1. P0 — 阻断级（服务崩溃 / 永久死锁 / 数据损坏 / 安全护栏击穿，共 12 项）

### P0-1 · Windows `ProcessRegistry.terminateEntry` 遇 grace 期进程退出返 exit 128，永久锁死会话并存在 PID 复用误杀风险
- **位置**：`src/lib/adapter/process-registry.ts:317, 413-455`、`src/app/api/sessions/[id]/stop/route.ts:39-40`、`src/app/api/sessions/[id]/route.ts:222`
- **触发链路**：
  1. ACP 子进程以 `windowsHide: true` 启动；Stop 的 grace 阶段跑无 `/F` 的 `taskkill /pid <P> /T`——Windows 对隐藏控制台进程必返 exit 128（`graceTreeConfirmed = false`）。
  2. 同一窗口内子进程响应 `session/cancel` 正常退出。
  3. force 阶段对已退出的 PID 跑 `taskkill /pid <P> /T /F`，Windows 再次返回 exit 128（process not found）→ `onExit` 只认 `code === 0` → `terminationUnconfirmed = true`。
  4. `stop` 返 202 且永不调 `clearSessionCancel`，`DELETE`/`chat` 永返 409；重试继续对死 PID 跑 `taskkill` 永返 128（一旦 Windows 回收该 PID 给无关进程，重试会误杀无关系统进程）。
- **修复**：根进程已退出时不再要求 `taskkill /pid <deadRoot>` 返回 0，改用带进程创建时间校验的 `terminateProcessTree(pid)` 回收残余后代；Windows grace 阶段仅靠 `session/cancel` + `stdin.end()`，不再跑必败的无 `/F` `taskkill`。

### P0-2 · `AcpAdapter.connectOnce` 缺少 `child.on('error')` 监听，单次 `ENOENT` 击穿整台 Next.js 服务
- **位置**：`src/lib/adapter/acp-adapter.ts:123-136`、`src/lib/adapter/process-registry.ts:353, 507, 541, 599, 614`
- **触发链路**：`spawn()` 启动失败（路径错误、无后缀 shim、目录被删竞态）异步发出 `'error'` 事件；上述 `spawn` 调用均未挂 `'error'` 监听（外层 `try/catch` 捕不到），触发 `ERR_UNHANDLED_ERROR` 导致整台 AgentHub 进程崩溃。
- **修复**：所有 `spawn()` 后立刻注册 `child.once('error', ...)`；`acp-adapter` 将其转为 `AcpChildExitError` 并推入队列/取消待审权限。

### P0-3 · AgentHub 内置 MCP Server 在 Windows 下三重启动失败
- **位置**：`src/lib/mcp-config.ts:47-71, 96-105`、`src/lib/cli-detect.ts:32-42`
- **触发链路**（本机实测复现）：
  1. `where.exe npx` 在 Windows 上把无后缀 Unix 脚本 `C:\Program Files\nodejs\npx` 排在 `npx.cmd` 前，`absoluteCommand` 取首项致 `shell: false` 报 `ENOENT`（`cli-detect.ts:which` 有同类问题）；且 `48` 行若传入绝对 `.cmd` 路径会提前返回跳过包装。
  2. 即使选中 `npx.cmd`，`cmd.exe /d /s /c` 缺 `windowsVerbatimArguments` 致 libuv 把引号转义为 `\"`，`cmd.exe` 启动失败。
  3. `package.json` 未安装 `tsx`，且 `npx` 缺 `-y` 会在目标 `workDir` 交互提示污染 JSON-RPC stdio。
- **修复（经核实 Prisma 7 `src/generated/prisma/client.ts` 无后缀导入，选方案 2）**：将 `tsx` 加入 `dependencies`，`buildMCPConfig` 直接输出 `command: process.execPath`、`args: [resolve(cwd, 'node_modules/tsx/dist/cli.mjs'), resolve(cwd, 'src/mcp-server/index.ts')]`，彻底绕开 `npx` / `where.exe` / `cmd.exe`；同步修复 `absoluteCommand` 与 `cli-detect.ts:which` 在 Windows 优先选 `.exe`/`.cmd`/`.bat` 且 `isAbsolute` 后仍包装 `.cmd`/`.bat`。

### P0-4 · `task-proof.ts` Windows `cmd.exe` 包装缺 `windowsVerbatimArguments: true`，破坏带空格/引号的验收命令并展开 `%VAR%`
- **位置**：`src/lib/services/task-proof.ts:72, 144-147, 173-216`、`src/lib/services/plan-compiler.ts:163-179`
- **触发链路**（本机实测复现）：对 `npm`/`npx`/`vitest`/`jest`/`tsc` 走 `spawn(ComSpec, ['/d', '/s', '/c', line], { shell: false })` 未传 `windowsVerbatimArguments: true`，libuv 转义 `"` 为 `\"`，所有含空格或 `-t "login flow"`、`tsc -p "my app/tsconfig.json"` 的验收命令必败；`%VAR%` 被静默展开；`plan-compiler.ts` 对象形态 `{ command, args }` 跳过元字符检查；`WINDOWS_CMD_WRAPPERS` 漏了 `vite`/`eslint`/`next`/`playwright`/`tsx`。
- **修复**：能直调 `process.execPath` + 对应 JS 入口时绕开 `cmd.exe`；必须走 `cmd.exe` 时传 `windowsVerbatimArguments: true` + 外层引号包裹并拒/转义 `%`；对象形态 `args` 同步做元字符校验并泛化 `.cmd`/`.bat` 检测。

### P0-5 · `isSensitivePath` 仅匹配根目录且区分大小写，`allowedScopes`（如 `frontend/**`）可击穿敏感路径护栏
- **位置**：`src/lib/services/sensitive-paths.ts:17-66`
- **触发链路**：`SENSITIVE_EXACT`（`package.json`、`package-lock.json`、`tsconfig.json` 等）、`SENSITIVE_PREFIX`（`node_modules/`、`.git/`、`.next/`）与 `SENSITIVE_PATTERNS`（`^vite.config.*`、`^vitest.config.*`）均仅匹配根目录且未 `.toLowerCase()`。使用 `allowed_scopes: ["frontend/**"]` 时，偷改未声明的 `frontend/package.json`、`frontend/vite.config.ts`、`frontend/tsconfig.json` 或 Windows 混合大小写 `Package.json`，`pickSensitive` 返回 `[]` 直接过 Proof 进入 Accept。
- **修复**：`normalize()` 统一小写；敏感文件名、配置正则与受保护目录全部改为任意层级 `(^|\/)` 匹配。

### P0-6 · 权限与只读角色护栏三处直接绕过
- **位置**：`src/lib/adapter/acp-agents.ts:91, 108-110`、`src/lib/services/review.ts:154-156`、`src/lib/services/chat-router.ts:446-468`、`src/app/api/sessions/[id]/chat/route.ts:243-246`、`src/lib/services/plan-compiler.ts:364, 409-424`、`src/lib/execution/audit.ts:46-49`
- **触发链路**：
  1. `callLLM` / `callLLMForAnalysis` / `runDiscussion`（`@all` 跑在真实 `projectDir`）传 `permissionMode: undefined`，`buildOpenCodeAcpConfig` 省略 `config.permission`，OpenCode 默认静默放行 `edit`/`bash`。
  2. `delegateToAgent`、`handleDirectAgentChat`、`regenerate` 均未透传 `tools: agent.tools`（`review.ts` 仅重试 179 行传了），只读角色首轮即获无限制 `Write`/`Edit`/`Bash`。
  3. `declared_files: []` + `allowed_scopes: ["..."]` 未要求 `Write` 工具且跳过 `hasCodeFile`/`TASK_TOO_LARGE`/`MISSING_CROSS_STACK_CONTRACT` 及 legacy `auditChangedFiles` 敏感检查。
- **修复**：`buildOpenCodeAcpConfig` 始终输出 `config.permission`（`permissionMode === undefined` 时变更类工具置 `deny`）；4 处单 Agent 入口透传 `tools`；非空 `allowedScopes` 必须要求 `Write` 并纳入代码/写任务门禁，legacy `auditChangedFiles` 始终执行 `pickSensitive`。

### P0-7 · `acceptTask` / `rejectTask` / `acceptedTaskIds` 未校验 `task.status === 'completed'`，已回退/失败任务可被误 Accept，Reject 触发 `OPERATION_PENDING` 死锁
- **位置**：`src/lib/u14/actions.ts:135-150, 191-314`、`src/lib/execution/u14/verification-rollback.ts:88-107`、`src/lib/u14/reconcile.ts:62-68`
- **触发链路**：回退/阻塞重置任务后未作废旧 `review: pending`（`reconcile.ts:65` 甚至主动给 `blocked` 后代写 `review: pending`）；`acceptTask` 与 `acceptedTaskIds` 不查 `task.status === 'completed'`，可直接把废弃提交落盘 `projectDir` 或把未完成依赖误判为 satisfied；对这类任务调 `rejectTask` 先写 `meta.operation = prepared` 后在第 `295` 行撞 Prisma `P2025`，`operation` 永不清零致整会话锁死在 409 `OPERATION_PENDING`。
- **修复**：`acceptTask`/`rejectTask`/`acceptedTaskIds` 强校验 `task.status === 'completed'`；回退/Reject/Rollback/Redo 显式作废旧 `review`；`rejectTask` 写 `operation` 前先完成前置检查。

### P0-8 · `acceptTask` / `rollbackTask` 写盘事务 5 处高危破洞
- **位置**：`src/lib/u14/actions.ts:226-247, 362-420`、`src/lib/u14/git.ts:86-123`、`src/lib/u14/paths.ts:129-162`
- **触发链路**：
  1. 写 `projectDir` 循环无 `try/catch`（Windows 文件锁中途报错遗留 `operation: prepared` 永久锁死会话）；
  2. `acceptTask` 3-way cherry-pick 合并后仍从旧 `review.commitSha` 而非 `HEAD` 写盘，静默吞掉先前已接受任务的同文件改动；
  3. `rollbackTask` 先用 `plan.baseSha` 覆写 `projectDir` 再重建 `accepted`（吞掉保留任务改动），且 `389` 行仍用裸 `git cherry-pick` 未走 `cherryPickCommitOrRange`；
  4. 零变更任务（`allowNoChange: true` 且 `commitSha === baseSha`）Accept 必抛 `MERGE_CONFLICT`；
  5. `assertAcceptPathSafe` 从未被 `acceptTask`/`rollbackTask`/`reconcile` 调用（目录 symlink 逃逸）。
- **修复**：写入前逐文件调 `assertAcceptPathSafe`；`acceptTask` 仅在 `commitSha !== baseSha && diff.files.length > 0` 时 cherry-pick 并从合并后 `HEAD` 落盘；`rollbackTask` 先以 `cherryPickCommitOrRange` 重建 `accepted` 再从 `HEAD` 写盘；写盘循环加 `try/catch` 失败完整恢复备份、`reset --hard prevAcceptedSha` 并清 `operation`。

### P0-9 · `redo` 漏解传递后代 + `allDone` 将 `blocked` 算完成 + 2B 回退可破坏已 `accepted` 上游并遗漏同批兄弟/过期工作树
- **位置**：`src/app/api/sessions/[id]/tasks/[taskId]/redo/route.ts:347-358`、`src/lib/execution/u14-pipeline.ts:346-361, 598-611`、`src/lib/execution/u14/verification-rollback.ts:171-372`、`src/lib/execution/u14/graph-helpers.ts:100-110`
- **触发链路**：
  1. `A→B→C` Reject `A` 后 Redo `A` 仅解锁直接子任务 `B`，`C` 永久保持 `blocked`；无 `verify-*` 时 `allDone` 将 `completed || blocked` 判完成直接转 `done`。
  2. 两处回退函数未排除 `review.status === 'accepted'` 上游，破坏 `acceptedOrder` 与 `projectDir` 一致性。
  3. 2B `cascadeCandidates` 只查 `completed`，漏掉同批 `in_progress` 兄弟与已进入增量纠偏的 `pending` 兄弟；`isReusableTaskWorktree` 不校当前 `dependencyCommits` 指纹，下游永久复用已作废上游工作树；多目标回退非原子。
- **修复**：`redo` 按传递闭包解锁并走 `invalidateCliSession`；`allDone` 仅认全员 `completed`；回退拒绝触碰已 `accepted` 任务；工作树复用必须比对依赖提交指纹且先事务 CAS 确认再删工作树。

### P0-10 · `processBatchReviewAndCompletion` 无单任务异常隔离 & 审查期 Stop 触发 `resetBatch` 误毁已 `completed` 任务工作树
- **位置**：`src/lib/execution/u14-pipeline.ts:227-243, 500-555`、`src/lib/execution/u14/task-review-stage.ts:82-116`
- **触发链路**：审查阶段单任务抛错击穿整批令兄弟任务卡死 `in_progress` 且不清理 `meta.activeBatch`；审查期点 Stop 触发 `resetBatch` 无条件发 `pending` 并销毁同批已 `completed` 任务的工作树与 `task/<id>` 分支；`executeTaskBatch` 抛出 `SessionCancelledError` 被 `500` 行误标全批 `failed` 且不清 `activeBatch`。
- **修复**：审查阶段按 `taskId` 独立 `try/catch` + `finally` 清 `activeBatch`；`resetBatch` 仅操作实际从 `in_progress`/`reviewing` 命中重置的任务；显式捕获 `SessionCancelledError` 走取消分支。

### P0-11 · `GET /api/sessions/[id]` 5 分钟卡死重置不检查活跃锁，且心跳在审查前过早停止
- **位置**：`src/app/api/sessions/[id]/route.ts:44-82`、`src/lib/execution/u14-pipeline.ts:443-453, 518-531`
- **触发链路**：心跳在 `executeTaskBatch` 结束后即销毁，随后的顺序 `verifyTaskProof`（单条验收命令最长允许 10 分钟）无心跳；前端轮询 `GET /api/sessions/[id]` 不检查 `isSessionLocked`/`isSessionRunning`，满 5 分钟即把正在验收的 `reviewing`/`in_progress` 任务重置回 `pending`，令刚通过 Proof 的条件写 `count === 0` 静默丢弃（且 `in_progress` 分支未按 `updateMany.count` 改写响应）。
- **修复**：`GET` 仅在 `!isSessionLocked(id) && !isSessionRunning(id)` 时做 5 分钟卡死重置并按 `count > 0` 改写响应；将心跳延长至审查结束。

### P0-12 · SSE `cancel()` 永久轮询泄漏 + `reviewResult` 丢失 `sessionId` 致审查进程不可停止
- **位置**：`src/app/api/sessions/[id]/events/route.ts:52-164`、`src/lib/services/review.ts:45-114, 183`、`src/lib/services/chat-router.ts:489`
- **触发链路**：`events/route.ts:161` 的 `cancel()` 为空实现，消费端取消流而未触发 `abort` 时 500ms Prisma 轮询与总线监听永久泄漏；直接对话/讨论调 `reviewResult` 时 `retryContext?.chatSessionId` 为 `undefined` 且沿用 15 分钟超时，导致审查进程 `ownerSessionId=null` 无法被 Stop/Delete 杀掉（另 `delegateToAgent:183` 重试后仍发旧 `result`）。
- **修复**：将 `cleanup` 提至 `start` 外并在 `cancel()` 调用、注销 `abort` 监听；`reviewResult` 传 `retryContext?.chatSessionId ?? sessionId` 与 `TIMEOUT.MONITORING`，补取消检查并返回最终结果。

---

## 2. P1 — 高危（共 13 项）

- **P1-1 · 无围栏嵌套 JSON 击穿 `extractBlockedReasons` / `schema-validator` / `reviewResult`**（`task-proof.ts:116-120`、`schema-validator.ts:60-78`、`review.ts:66-68`）：`lastIndexOf('{')` 遇到含 `blocked_targets: [{...}]` 的裸 JSON 截断失效，自报阻塞任务静默过 Proof；统一改用 `src/lib/contracts/json-extract.ts` 配平提取器。
- **P1-2 · `task-proof.ts` 验收超时被孙进程管道永久挂起；`preflight-verify.ts` 超时漏杀孙进程树**（`task-proof.ts:234-270`、`preflight-verify.ts:84-90`）：超时需先 `taskkill /T /F` 再补 `terminateProcessTree`、销毁 stdio 并设强制结算兜底；`preflight-verify` 改 `spawn` + 整树终止。
- **P1-3 · `AcpAdapter` 生命周期、重试与模式降级四连坑**（`acp-adapter.ts:74-93, 205-343, 418-514`、`acp-support.ts:106-132`）：`close()` 对活进程 fire-and-forget `killEntry`；重试循环不检外部关闭态可死灰复燃；`send()` 抹除预存 `exitError`、`session/resume` 无 `session/new` 回退、重试拼接两次半截文本；`applyMode`/`applyModel` 无超时且吞掉 `setMode` 失败（Codex `default` 模式退回自动写入）。
- **P1-4 · 进程级单例未统一挂 `globalThis` + `cleanupIdle` 误杀活跃 ACP 进程 + `/events?live=1` 终态竞态**（`process-registry.ts:67-78, 151, 558-582`、`session-event-bus.ts:71-78`、`session-runner.ts:39-141`、`session-lock.ts:39`、`cancellation.ts:13`）：`requestIdToKey`/`activeRuns`/`sessionMutexes`/`controls`/`deletingSessions` 均未挂 `globalThis`（`sessionEventBus` 仅非生产挂）；外部 ACP 硬编码 `state:'idle'` 且 `MAX_PROCESSES` 溢出不避开忙碌任务；`redo` 未经 `startSessionRun`。
- **P1-5 · Windows 中文编码、环境变量大小写重名与 `shadow-git` 中毒**（`process-tree.ts:11-24`、`child-env.ts:38-53`、`shadow-git.ts:40-184`）：`listWindowsProcesses()` CP936/GBK 乱码致中文路径匹配失效；`buildSanitizedChildEnv` 在 `win32` 未按大小写无关覆盖 `Temp`/`TEMP`；`shadow-git` 缺 `-c core.quotepath=false` 且半途 init 失败永久 `bad revision 'HEAD'`。
- **P1-6 · U14 Git 隔离、提交、清理与落盘 4 处边界缺陷**（`workspace.ts:177-193, 380-538`、`lifecycle.ts:129-265`）：`quarantineUndeclared` 查 `HEAD` 不查 `baseSha` 致 Agent 自提交绕过隔离；`commitTaskChanges` 遇 `AD`/`MM` 或空嵌套 `.git` 报 `nothing to commit` 崩溃、merge 提交绕过 squash、detached HEAD 悬空提交；`destroyTaskWorkspace` Step 1 抹除 `evacuatedPaths` 致腾退目录泄漏；`workspace.ts:atomicWriteJson` 缺随机后缀与 Windows `renameSync` 重试。
- **P1-7 · `node-modules.ts` 复用顺序反转与半成品残留**（`src/lib/u14/node-modules.ts:37-108`）：正序遍历 `dependencyTaskIds` 致最老祖先覆盖最新依赖；复制失败不删半成品 `dest`；剥离全部 symlink/junction 破坏 pnpm/workspace 及 POSIX `.bin`。
- **P1-8 · 同因止损跨 `redo` 未清零 & `redo` 在 CAS 前先删工作树/覆写契约**（`proof-fingerprint.ts:130-155`、`redo/route.ts:206-362`）：Redo 后首次失败 0 次纠偏被秒杀；CAS 失败致磁盘契约与 DB 哈希失配（`CONTRACT_TAMPERED`）。
- **P1-9 · `handleArchitectPlan` 修复轮把坏/被拒 JSON 写入 `architecture.md` & 围栏解析缺陷**（`architect-plan.ts:103-128`、`architect-plan-prompts.ts:49-96, 226-260`）：B3 首次已复现修复轮把坏 JSON 围栏写进 `architecture.md`；带属性围栏与 4 反引号破坏配对；`{"tasks":[]}` API 示例可被误当 `plan.json`。
- **P1-10 · `plan-satisfiability.ts` 全局 Vite 误杀后端 `npm run build` & `file-scopes.ts` 路径穿越**（`plan-satisfiability.ts:9, 105, 150-162`、`file-scopes.ts:11-59`、`plan-compiler.ts:360-407`）：全栈 TS 后端 `cwd="backend"` 被逼声明 `backend/index.html`；`PYTHON_TEST_RE` 漏 `*_test.py` 且放行 `conftest.py`；`scopeContainsPath("tests/**", "tests/../src/secret.ts")` 返回 `true`；`declaredFiles`/`deliverables[].path` 未检 `..`/绝对路径。
- **P1-11 · 路由与对齐控制流多处矛盾**（`chat-router.ts:132-273`、`explicit-intent.ts:38-118`、`plan-protocol.ts:55-82`、`execution-entry.ts:227-267`、`architect-plan.ts:268-308`）：显式执行意图排在 `idleExecuteGate` 后反向撤销门禁，且仅查 `pendingTasks > 0` 漏掉 0 pending + 瞬时失败续跑；确认短语与 `isExplicitPlanApproval` 不一致（缺半角 `!` / `确认无误` 等）引发确认死循环；`isCreateAgentIntent` 全阶段运行劫持“添加角色权限管理”；空目标 `delegate`/`discuss` 静默丢消息；重规划未清旧未批准任务；0 任务回退规划后未 `return` 直接自动执行。
- **P1-12 · `callDecisionLLM` 忽略取消信号与非 `sk-` Key 泄漏、`withTimeout` 竞态与 `callLLMForAnalysis` 吞错**（`decision-llm.ts:44-144`、`timeout.ts:70-116`、`llm-gateway.ts:79-118`）：快通道不监听会话取消信号、只打码 `sk-*` 致其他格式 Key 入 `decisionTrace`；`withTimeout` 未在 `finally` 等待 `onTimeout` 且早退不调 `iterator.return()`；`callLLMForAnalysis` 把 `error` chunk 当正文。
- **P1-13 · `mcp-server`/`db.ts` 缺 `PRAGMA busy_timeout` 致 `SQLITE_BUSY` & `reconcileU14Workspaces` 单条 `P2025` 中断全站恢复**（`src/mcp-server/index.ts:10-20`、`src/lib/db.ts:10-14`、`src/lib/u14/reconcile.ts:62-225`）：另 `mcp-server:20` 无用 `realpathSync` 崩启动；Accept 恢复漏 `cherry-pick --abort`；`activeBatch` 恢复漏清 `cliSessionId`/`taskBaseShas`。

---

## 3. P2 — 中危（共 5 项）

- **P2-1 · Session API 入参校验缺口**：`permission/route.ts` 非法 `behavior` 静默按拒绝消费 `requestId`；`chat`/`sessions`/`sessions/[id]` 缺 JSON `try/catch`、字段类型校验与 `hasLoneSurrogates`；拿锁期间客户端断连 `AbortError` 报 500。
- **P2-2 · MCP 文件工具与路径校验边界**：`read_artifact` 未调 `isSensitivePath` 且无文件大小上限；`list_files` 无上限递归 `node_modules`/`.git`；`path-safety.ts:isWithin` 与 `u14/paths.ts:isWithin` 在 Windows 盘符根（`D:\`）或大小写不同时误判；`task-proof.ts` 未防中间目录 symlink/junction。
- **P2-3 · 调度与上下文边界**：`scheduler.ts:enforceFileOverlap` 未先拓扑排序且未归一化大小写/`./`；`agent-executor.ts` 同 Agent 并行早退误置 `idle`、预发送抛错漏 `adapter.close()`；`dependency-budget.ts` 极多依赖时清空全部依赖且 `slice` 切碎 emoji 代理对；`plan-protocol.ts:isCodeTask` `$` 锚点漏判描述中的代码文件名。
- **P2-4 · 宿主隔离与关机残留**：`acp-agents.ts:248-249` Claude `baseUrl` 绕过 `assertSafeBaseUrl`；OpenCode 隔离未清宿主 `OPENCODE_CONFIG*`；`opencode/models` / `detect-platform` / `cli-detect` 未走 `buildSanitizedChildEnv`；`gracefulShutdown` 在 Windows 遗留孤儿进程。
- **P2-5 · 预算/恢复/内存边界**：`task-review-stage.ts:494` 完成归零 `correctionCount` 使 2B 上游预算检查成死代码；`u14-pipeline.ts` 跨轮瞬时恢复不校工作树可用性仍写 `incremental`；`ensureSessionWorkspace` 半途崩溃锁死初始化；`event-log.ts` 删除会话未清内存 Map/Set 且 `loadInitialSeq` 失败未设 `poisoned`。

---

## 4. 分批修复落盘清单（30/30 已清零）

| 批次 | 提交 | 覆盖范围 | 核心交付与锁定测试 |
|---|---|---|---|
| **Batch A（安全、崩溃、Windows 进程与命令止血）** | `76a38fe` | P0-1, P0-2, P0-3（方案 2：`tsx` 进依赖 + `node` 直启）, P0-4, P0-5, P0-6, P0-12 | 消除服务崩溃、Stop 128 永久死锁、MCP 启动失败、带引号验收命令损坏、子目录敏感文件与只读越权、SSE 轮询泄漏（`tests/chassis-batch-a.test.ts`） |
| **Batch B（U14 事务、回退与状态机闭环）** | `63bb917` | P0-7, P0-8, P0-9, P0-10, P0-11, P1-6, P1-7, P1-8, P1-13 | 封死废弃提交 Accept、合并覆写、审查期 Stop 误毁、5 分钟丢 Proof、多级 Redo 卡死、腾退目录与 `node_modules` 边界（`tests/chassis-batch-b.test.ts`） |
| **Batch C（解析、路由、单例、超时与 P2 边界）** | `b4d15e1` | P1-1 ~ P1-5, P1-9 ~ P1-12, P2-1 ~ P2-5 | 封死嵌套 JSON 阻塞漏报、确认死循环、非 `sk-` Key 泄漏、中文编码与跨模块单例分裂（`tests/chassis-batch-c.test.ts`） |
