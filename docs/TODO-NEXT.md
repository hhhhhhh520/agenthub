# AgentHub 下一阶段 TODO（2026-12-07）

> 状态：**PR #2 已于 2026-12-27 合入主线 `master`（`97a3f0c`），主线 CI 全绿；Phase 2.7 U14 默认开启、Phase 2.8 ACP 三助手唯一接法、Phase 2.9/2.10、30 项底盘审查清零（`76a38fe`/`63bb917`/`b4d15e1`）、交付质量三件套（`44326c4`）、运行记录/记忆抽屉（`49f3c0c`/`dce8149`）、一键拓扑 `Accept All` / `Mid-flight Steer`（`33881c3`）、B4-Go 全 OpenCode Go 全栈 100% 全绿实证（`6dd38e8`）、小团队三件套（`7c6fffa`）、任务 DAG + Quiet Studio P0/P1 全站升级（`b1bd0ed`/`422c5e6`）、Windows 一键启停与桌面图标（`4a955e1`/`0f87b02`）、日常桌面体验调优（`1f8b26a`）、6 项主流程漏洞修复（`2d0222f`）、[2026-12-27 跨层接缝审计](reports/2026-12-27-cross-layer-seam-audit/README.md) 23/23 全量清零（`926f2ad..0f87b02`）、[2026-12-28 首轮存量老库硬改造压测及全部 5 项缺口闭环](reports/2026-12-28-brownfield-interview-eval/README.md)（`8fba4e0`/`26f67f7`）、Phase 2.11 #1/#2/#3（`ebec634`/`86417c2`/`ababf67`，#4 已拍板搁置）、2026-12-29 运行统计重构/上半身瘦身/编排协议现代化（`bee18cc`/`ebbf585`/`d6de952`）及 [2026-12-29 HomeRail 6 包 Monorepo 实战验收与 4/4 缺口闭环](reports/2026-12-29-monorepo-homerail-eval/README.md) 均已落地；仍不宣称三平台混合或超大型存量库全自动交付** | 基线：**217 files (215 passed / 2 skipped) / 1,930 passed / 4 skipped**，`npm run build` ✓（31/31 路由）
>
> 接手顺序：先读 [`docs/START-HERE.md`](START-HERE.md) → [`docs/GLOSSARY.md`](GLOSSARY.md) → 本文件 → [`docs/FEATURE-TRUTH.md`](FEATURE-TRUTH.md) → [`docs/design/u14-isolated-workspace.md`](design/u14-isolated-workspace.md) → [`docs/design/legacy-inventory.md`](design/legacy-inventory.md) → `AGENTS.md` / `CLAUDE.md`。
>
> 红线：**U14 默认开启，`AGENTHUB_U14_ISOLATION=off` 是逃生门**；不启动 P2–P6 独立重构；不改 Prisma 字段/迁移，不改 `Message.rawContent`。

## 原则

- 先降“找路”成本，再降“改路”成本。
- 不做独立大重构；让 U14 成为执行层重构的载体。
- 每个阶段有 gate；不达标不进入下一阶段。

## Phase 0 — NOW（1–2 天，零运行风险）

### 0.1 入口文档

- [x] 写 `docs/START-HERE.md`
  - 5 分钟产品模型与调用链：浏览器 → chat route → chat-router → 决策 → 对齐 → 执行 → adapter → 审计
  - 12 个必读文件及阅读顺序
  - “改哪里”表：UI / 对齐 / 执行 / 审计 / adapter / MCP / analytics
  - 当前文档 vs 历史文档（PROGRESS、handoffs、roadmap、experiments 按需）
- [x] 写 `docs/GLOSSARY.md`
  - `phase / phaseStep / State / Action / Task.status / Member.status`
  - `decisionTrace / Task.trace / AgentProcessEvent`
  - `alignment / discussion / review / structured monitor / preflight / audit`
  - `correction / replan / redo`
  - `session / CLI session / member / agent`
- [x] 写 `tests/README.md`
  - 按 `core-flow / adapters / audit / ui / infra / experiments` 分组
  - 标明 `experiments/p5` 不在 `npm test` 内
- [x] 更新 `docs/README.md`：顶部指向 START-HERE / TODO-NEXT / Legacy Inventory / FEATURE-TRUTH / tests
- [x] 加一个简单的文档链接检查（`scripts/check-doc-links.mjs` + `npm run docs:check`）

**Gate**：找一个不了解项目的人或 AI，按文档 **2 小时内**画出完整调用链，并能回答“改 UI / 改审计 / 改 adapter 分别去哪”。

### 0.2 真相对齐

- [x] 逐条核对 README 的功能声明，标出证据（见 [`FEATURE-TRUTH.md`](FEATURE-TRUTH.md)）
- [x] Diff Accept/Reject：确认当前不会触发；README 已改为“Monaco Diff 预览”，Accept/Reject 标记为 U14
- [x] 真实 CLI stop：本地 3100 实测 `total=1 / exited=1 / unconfirmed=[]`；本次在 `tool_use` 前停止，验证退出确认，mid-tool 中断留给 U14 补测；记录见 FEATURE-TRUTH §2
- [x] schema 纠偏系统事件：实测近三次 golden path 为 6 / 8 / 6 条；决定文档化，不临时改执行层

**Gate**：README 不再包含“代码里没有、demo 里也没发生”的功能。

**Phase 0 结果（2026-11-17）**：

- 新增 `docs/START-HERE.md`、`docs/GLOSSARY.md`、`docs/FEATURE-TRUTH.md`、`tests/README.md`、`scripts/check-doc-links.mjs`。
- `npm run docs:check`：扫描 131 个 Markdown，145 个相对链接，**0 broken**。
- 修复 4 个历史坏链（archive/reference 相对路径、缺失的原始报告链接）。
- README 中“Diff（Accept/Reject）/ Monaco 编辑器”已修正；真实 stop 已实测。
- Fresh-agent 走读 Gate：**PASS**。按 START-HERE/GLOSSARY 能画出默认群聊完整链路并回答“改 UI / 审计 / adapter / MCP / analytics 去哪”；走读中发现的 10 处不准确（rawContent 例外、shadow-git 目录、process-registry 方法、/permission 顺序、create-agent/reviewResult 分支、correction 边界、空声明审计、transitionToExecution 分支、scheduler 职责、seq/落库措辞）已全部修正并复核。
- 未改运行时代码；`npm test` / `npm run build` 的代码基线仍是 162 files / 1687 passed / 3 skipped。

## Phase 1 — U14 设计（2–3 天，需要明确批准）

- [x] 写 `docs/design/u14-isolated-workspace.md`
- [x] 明确隔离单位：session / batch / task
- [x] 选型：git worktree 还是临时 clone；base commit 怎么选
- [x] **非 git 项目 fallback**：demo 目录可能不是 git repo，必须支持或明确报错
- [x] worktree 位置：不要在 `projectDir` 内被 shadow-git/审计扫到
- [x] `Task.workspacePath` 复用：不要删该字段，用它存 worktree 路径，避免 schema 迁移
- [x] Diff Accept/Reject：diff 怎么生成、怎么合并、冲突怎么处理
- [x] 任务级回滚：回滚边界、下游任务、已 accept 的任务
- [x] `cleanupUndeclared` 的 8 个旧测试不变量怎么迁进 U14
- [x] 旧 `workspace.ts` 为什么不能直接用：`process.cwd()` 整库复制 + mtime 审计
- [x] 失败 / 取消 / stop / session delete 的 worktree 清理
- [x] Windows 路径长度、CRLF、文件锁、`git worktree prune`
- [x] 验收标准：共享 `projectDir` 不被写；回滚可用；Diff Accept 真实触发；golden path 通过；analytics DFG/conformance 不变

**Gate**：用户确认设计后才进入 Phase 2。**不拍板就停在 Phase 1。**

**Phase 1 结果（2026-11-17）**：

- 设计文档：[`docs/design/u14-isolated-workspace.md`](design/u14-isolated-workspace.md)。
- 核心模型：**session 私有 git 仓库 + accepted 分支 + task worktree**；task 是执行隔离单位，batch 只保留审计分组。
- 任务基线 = `accepted` + 该任务的**依赖闭包**（没有 candidate 分支，避免无关未接受任务污染）。
- 选型：**临时副本 + 私有 git**（不用用户仓库 `git worktree` / clone）；非 git 项目同路径；不碰 `projectDir/.git`。
- 复用 `Task.workspacePath`；review 状态写 `Task.trace` 的 `review` 事件；**不改 schema**。
- Diff 由服务端从 task commit 生成；Accept 按文件写回 + 基线 hash 冲突检查 + `meta.operation` 崩溃日志；Reject/Rollback 失效下游。
- 按任务自身 `declaredFiles` 过滤；普通越界 `quarantineUndeclared`（移出 + 可恢复），敏感路径整批失败并保留证据。
- `node_modules` 默认 per-task 复制；`executeTaskBatch` 增加 `workDirByTaskId`；同批默认并行上限 3。
- 待拍板事项：direct/private 是否纳入、`node_modules` 策略、已 accept rollback 是否 v1；flag 默认值已定为 `on`（2026-11-26）。

## Phase 2 — U14 实施（进行中：核心已实现，验收未全部完成）

### 2.1 先写特征测试（P2 的前提）

- [x] 新增执行层特征测试 `tests/execution-extraction.test.ts`（sendEvent / updateMany / message.create / cliSessionId invalidate 计数与类型分布）
- [x] 新增 U14 纯函数测试 `tests/u14-review.test.ts`、`tests/u14-execute-task-batch.test.ts`、`tests/u14-workspace.test.ts`
- [ ] 补齐固定会话完整的 `sendEvent`、DB 写入顺序和状态转移记录。固定输入实跑已归档任务轨迹和决策记录，见 §2.6。
- [x] 已保存 analytics DFG 和 conformance 基线，见 §2.6。

### 2.2 顺带做 P2（只抽叶子步骤）

- [x] 拆 `src/lib/execution/pipeline.ts`：`handleExecution` 编排
- [x] 拆 `audit.ts`：`auditBatchChanges` / `auditChangedFiles` / `cleanupUndeclared` / `failBatchForAudit`
- [x] 拆 `quality-gates.ts`：schema → structured monitor → review → preflight
- [x] 拆 `trace.ts`：task trace / review 事件 / decision trace 写入
- [x] 保留 `handleExecution` facade；不重排事件
- [x] 每拆一步，跑特征测试对比

### 2.3 隔离实现

- [x] temp copy + 私有 git + accepted 分支 + task dependency closure helper
- [x] `executeTaskBatch` 增加 `workDirByTaskId`；adapter/MCP 按 task workDir
- [x] adapter 的 `workDir` 指向 task worktree；MCP root 同步
- [x] audit 读取 task commit diff；`shadow-git` 仅 legacy/flag off
- [x] `Task.workspacePath` 写入实际路径；失效 fail closed
- [x] 非 git 项目同路径（私有 git）；git 不可用 fail closed
- [x] `node_modules` per-task 复制（默认）或 none；不做 junction
- [x] `AGENTHUB_MAX_PARALLEL_TASKS`（默认 3）semaphore 已实现（`workspace-config.ts` + `agent-executor.ts` 并发池 + `u14-pipeline.ts` worktree 批次窗口）
- [x] direct/private 空 `projectDir` 改 scratch，不回落 `process.cwd()`

### 2.4 Diff Accept / Reject + 回滚

- [x] 服务端生成 task diff（不依赖 Agent 输出 `artifact:diff`）
- [x] `GET /api/sessions/[id]/tasks/[taskId]/diff`
- [x] `POST .../accept` 应用变更（基线 hash 冲突检查 + 备份 + `meta.operation`）
- [x] `POST .../reject` 丢弃变更、物理失效下游 worktree/branch、写 reject 操作日志
- [x] `POST .../rollback` 回滚已 accept 任务（cascade + 全量预检/备份 + 操作日志）
- [x] UI：TaskCard review badge + TaskDiffDialog + Accept/Reject/Rollback 接线
- [x] 已接入“补声明并重做”。任务因 `no_declared_files` 无法合入时，可在 Diff 对话框中补填文件后重做。
- [x] `accept all` 便捷入口（按拓扑序一键合入 + 可选独立 Git 分支提交与 Proof 验收摘要 PR：`GET/POST /api/sessions/[id]/tasks/accept-all` + `AcceptAllDialog`）
- [x] 冲突检测与提示
- [x] 任务级回滚：单任务 / 下游任务 / 已 accept 保护
- [x] 已 accept 的任务不被误回滚

### 2.5 边界与清理

- [x] stop / cancel：杀 CLI + 清 worktree；accepted 不变
- [x] session delete：清所有 worktree / 会话仓库 / 每任务 node_modules
- [x] 启动 reconcile：清 orphan workspace + activeBatch 残留 worktree + operation 恢复（Accept 新增文件回退、Reject 根任务+后代重放、applied 前滚全部受影响任务）
- [x] Accept/Rollback 崩溃：按 `meta.operation` stage 恢复备份 + accepted（journal 不再被 stale meta 覆盖；rollback applied stage 顺序修正）
- [x] Accept 二进制字节保真（`gitBuffer`）；任务 Diff 基于 baseSha（`git diff -z --no-renames` + untracked），覆盖暂存/删除/重命名两端，并保留 Git 原始大小写
- [x] 回滚级联：反向应用全部已合入后代文件；预检按最终 accepted 状态；后代状态不再用旧 trace 覆盖 rolled_back
- [x] Reject 失效完整依赖链（BFS 传递后代）
- [x] 工作树依赖闭包 + 按依赖边拓扑排序 + 跳过已 Accept 依赖
- [x] 隔离助手处理已暂存编辑、已删除和大小写混合的 tracked 文件（`git checkout HEAD --`）
- [x] 恢复一致性：prepared Rollback 恢复操作前备份（不回放 targetRevs）；Reject/Accept/Rollback 恢复均清理 worktree + workspacePath + 后代失效
- [x] Windows 文件锁重试（Accept 写/删遇 EBUSY/EPERM/EACCES 按 100/300/900ms 重试 3 次，耗尽返回 409 `ACCEPT_FILE_LOCKED`；路径/CRLF/symlink 已有测试）
- [x] `git worktree remove` + symlink 删除护栏
- [x] 敏感证据目录权限收紧（`backups/evidence` 与子目录 `0o700`，文件 `0o600`；无 POSIX mode 的平台 best effort）
- [x] `cleanupUndeclared` 不变量迁移为 `quarantineUndeclared` 测试

### 2.6 验收

- [x] 3 次 golden path 全过（**固定输入 Run6/7/8 三次 `VERIFY_RESULT: PASS`；隔离/审查/回滚/analytics 一致**；见 [验收报告](reports/2026-11-20-u14-fixed-input-acceptance/README.md)）
- [x] 共享 `projectDir` 在 Accept 前完全不变（真实 CLI：执行后仍只有 baseline README；快照 diff 为空）
- [x] Reject 后项目目录无变化（真实 CLI：styles.css rejected，项目 diff 为空）
- [x] 回滚后任务/下游状态正确（app/index 回滚；index 回滚后 app blocked；最终项目回 baseline）
- [x] 无文件任务不阻塞下游，且无需手工 Accept（`not_applicable` + 跳过 ancestor/empty dependency commit；`4c5a14f`）
- [x] Accept 检查完整依赖图，不能绕过无文件任务后面的待合入代码依赖（`e57006f`）
- [x] 系统验证失败必须阻止会话 done（验证任务 failed、发 `system_verification_failed`、不调用 `transitionPhase(done)`；`4c5a14f`）
- [x] 验证门读取明确最终结论；单项通过不能掩盖最终失败（`e57006f`）
- [x] 验证失败 redo 清理旧 worktree，系统验证任务卡开放重做（`e57006f`）
- [x] 系统验证任务按稳定 `verify-` ID 识别；描述被 redo 编辑后仍能拦截失败（`6e16840`）
- [x] 最终结论接受「验证通过 / 全部通过」，最终失败仍优先（`6e16840`）
- [x] 工作树目录已删但分支残留时，redo 清理先 prune 再删分支（`6e16840`）
- [x] analytics DFG/conformance 基线已保存（state sequence/conformance 与 U13 一致；边权受本次重试影响，不能直接比计数）
- [x] `npm test` / `npm run build` / UI 3100 检查（UI 截图已存档；发现系统验证任务 no-file pending 显示缺口）
- [x] 更新 README / docs 索引 / `legacy-inventory`（U14 现状与默认 on 已同步）
- [x] 提交并推送（已推送至 `origin/feature/acp-agent-transport`）

**Phase 2 当前结果（2026-11-19）**：

- 实现：`src/lib/u14/`（workspace / review / actions / reconcile）、`src/lib/execution/`（audit / trace / quality-gates / pipeline / u14-pipeline）、4 个任务审查 API、`TaskDiffDialog`；`executeTaskBatch` 支持 `workDirByTaskId`。
- 行为：flag on 时任务在私有 git worktree 执行，`projectDir` 只在 Accept 写入；任务级 Diff / Accept / Reject / Rollback，操作日志绑定 `projectDir`，启动恢复负责 prepared/applied 收尾。
- 已完成的硬化：暂存/删除/重命名/大小写 Diff、二进制字节保真、依赖拓扑、级联回滚状态、operation 崩溃恢复、项目绑定、目录 PUT 锁、缩短目录识别、未完成 operation 阻止续跑/redo/删除。DELETE 在停止前与等锁后各检查一次未完成 operation，且该保护不依赖 U14 开关；删除期间持有会话锁并让 accept/reject/rollback 直接返回 `SESSION_DELETING`，排队请求拿锁后再复查一次，在附件清理前完成最后一次保护检查；启动恢复不依赖 U14 开关，关闭后仍能收尾已有日志；`removeSessionWorkspace` 自身拒绝删除带日志的工作区，关闭开关后仍会清理无日志旧工作区；启动扫描隔离单条 `lstat` 失败，且不可读 `meta.json` 的工作区一律保留、等待下次启动重试。
- 真实 CLI 机制链路（2026-11-19）：3 个代码任务 + 系统验证任务真实完成；Accept 前项目仅 baseline；Accept index 写回、Reject styles 不变、Accept app 写回；Rollback app/index 全部恢复 baseline；UI 标签与 review 一致。**但系统验证任务结论为“未通过”**（index 未引用 CSS/JS、选择器不匹配），U14 仍把任务标 completed；功能 golden path 未通过。报告：[`reports/2026-11-19-u14-golden-path/README.md`](reports/2026-11-19-u14-golden-path/README.md)。
- U14 开启时的历史基线为 **188 files / 1774 passed / 5 skipped**，构建通过，Run8 已保存界面截图。当前基线见本文开头。
- 后续修复：`4c5a14f` 无文件任务改 `not_applicable` 并跳过 ancestor/empty dependency commit；系统验证失败把验证任务标 failed、阻止 done。`e57006f` Accept 检查传递文件依赖；验证门读取最终结论；redo 清理旧 worktree 并开放失败系统任务重做。`6e16840` 改用稳定 `verify-` ID 识别验证任务、接受合法「验证通过」结论、清理只有分支残留的旧工作树。收尾批次已实现 `VERIFY_RESULT` 行尾标记、U14/legacy 共用完成门禁、redo 目录+注册项+分支三段清理、质量门 parity（structured correction / LLM review / preflight / 纠偏重试 / `start` trace）。
- 补声明并重做、分支推送和并行上限已完成，分别见 §2.4、§2.6 和 §2.9。旧 UI 验收项为工作状态圆点、会话切换的迟到回调与私聊 Agent 选择。
- 已知结构风险：U14 现在默认开启；固定输入真实 CLI 3/3 PASS，但真实使用仍需观察 worktree 复制/清理与文件锁；出问题用 `AGENTHUB_U14_ISOLATION=off` 回退，不要删隔离代码。

## Phase 2.7 — U14 收尾批次（固定输入真实 CLI 3/3 PASS；已默认开启）

> 状态：**代码已实现，确定性 parity harness 已通过；固定输入 Run6/7/8 三次真实 CLI 全部 `VERIFY_RESULT: PASS`**。隔离、Accept/Reject/Rollback、验证门、analytics 状态序列一致；跨 Agent 接口通过依赖链读取实际 id/class，以及验证失败上游纠偏兜底。2026-11-26 用户决定默认开启，`AGENTHUB_U14_ISOLATION=off` 保留为逃生门。
>
> 基线：`188 files / 1774 passed / 5 skipped`；`npm run build` ✓；确定性 harness 见 `tests/quality-gate-parity.test.ts`、`tests/u14-correction-retry.test.ts`、`tests/legacy-verification-gate.test.ts`、`tests/u14-workspace.test.ts`；真实验收见 [`reports/2026-11-20-u14-fixed-input-acceptance`](reports/2026-11-20-u14-fixed-input-acceptance/README.md)。

### 2.7.1 验证结果字段

- [x] 验证任务结果的**最后一个非空行**必须是 `VERIFY_RESULT: PASS` 或 `VERIFY_RESULT: FAIL`。
- [x] 同值重复取最后一个；冲突、缺失、格式错误一律 `FAIL`。
- [x] 正文描述、单项结论不参与判定。
- [x] 提示模板与 U14 / legacy 两条门禁共用同一常量和解析函数（`src/lib/execution/verification.ts`、`src/lib/services/alignment.ts`）。
- [x] 写入 `verification` trace：判定状态、原始标记、摘要（`src/lib/execution/verification-gate.ts`）。
- [x] 历史已结束会话按原记录展示，不重算。

### 2.7.2 完成门禁

- [x] U14 与 legacy 共用同一完成门禁；接受 flag off 的行为变化。
- [x] 新验证或恢复执行时，缺少合法 `PASS` 标记就阻止进入 `done`。

### 2.7.3 Preflight

- [x] U14 在**任务 worktree** 内执行 preflight，继续由 `EXPERIMENT_PREFLIGHT_VERIFY=on` 控制。
- [x] 触发纠偏的尝试先重做；只有通过质量门的那次产出进入 preflight。
- [x] legacy 继续使用自己的项目目录。

### 2.7.4 Redo 清理

- [x] 清理成功 = 工作树目录不存在 + Git worktree 注册项不存在 + `task/<id>` 分支不存在。
- [x] 任一项未确认或清理失败：返回 `409 WORKSPACE_CLEANUP_FAILED`，保留任务状态和 `workspacePath`，不重置、不启动执行。
- [x] 清理成功后才置 pending、清 `workspacePath`、启动执行。

### 2.7.5 质量门 parity

- [x] U14 与 legacy 统一顺序：schema → structured monitor → structured correction / LLM review → preflight（`runCompletionQualityGates`）。
- [x] 纠偏：重置任务、invalidate CLI session、删除旧 worktree、从 accepted + 依赖闭包重建，最多 3 次（2026-12-25 Phase 2.10 起改为：常规 Proof 失败保留 worktree/会话做增量修复；仅 audit 越界/未知 diff 或上游回退走重建；同因两连击止损为 failed）。
- [x] 补齐 U14 `start` trace，保证 gate 事件序列可对齐。
- [x] 确定性 parity harness 通过，覆盖验证标记、redo 清理、gate 顺序和 U14 纠偏事务。

### 2.7.6 三次真实 CLI 验收

> 2026-11-20 固定输入 Run6/7/8：三次全新 DB + 全新项目，3 个代码任务 + 验证任务，原生依赖链 `index → styles → app → verify`；三次均 `VERIFY_RESULT: PASS`，回合前 `phase=done`，Accept index / Reject app / Accept styles / Rollback styles / Rollback index 全部 200，执行后 Accept 前项目不变，最终回 baseline；analytics 规范化状态序列均为 `idle → align_pm → align_arch → exec → done`。证据见 [`reports/2026-11-20-u14-fixed-input-acceptance`](reports/2026-11-20-u14-fixed-input-acceptance/README.md)。
>
> 修复前的 Run1–3 为 0/3（跨 Agent id/class 漂移），保留在 [`reports/2026-11-19-u14-closeout`](reports/2026-11-19-u14-closeout/README.md) 作为失败记录。

- [x] 每次全新 DB + 全新项目，固定输入和运行配置。
- [x] 保留原生任务图，以及三份目录快照：执行前、执行后且 Accept 前、最终回滚后。
- [x] Accept 和 Reject 分别记录项目差异。
- [x] 每次都必须满足：3 个代码任务 + 验证任务完成、`VERIFY_RESULT: PASS`、Accept 前项目不变、Accept/Reject/Rollback 语义正确、UI/任务状态一致、质量门事件符合开关、analytics 规范化状态序列与 conformance 基线一致。

### 2.7.7 交付门

- [x] 代码、定向/全量测试、build、docs:check 全过；parity harness 通过；三次真实 CLI 全部满足上述条件。
- [x] **`AGENTHUB_U14_ISOLATION` 默认改为 `on`（2026-11-26 用户决定）；`off` 保留为逃生门。**

## Phase 2.8 — ACP 三助手统一接入（唯一接法）

> 状态：**OpenCode / Claude Code / Codex 已用同一 ACP v1 接法接入主流程，旧 Claude/OpenCode CLI adapter 已删除**。普通/U14 混合、逐次确认、真实失败/重做、停止收尾、刷新恢复、中文+空格路径、角色改名、三助手讨论、供应商路由、Claude 工具白名单、OpenCode 真 system prompt、安全重试均通过；U14 固定输入已 3/3 PASS。Codex 任意工具白名单按用户决定采用 **C：接受差异，仅文档记录**——`Agent.tools` 对 Codex 是策略级提示，不是安全边界。证据见 [`reports/2026-11-22-acp-three-agent-acceptance`](reports/2026-11-22-acp-three-agent-acceptance/README.md)。

- [x] SDK 作为项目依赖；两个转接包与缓存放 D 盘，AgentHub 启动不联网下载。
- [x] 公共 ACP 客户端 + 三家启动/能力差异；只调用已声明能力。
- [x] 外部进程注册到 ProcessRegistry：会话归属、`session/cancel`、权限 requestId、stop/delete 复用现有入口。
- [x] 任务级恢复标识 `acp:v1:<platform>:<cwdScope>:<sessionId>`；旧标识双向兼容。
- [x] 三助手混合任务（普通 + U14）与 Claude 允许/拒绝/停止实测。
- [x] 群聊讨论入口传入 workDir；讨论 prompt 携带本轮 topic。
- [x] ACP `max_tokens` / `max_turn_requests` / `refusal` 不再当成功，半截内容不会保存为 completed。
- [x] 未确认的停止记录保留在 ProcessRegistry，二次 stop 可重试进程树确认。
- [x] 已取消会话在 spawn 前 fail-fast；登记失败（取消竞态）收养为 external entry 后再终止：Windows 检查 taskkill 退出码，失败保留 unconfirmed，Stop 可重试。
- [x] OpenCode/Codex 逐次写入确认：OpenCode 用 `OPENCODE_CONFIG_CONTENT` 注入 permission ask；Codex 默认模式改 `read-only`；真实探针均收到 `permission_request`，允许后才写入。
- [x] Claude 供应商路由/工具白名单/MDS 隔离：`_meta.claudeCode.options.settings/tools/disallowedTools`；真实本地端点探针命中，Write 白名单外未落盘。
- [x] OpenCode 供应商路由 + 真 system prompt：inline provider 配置 + primary agent `system/default_agent`，session 创建/恢复后 `set_mode`；真实本地端点探针命中。
- [x] Codex 常见工具策略：`CODEX_CONFIG` 关闭 shell/web；Read/搜索保留 shell，任意内置工具子集仍不等价。
- [x] 后台 default 权限自动拒绝 ask；initialize/session/new/prompt 在 tool call 前最多重试 2 次，出现副作用后不重放。
- [x] 真实失败（进程提前退出）与重做逐助手实测：2026-11-24 三家杀掉 ACP 子进程 → 任务 failed → 真实 redo 路由 200 → completed，文件内容正确。
- [x] 关页面后重新打开并选择会话，可恢复失败事件、完成结果与任务卡（选中态不自动恢复）。
- [x] 中文 + 空格项目路径、中文文件名：三家真实任务通过（OpenCode 使用 `opencode-go/hungerg-free`）。
- [x] 角色改名：三家通过真实 Agent PUT 路由失效旧会话，下一轮使用新名字。
- [x] U14 混合任务三次：Run11 / Run24 / Run25 均 `VERIFY_RESULT: PASS`，Accept/Reject/Accept/Rollback/Rollback 全 200，最终 baseline。
- [x] U14 cleanup：严格清理结果作为权威；删除前按 worktree/task ID 清后台残留；ACP close 清理根进程退出后的 Windows 后代进程。
- [x] Codex 任意内置工具白名单：用户 2026-11-25 决定采用 **C（接受差异，仅文档记录）**。`CODEX_CONFIG` 只强制 shell/web 开关；`apply_patch` 无法彻底关闭，Read/搜索依赖 shell，任意子集不作为安全边界。预设组合可用，严格工具限制请选 Claude/OpenCode；受管 MCP 工具层（B）未实施。
- [x] ACP-only 收口：删除 `ClaudeCodeAdapter` / `OpenCodeAdapter`、`AgentTransport` 与 `AGENTHUB_AGENT_TRANSPORT`；`createAdapter()` 固定返回 `AcpAdapter`；共享 `opencode-config.ts` 保留 provider/owner 辅助。

**门**：Codex 工具白名单差异已按 C 接受，ACP 已是唯一接法；仍不宣称“三家工具限制完全等价”。U14 已默认开启，保留 `off` 逃生门。

## Phase 2.9 — 任务执行可信化（P0，已完成）

> 背景：2026-11-26 三模型自主复刻评测失败在编排与恢复层，未进入编码（见 [`reports/2026-11-26-three-model-autonomous-eval`](reports/2026-11-26-three-model-autonomous-eval/README.md)）。设计见 [`design/task-execution-contract.md`](design/task-execution-contract.md)，复跑证据见 [`reports/2026-12-06-phase29-three-model-eval`](reports/2026-12-06-phase29-three-model-eval/README.md)。

- [x] **TaskContract + Plan Compiler**：新增 `src/lib/contracts/task-contract.ts`、`src/lib/services/plan-compiler.ts`；校验需求覆盖、能力匹配、文件重叠、验收命令、技术栈一致。删除 `alignment.ts` 中 `parseJSON` 失败后调用 `decomposeTasks(originalRequest, 角色名)` 的有损回退，改为同一架构师带完整上下文做 JSON repair，仍失败则 `PLAN_INVALID`。
- [x] **Proof of Done**：新增 `src/lib/services/task-proof.ts`；`in_progress → reviewing → completed`，proof 全绿才 completed；检查交付文件存在、`mustChange` 真实变化、`blocked_reason` 为空、schema、验收命令退出码、文件边界。空 diff 改三态 `audit_unavailable / no_change / changed`。
- [x] **Resource Ownership**：新增 `src/lib/u14/lifecycle.ts` 统一清理；先杀 task 级进程（含 Claude 编码路径匹配）再删 worktree，受限缓存子目录支持同卷腾退 `cleanup-pending/`；`actions.ts`、纠偏、redo、reconcile、session delete、启动恢复全部走同一入口；清理失败进入 `cleanup_pending`，不把内容任务标 failed。
- [x] **能力调度**：派发前校验 `contract.capabilities.requiredTools ⊆ agent.allowedTools`；只读角色不得接写文件任务；文档角色由具备 `Write/Edit` 的角色落盘。
- [x] **回归测试**：`tests/task-contract.test.ts`、`tests/task-proof.test.ts`、`tests/u14-cleanup.test.ts`、`tests/chat-router.test.ts` 全绿（含静态架构守卫禁止外部直调 `removeTaskWorktree*`）。
- [x] **重跑评测**：同一份 `EVAL_SPEC.md`，计划含 FastAPI 后端、React 前端、Codex 任务；只读角色 0 写任务；5/5 实现任务经 `reviewing → completed` 落盘 `proof.json`（31 项 `pytest`、7 个 `vitest` 文件、`vite build` 退出码全 `0`），10+ 次工作树清理 0 `EPERM` 阻塞；`verify-*` 进一步拦截并行前后端 `CompareResponse` 字段偏差。

- [x] **定向跨栈验证回退（2026-12-07）**：`verify-*` 失败支持单行 `VERIFY_TARGETS` JSON 定向重置失配上游及下游闭包（无标记时回退全量上游）；`process-tree.ts` 增加 Windows PEB `CurrentDirectory` 孤儿进程清理；复验见 [`reports/2026-12-07-targeted-rollback-eval`](reports/2026-12-07-targeted-rollback-eval/README.md)。
- [x] **能力上限升级 2B / 2A / 2C（2026-12-12）**：
  - **2B**：非 `verify-*` 下游任务的跨任务 `blocked_reason` / `blocked_targets` 自动路由至 `resetUpstreamForBlockedTask`（定向重置失配上游 + 级联兄弟/下游，无上游归因时不盲退全量、受 `maxCorrections` 防死循环护栏约束）；
  - **2A**：`plan-compiler.ts` 增加 `MISSING_CROSS_STACK_CONTRACT` Schema-First 跨栈契约守卫；新增 `src/lib/execution/code-skeleton.ts` 自动从下游 worktree 抽取上游 FastAPI/Pydantic/TS/契约真实签名骨架注入 `<dependency>` 顶部；
  - **2C**：实现 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 3）双层并发闸门，新增 `SessionEventBus` + `SessionRunner` 将执行生命周期与单次 HTTP SSE 连接彻底解耦（`GET /api/sessions/[id]/events?live=1` 支持刷新/多标签页实时接管）。
- [x] **双平台预跑复验（2026-12-24）**：Codex 额度耗尽时改用 OpenCode `opencode/deepseek-v4.1-flash-free` + Claude Code 本地 Spark X2.6（`spark2_5`，`127.0.0.1:8012`）跑同一份 `EVAL_SPEC.md`：5/5 任务落盘 `proof.json`（`pytest` 60 passed、`vitest` 19 passed、`vite build` 36 modules，全部退出码 0），`VERIFY_RESULT: PASS → phase=done`，共享 `projectDir` 零污染；**2A 计划/结果层通过（骨架注入触发但依赖块被截断）、2C 并发 2 任务 + `?live=1` 接管 500 replay + 48 live 通过、2B 未自然触发**。暴露 P0 计划缺口（验收命令 `pytest`/`npm test` 未要求声明测试文件，任务 A 不可满足契约纠偏循环 4 次；人工补声明后才继续）与 P1（`redo` 传 `declaredFiles` 会重派生空 `acceptance.commands`、不可满足契约无快速失败）。报告：[`reports/2026-12-24-two-platform-prerun`](reports/2026-12-24-two-platform-prerun/README.md)。

**门**：单任务 `completed` 已具备 `TaskContract + Proof of Done` 磁盘证据，跨栈验证失败支持定向回退；**仍不宣称“可零人工介入自主完成大型复杂项目”或“三家工具限制完全等价”**。

## Phase 2.10 — 可信协作与契约修复（P0，Batch 1–3 + B1/B2 加固已落地；B3-Go 已到 done/Accept/独立测试/API 冒烟，UI 冒烟缺陷与业务型 2B 待闭环）

> 依据：[任务失败根因调研](reports/2026-12-25-why-tasks-fail-root-cause/README.md) 与 [主流多 Agent 差距调研](reports/2026-12-25-mainstream-multi-agent-gap/README.md)。结论：3 轮评测 20 次 Proof 失败约 75% 是 schema/契约/边界/跨任务协作问题而非业务代码错误；主因是"失忆式多角色交接 + 静态不可满足契约 + 推倒重写式纠偏"。先修这层，再谈平台化。

- [x] **共享事实源（协作协议）**：架构方案落盘 `<workspaceRoot>/contracts/<sessionId>/architecture.md`（不污染 `projectDir`），下游任务 prompt 注入该路径与 `docs/api-contract.md` 指针；依赖块改为**骨架优先完整保留 + 剩余额度均分给文字总结**（含骨架上限 12,000 字符，取消 4k/6.5k 整段截断）；预设角色 `prisma/seed.ts` 去掉写死 Node/Express/Prisma 与 TailwindCSS，并在 `buildAgentSystemPrompt` 运行时兼容清洗旧 DB 预设提示。
- [x] **计划可满足性 + 目录范围契约**：`plan-compiler.ts` 校验 `pytest`（Python 测试文件）/`vitest`/`jest`/`npm test`（JS/TS 测试文件，非 `.` cwd 限定在该目录）在任务或依赖闭包内已声明测试文件、`npm run build`/`vite build` 声明 `package.json` 与 Vite `index.html`、非 `.` cwd 存在于声明路径（`UNSATISFIABLE_ACCEPTANCE_COMMAND`）；`schemaMode` 默认 `soft`（显式 `hard` 仍保留）；规格读取/提示上限 12k/8k → 32k，超长时在 prompt 显式给出规格文件路径让架构师 Read 原文件；新增可选 `capabilities.allowedScopes`（如 `tests/**`、`frontend/src/**`），并行任务 scopes 重叠或**任一任务 allowedScopes 覆盖另一并行任务的 declaredFiles**均报 `OVERLAPPING_ALLOWED_SCOPES`，目录内普通新增文件不隔离并进入 Diff/Accept，敏感路径仍硬拦截；prompt 改为垂直切片建议（≤6 源文件 + 测试）。
- [x] **增量纠偏 + 止损**：常规 Proof 失败（audit=pass）保留 task worktree 与 `cliSessionId`，只重置为 pending 并在下次提示注入失败命令/退出码/stderr 摘要（`[增量修复]`）；基于归一化失败指纹（如 `cmd:pytest:exit=5`、`deliverable:missing:...`）连续两次同因直接标 `failed` 并分类（实现故障 vs 契约/交付缺口）；audit 越界/未知 diff 仍走清 worktree + 作废会话重建；Gate 2 达到 `maxCorrections` 仍要求纠偏时明确标 `failed`（不再静默 completed）；Gate 1 增量纠偏条件写竞态失败时显式尝试 `failed` 而非静默 `continue`；Gate 2 `batchUndeclared` 统一传 `forbiddenInDiff`；`redo` 更新 `declaredFiles` 时基于已存契约只 patch `allowedPaths`/`deliverables`，并同步 `allowNoChange`（原无声明路径新增文件时置 false）与 `requiredTools`（补 `Write`），完整保留 `acceptance.commands`/`requirementIds`/`schemaMode`/`allowedScopes`。
- [x] **复核加固与 B1/B2 实测根治（2026-12-25）**：
  - 进程防误杀与契约齐备（`e2f25af`）：`process-tree.ts` 仅对具体 taskId（UUID 或 ≥16 位含数字/分隔符）生成命令行 needle 并排除当前进程及整条祖先链；`allowedScopes` ↔ `declaredFiles` 并行双向交叉重叠拦截；`redo` 同步 `allowNoChange=false`/`Write`；
  - B1 实测根治（`88c3c7f` / `a8b29c5` / `5bbc272`）：`parseArchitectPlanOutput` 全语言行锚定围栏扫描 + 兜底切除 JSON 保留架构正文；OpenCode 默认 `XDG_CONFIG_HOME` + `OPENCODE_DISABLE_CLAUDE_CODE*` 隔离宿主全局规则/MCP（`AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on` 逃生门）+ 非 `verify-*` 禁止子任务自起 dev server/无头截图；ACP 默认空闲阈值提至 `360s`、纯只读工具不置 `hadSideEffect`、无副作用空闲断流最多重试 1 次；运行期瞬时失败（`transient-failure.ts`）保留 worktree + `meta.taskBaseShas` 跨 turn 持久化与增量续跑（完成/重置/回退自动清理）；嵌套 `node_modules` 跨依赖复用（`u14/node-modules.ts`）；单任务 `declared_files > 16` 报 `TASK_TOO_LARGE`；
  - B2 实测根治（`c5303cf`）：`commitTaskChanges` 传入 `baseSha` 执行 `git reset --soft <baseSha>` 维持「单任务 = 相对 `baseSha` 单原子 commit」不变量 + `cherryPickCommitOrRange` 多提交分支兜底（同步覆盖 `createTaskWorktree` 与 `acceptTask`）；按任务粒度隔离 `createTaskWorktree` 异常并回收冲突 worktree 与 `activeBatch`；新增 L0 `src/lib/contracts/child-env.ts` 在 `acp-adapter.ts` / `task-proof.ts` / `preflight-verify.ts` 统一剥离宿主 `NODE_ENV` / `DATABASE_URL` / `PORT` / `HOSTNAME` / `NEXT_*` / `AGENTHUB_*`；`applySessionModeWithRetry` 对 OpenCode `agenthub` 异步加载 `mode not found` 做短退避重试。
- [x] **结构化结果独立通道（`44326c4`）**：新增纯 L0 `src/lib/contracts/task-result-channel.ts` 与 MCP 工具 `submit_task_result`（`src/mcp-server/task-result-tool.ts` + `index.ts`），经 `buildMCPConfig` 显式透传 `AGENTHUB_TASK_ID` / `AGENTHUB_WORKSPACE_ROOT` 落盘 `proofs/<sessionId>/<taskId>.result.json`（重试/redo/回退自动清理）；`verifyTaskProof` 优先将其作为权威阻塞与 schema 通道，2B 回退优先消费其 `blocked_targets`，无 MCP 提交时平滑回退文本解析。
- [x] **规格小节需求自动派生（`44326c4`）**：新增纯 L0 `src/lib/contracts/spec-requirements.ts`，自动剥离代码块与元章节并从 `###`（无 `###` 时回退编号 `##`）派生强制 `spec-1..spec-N` 需求清单，注入架构师规划/修复提示并在 `plan-compiler.ts` 强校验覆盖（漏项报 `UNCOVERED_REQUIREMENT`）。
- [x] **真实浏览器布局验证左移 + 业务型 2B 确定性闭环（`44326c4`）**：新增纯 L0 `src/lib/contracts/browser-smoke-spec.ts` 与零额外下载的 `scripts/browser-smoke.mjs`（支持 `--dist` 自启静态服/`--api-proxy`/`--click` 动画收敛后几何检查与主动 `/favicon.ico` 404 探测），前端项目自动注入 `verify-*` 任务说明；`tests/browser-smoke.test.ts` 已在真实无头浏览器复现 B3-Go `.compare-tray` 动画出屏与 favicon 404 拦截→修复→双视口全绿；`tests/structured-result-channel.test.ts` 已补齐业务字段漂移型 2B 端到端确定性回退验证（真实 LLM 业务型 2B 实跑按需复验）。
- [x] **确定性前置直通路由与上半身交互瘦身（2026-12-29，`bee18cc` / `ebbf585`）**：
  - `/analytics` 换血为开发者「运行统计」（纯 L0 `src/lib/contracts/run-analytics.ts` + `GET /api/analytics/runs`：跨会话一次通过率、耗时、非缓存/缓存 Token、模型对比、中文失败归因、近期运行），原状态机挖掘下沉至 `/analytics/diagnostics` 并洗净论文黑话；全站清扫 `U14`/`Proof`/`拓扑`/`遥测`/`确认卡`/`播报` 等 AI 腔文案，`TaskCard` 旧 Emoji 统一替换为 Lucide 细线图标；
  - `explicit-intent.ts` 新增 `confirm_requirements` 并在 `chat-router.ts` 中将确定性按钮（确认需求/批准执行/断点续跑）前置在 `getOrchestratorDecision` 前 0 延迟直通并记录 `explicit-intent-direct` 轨迹；`runMultiAgentDiscussion` 默认改 1 轮并彻底移除私聊/`@某人`/讨论/委派路径的冗余 500 字 `reviewResult`；`CreateGroupDialog` 秒开默认勾核心 4 角色；`agent-qa.ts` 只问领任务成员并容错 `无问题。`；主侧栏收口为 4 项；
  - 编排路由与协议现代化（`d6de952`）：清晰需求默认跳过 PM 复述直进 `align_decompose`；`action === 'self'` 纯文字答复直回免二次冷启动；停用空群 `analyzeScene`/`generateRoles` 编角色（改挂已有核心 4 角色）与聊天劫持动态插库；`prisma/seed.ts` 自动探测本机 CLI 平台并赋予「UI 设计师」`Write`/`Edit` 权限；SSE `task_status`/`phase_transition` 经 `triggerNow()` 实时驱动任务板并降低服务端/前端定时轮询频率；`decision-llm.ts` 启用 `response_format: json_object`（400 自动回退）；`verify-*` 原生接入 MCP `submit_task_result` (`verify_result: PASS|FAIL`) 并与文本尾行双向兼容。
- [x] **不可变账本、预算熔断、持久运行队列与项目级记忆（`49f3c0c` + `dce8149`）**：新增 `src/lib/contracts/run-ledger.ts`（`runs/<sessionId>/attempts.jsonl` 不可变尝试记录、ACP `usage` 提取与 `AGENTHUB_SESSION_MAX_*` 批前预算熔断）、`src/lib/contracts/execution-queue.ts`（`queue-state.json` 30s 租约续期 + 启动 `reconcile` 标记 `interrupted` + 默认执行上限提至可配 90 分钟 `AGENTHUB_EXECUTION_DEADLINE_MS`）、`GET /api/sessions/[id]/runs` 遥测接口、`src/lib/contracts/project-memory.ts` + `GET/PUT/DELETE /api/sessions/[id]/memory`（读写项目内 `.agenthub/MEMORY.md`、只读 `.agenthub/skills/*.md`、外置 `memory/<hash>/lessons.jsonl` 跨会话排坑自动沉淀与按任务预算注入），并已通过 `SessionRunsDrawer` / `ProjectMemoryDrawer` 接入右侧任务面板（支持一键「断点继续执行」、在线编辑保存 `MEMORY.md` 与单条排坑删除）。
- [x] **A/B 复验（B4-Go 全 OpenCode Go 实证全绿；三模型混合待 Codex 额度恢复补测）**：同一 `EVAL_SPEC.md` 已完成 [B1（3/8）](reports/2026-12-25-phase210-ab-eval/README.md)、[B2（7/10，0 业务代码失败）](reports/2026-12-25-phase210-ab-eval-b2/README.md)、[B3 免费额度外部阻断](reports/2026-12-25-phase210-ab-eval-b3/README.md)、[B3-Go 机制终验](reports/2026-12-26-phase210-ab-eval-b3-go/README.md)（10/10 Proof + API 冒烟通过，暴露 `CompareTray` 定位缺陷与 favicon 404），以及 `@ 33881c3` 的 [B4-Go 全 OpenCode Go 终验](reports/2026-12-26-phase210-ab-eval-b4-go/README.md)：**0 人工修补、0 次「继续执行」** 73.8 分钟一轮直达 `phase=done`，10/10 一次启动 Proof PASS（9/10 MCP `submit_task_result`、`spec-1..spec-6` 6/6 派生覆盖、`verify-*` 实跑 `browser-smoke.mjs`），一键拓扑 `Accept All` 建独立分支 `agenthub/b4-go-delivery` 单次提交 53 文件（`master` 未动），写回后独立 `pytest` 480 passed / `vitest` 73 passed / build ✓，真实 uvicorn+代理 API/SSE 及 Playwright 桌面 1440×900 + 移动 390×844 真点击 UI 冒烟（含多选托盘「开始对比」、8 行对比模态、无匹配放宽建议点击、0 控制台错误与 0 favicon 404）**首次 100% 全绿**；Codex 额度恢复后补正式三模型混编验收。
- [x] **全仓底盘对抗式审查清零（2026-12-26，30/30 已清零：12 P0 / 13 P1 / 5 P2）**：详见 [底盘审查报告](reports/2026-12-26-chassis-code-review/README.md)。已按 **Batch A（`76a38fe`：Windows Stop 128 死锁、`child.on('error')`、MCP `tsx` 进依赖 + `node` 直启方案 2、`cmd.exe` 引号与 Node 直调、`isSensitivePath` 任意层级/小写、只读与 OpenCode 后台权限护栏、SSE `cancel()` 与 `reviewResult` sessionId）→ Batch B（`63bb917`：U14 Accept/Rollback/Reject/Redo 事务与 `status==='completed'` 门控、`invalidated` 审查状态、2B 级联与工作树指纹、审查期单任务隔离与 Stop 保护、5 分钟重置锁守卫与审查期心跳、`busy_timeout=5000`）→ Batch C（`b4d15e1`：平衡 JSON 提取、超时整树终止与 stdio 销毁、`AcpAdapter` 单调关闭与严格模式 fail-closed、全量 `globalThis` 单例与 `/events?live=1` 终态重放、`child-env` Windows 大小写去重、`shadow-git` 中文与残缺 `HEAD` 恢复、CommonMark 围栏与坏 JSON 清洗、Vite `index.html` 子目录限定、RBAC 防劫持与审批短语对齐、`callDecisionLLM` 取消与全 Key 脱敏、P2 校验/限流/预算边界）** 全量修复并锁死。
- [x] **日常桌面自用调优与 6 项主流程逻辑漏洞修复（2026-12-27，`1f8b26a` / `2d0222f`）**：`/chat` 顶/底导航与明暗切换、左栏可收起、`Ctrl+K` 搜会话、多行自适应输入器（中文输入法防误发 + 粘贴截图/拖拽附件 + `/` 与 `@` 键盘导航）、跨会话草稿、建群需求直发、URL/上次会话记忆、顶栏即时切权限与改目录、动态标题/桌面提醒与「回到底部」（`tests/daily-ux-polish.test.ts`）；修复「开始对话」非法 `type`、留空目录自动建独立工作区并清除对齐 `process.cwd()` 误读、`regenerate` 取前序提问并禁覆写计划/任务消息、刷新恢复 `isRunning`/存活挂起审批条、未过 `verify-*` 前提前合入门禁（`tests/workflow-logic-guards.test.ts`）。
- [x] **全仓跨层接缝与演化漂移审计清零（2026-12-27–28，23/23 已清零：8 P0 / 10 P1 / 5 P2）**：详见 [跨层接缝审计报告](reports/2026-12-27-cross-layer-seam-audit/README.md)，已按 **Batch 1（`926f2ad`，8 P0）→ Batch 2（`c589ff8`，6 核心 P1）→ Batch 3（`bf84d5b`，剩余 4 P1 + P2-1~P2-4 + P2-5 主体）→ P2-5 扫尾（`d62ff37`：Agent 显式清空凭证、多任务单事务原子回退、U14 待审阅直连编辑提醒）→ Windows 启动器无句柄继承加固（`0f87b02`：`spawn-detached.mjs` + 3105 端口 4 阶段真机闭环）** 全部修复并锁死（`tests/cross-layer-seam-batch{1,2,3}.test.ts` + 3100 端口 Playwright 实点验收）。
- [x] **首轮存量老库硬改造压测与 5/5 缺口闭环（2026-12-28，`8fba4e0` / `26f67f7`）**：基于 `master @ 73df37c` 在 102 文件真实全栈老库「面试助手」脱敏副本完成跨层硬改造实证（6/6 经 MCP 过 Proof、16 份老测试 0 改动、旧版 SQLite 无损迁移 E2E 14/14 + Playwright 双视口全绿，详见 [老库评测报告](reports/2026-12-28-brownfield-interview-eval/README.md)），并全量修复暴露的 5 项缺口：① 拆出 `src/lib/u14/exclusions.ts` 保留 `.env.{example,sample,template}` 模板文件；② `project-spec.ts` 新增 BFS `listExistingProjectFiles()` 接入 `compilePlan` / `plan-satisfiability.ts` 识别存量已有文件并更新提示；③ 对齐 `PLAN_APPROVAL_TEXTS`、`explicit-intent.ts` 与 UI 按钮常量并加防漂移单测；④ `agent-executor.ts` + `dependency-budget.ts` 为多依赖/`verify-*` 提供 12k 上限与最低保底、压缩超长 XML `name` 属性、水桶公平分配并在骨架溢出时预留摘要保底；⑤ `project-spec.ts` 新增 `detectLargeSourceFiles()` 自动向架构师提示 ≥600 行老库大文件拆分模块，并在 `run-ledger.ts` 与 `SessionRunsDrawer` 分显 `totalUncachedTokens` 与 `totalCachedReadTokens`（无头 Edge 真账本实点通过）。

## Phase 2.11 — 基础设施“不造轮子”上限拔高（#1/#2/#3 已落地并过 HomeRail 6 包实战与 4/4 缺口闭环，#4 已拍板搁置）

> 定位：个人/小团队在 80% 单仓场景已无明显短板；剩余 20% 硬骨头（多包 Monorepo、代码品味/防膨胀、5,000+ 文件大仓性能）直接复用成熟开源模式与外部协议（MCP / Git worktree / 项目自带 lint），绝不从零重写 LSP 引擎或容器运行时。

- [x] **#1 外部 MCP 透传 + Monorepo Worktree Setup（`ebec634`）**：
  - 新增 L0 `src/lib/contracts/external-mcp.ts` 接入 `buildMCPConfig`（由 `agent-executor.ts` 传入 `projectDir`）：支持全局 `<workspaceRoot>/mcp.json`（或 `AGENTHUB_EXTERNAL_MCP_CONFIG`）与项目 `<projectDir>/.agenthub/mcp.json` 合并透传（`${WORK_DIR}`/`${PROJECT_DIR}`/`${ENV:*}` 展开、禁覆盖内置 `agenthub`、禁 shell 包装器与 SSRF、项目级命令白名单、`AGENTHUB_EXTERNAL_MCP=off` / `AGENTHUB_ALLOW_PROJECT_MCP=off` 逃生门）；
  - 新增 L0 `src/lib/contracts/workspace-setup.ts` 与 `src/lib/u14/worktree-setup.ts`：支持 `.agenthub/workspace.json` 的安全 `copyFiles`（自动追加未追踪文件至 `integration/.git/info/exclude` 不污染 diff）与白名单 `worktreeSetup`（`shell: false` + 清洗环境变量）；升级 `src/lib/u14/node-modules.ts` 支持 `pnpm-lock.yaml` 离线硬链复用及 1–2 级嵌套 `node_modules`（`packages/*/node_modules`、`apps/*/node_modules`）项目与依赖继承；从 `plan-compiler.ts` 拆出 `src/lib/services/plan-commands.ts`（降至 658 行）并在命令白名单与 Windows wrapper 放行 `turbo`/`nx`/`make`（`tests/phase211-external-mcp-and-monorepo.test.ts`）。
- [x] **#2 项目自带 Lint 硬门禁 + 合入前独立只读 Reviewer（`86417c2`）**：
  - 新增 L0 `src/lib/contracts/project-lint-gate.ts` 接入 `task-proof.ts` / `u14/task-review-stage.ts` 与 `buildVerifyDescription`：按改动文件自动识别并强制运行项目已安装的 `eslint --quiet <touched>` / `npm run lint`、`tsc --noEmit` / `npm run typecheck` 及宿主可用的 `ruff check <touched>`（自动去重、未装工具安全跳过、`AGENTHUB_PROJECT_LINT_GATE=off` 逃生门）；`plan-commands.ts` 同步放行 `eslint`/`biome`/`ruff`；
  - 新增客户端安全 L0 `src/lib/contracts/diff-review-audit.ts`、服务端 `src/lib/services/independent-reviewer.ts`、`POST /api/sessions/[id]/tasks/[taskId]/review` 与前端 `src/components/task-diff-review-panel.tsx`：Proof 与 `GET .../diff` 自动产出零 Token 静态审阅（硬编码密钥阻断、≥600 行大文件膨胀/裸 `except`/空 `catch`/调试残留/占位符/`@ts-ignore` 告警），Diff 弹窗内支持 1-Click 发起全新上下文纯只读（`Read`/`Grep`/`Glob` + `default`）AI 复核并落盘 `code_review` trace（可选 `AGENTHUB_AUTO_REVIEWER=on|auto`；无头 Edge 挂真实老库 `eval.db` 实测检出 `LARGE_FILE_BLOAT@backend/app/services/interview.py`，双主题 0 报错、`tests/phase211-lint-gate-and-reviewer.test.ts`）。
- [x] **#3 共享对象原生 `git worktree` 大仓快速模式（`ababf67`）**：
  - 新增 `src/lib/u14/fast-workspace.ts` 与 `AGENTHUB_U14_WORKSPACE_MODE`（`auto`|`fast`|`copy`，默认 `auto` 阈值 `AGENTHUB_U14_FAST_THRESHOLD=500`）：对干净大 Git 仓库改用 `git clone --shared --no-tags --single-branch`（通过 `alternates` 零对象复制、零写入 `projectDir/.git`、自动剥离 `origin` 防误推）+ 单次 `git ls-tree -r -l -z` 毫秒级索引替代全树 `cpSync` + 同步全文件 SHA-256；非 git 目录、脏工作区与小仓自动回退 `copy` 模式，完整兼容 U14 全部审查/回滚/清理不变量（`tests/phase211-fast-git-worktree.test.ts`，含 550 文件仓自动切换实测）。
- [x] **HomeRail 6 包 TS Monorepo 端到端实战验收与 4/4 缺口闭环（2026-12-29）**：详见 [HomeRail Monorepo 实战评测报告](reports/2026-12-29-monorepo-homerail-eval/README.md)。在 506 文件 6 包真实仓库中 15m39s 0 修补直达 `phase=done`（6/6 一次过 Proof + MCP 100%、`git-shared` 1.8s 初始化、外部 MCP 7/7 退出 0 孤儿、独立只读 AI 审阅官实捕 Manager 进程崩溃漏洞、4 包独立验证与活服务 HTTP/CLI 8/8 全绿），并当日根治实战挖出的 4 项缺口：① `actions.ts` `buffersEqualForConflictCheck()` 在 `git-shared` 模式对非二进制文本做无损字节级 CRLF↔LF 归一化比对消除 Windows 假冲突；② `node-modules.ts` `copyTreeSafely` 自动重映射 Monorepo 同仓 `file:../` sibling Junction/Symlink 至目标 worktree（仍阻断外部逃逸）；③ `diff-review-audit.ts` 豁免 CLI 命令文件正常 `console.log`（保留断点告警）；④ `spec-requirements.ts` 跳过纯只读联合验收/验收标准小节并在架构师提示中明确勿与 `verify-*` 重复拆空验证任务。
- [-] **#4 容器沙箱与重外部服务（2026-12-29 拍板搁置）**：
  - 不在 AgentHub 核心内建 `.devcontainer` / Docker 执行后端；面向个人/小团队本地 Windows 场景投入产出比低且与宿主机 ACP/CLI/凭证模型冲突。未来若遇 Postgres/Redis 联调或强隔离需求，按需由目标项目自身 Testcontainers / `docker compose` 或经已落地的 **#1 外部 MCP 透传**（如 Dagger `container-use` MCP）零侵入解决。

**门**：到达零介入 `done` + 全栈实跑验证前不宣称"可自主完成复杂项目"；不为了降低失败率放宽 Proof/审计/schema 检查。新增回归测试见 `tests/plan-satisfiability.test.ts`、`tests/u14-incremental-correction.test.ts`、`tests/shared-truth-and-prompt-budget.test.ts`、`tests/allowed-scopes-review.test.ts`、`tests/proof-fingerprint.test.ts`、`tests/explicit-intent.test.ts`、`tests/architect-plan-persist.test.ts`、`tests/process-tree.test.ts`、`tests/transient-failure.test.ts`、`tests/child-env-sanitization.test.ts`、`tests/chassis-batch-a.test.ts`、`tests/chassis-batch-b.test.ts`、`tests/chassis-batch-c.test.ts`、`tests/spec-requirements.test.ts`、`tests/structured-result-channel.test.ts`、`tests/browser-smoke.test.ts`、`tests/run-ledger-and-queue.test.ts`、`tests/project-memory.test.ts`、`tests/api-session-memory.test.ts`（并入 `tests/api-task-redo.test.ts`、`tests/u14-workspace.test.ts`、`tests/acp-adapter.test.ts` 与 `tests/chat-router.test.ts`）。

## Phase 3 — LATER（触发式，不主动做）

- [ ] **P1 协议常量/类型**：只在改消息解析或 U14 需要时做；加 `src/lib/protocol/markers.ts` + `workflow/types.ts`；不做大规模文件重命名
- [ ] **P3 process-registry**：只在 U15 或真实进程 bug 时做；先抽纯函数（NDJSON / retry / env / config hash），生命周期最后
- [ ] **P4 workflow 拆分**：只在某个 handler 真实变复杂时拆；保留 facade + 依赖规则
- [ ] **P5 UI 拆分**：只在改 `chat-area` / dashboard 时顺手抽；先展示组件，后状态逻辑
- [ ] **P6 目录重组**：不做

## NEVER NOW

- [ ] 不做独立的大重构（P2–P6 不打包上线）
- [ ] 不做 mass rename
- [ ] 不在没有特征测试时拆 process-registry 生命周期
- [ ] 不做独立 UI 大重构
- [ ] 不引入通用 workflow engine / 新 DSL
- [ ] 不删除 `Task.workspacePath` / `Agent.status` 列（复用或延后）
- [ ] 不为了“看起来干净”继续扩大死代码清理

## 每个代码阶段的统一验证

- [ ] `npm test`
- [ ] `npm run build`
- [ ] 改动文件 ESLint 0 error
- [ ] UI 3100 检查，确认无 console/page error
- [ ] 停 dev server，确认端口释放
- [ ] `git status` clean
- [ ] 更新“当前基线”文档，不改历史快照

## 如果需要临时回退 U14

**设置 `AGENTHUB_U14_ISOLATION=off` 即回到直接写 `projectDir` 的旧路径；不要删除隔离代码。** 旧路径能跑、测试全绿；回退只用于排查 worktree/文件锁/清理问题，问题修复后应恢复默认开启。
