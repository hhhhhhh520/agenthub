# AgentHub 下一阶段 TODO（2026-11-17）

> 状态：**Phase 2 进行中（核心已实现，验收未全部完成）** | 代码基线 HEAD：`0ef2470`（2026-11-16 清理提交） | 基线：**162 files / 1687 passed / 3 skipped**，`npm run build` ✓
>
> 接手顺序：先读 [`docs/START-HERE.md`](START-HERE.md) → [`docs/GLOSSARY.md`](GLOSSARY.md) → 本文件 → [`docs/FEATURE-TRUTH.md`](FEATURE-TRUTH.md) → [`docs/design/u14-isolated-workspace.md`](design/u14-isolated-workspace.md) → [`docs/design/legacy-inventory.md`](design/legacy-inventory.md) → `AGENTS.md` / `CLAUDE.md`。
>
> 红线：**U14 未明确批准前不实现隔离/回滚**；不启动 P2–P6 独立重构；不改 Prisma 字段/迁移，不改 `Message.rawContent`。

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
- 4 个待拍板事项：direct/private 是否纳入、`node_modules` 策略、已 accept rollback 是否 v1、flag 默认值（设计 §16）。

## Phase 2 — U14 实施（进行中：核心已实现，验收未全部完成）

### 2.1 先写特征测试（P2 的前提）

- [x] 新增执行层特征测试 `tests/execution-extraction.test.ts`（sendEvent / updateMany / message.create / cliSessionId invalidate 计数与类型分布）
- [x] 新增 U14 纯函数测试 `tests/u14-review.test.ts`、`tests/u14-execute-task-batch.test.ts`、`tests/u14-workspace.test.ts`
- [ ] 固定会话的完整 `sendEvent` / `Task.trace` / `Session.decisionTrace` / DB 写入顺序 / phase 转移基线（未跑完整 golden path）
- [ ] 保存 analytics DFG / conformance 基线（未跑）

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
- [ ] `AGENTHUB_MAX_PARALLEL_TASKS`（默认 3）semaphore 尚未实现（当前同批仍全并行）
- [x] direct/private 空 `projectDir` 改 scratch，不回落 `process.cwd()`

### 2.4 Diff Accept / Reject + 回滚

- [x] 服务端生成 task diff（不依赖 Agent 输出 `artifact:diff`）
- [x] `GET /api/sessions/[id]/tasks/[taskId]/diff`
- [x] `POST .../accept` 应用变更（基线 hash 冲突检查 + 备份 + `meta.operation`）
- [x] `POST .../reject` 丢弃变更、物理失效下游 worktree/branch、写 reject 操作日志
- [x] `POST .../rollback` 回滚已 accept 任务（cascade + 全量预检/备份 + 操作日志）
- [x] UI：TaskCard review badge + TaskDiffDialog + Accept/Reject/Rollback 接线
- [ ] UI“补声明后重做”按钮尚未接线（当前仅提示 `no_declared_files`）
- [ ] `accept all` 便捷入口（可选）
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
- [x] 恢复一致性：prepared Rollback 按 targetRevs 重放目标状态；Reject/Accept/Rollback 恢复均清理 worktree + workspacePath + 后代失效
- [ ] Windows 文件锁重试（Accept 写文件尚未做 3 次重试；路径/CRLF/symlink 已有测试）
- [x] `git worktree remove` + symlink 删除护栏
- [ ] 敏感证据目录权限收紧（已复制，未显式 chmod 0o700）
- [x] `cleanupUndeclared` 不变量迁移为 `quarantineUndeclared` 测试

### 2.6 验收

- [ ] 3 次 golden path 全过（未跑）
- [ ] 共享 `projectDir` 在 Accept 前完全不变（未做端到端 hash 验证）
- [ ] Reject 后项目目录无变化（未做端到端验证）
- [ ] 回滚后任务/下游状态正确（未做端到端验证）
- [ ] analytics DFG/conformance 与基线一致（未跑）
- [x] `npm test` / `npm run build` / UI 3100 检查（flag on，0 console/page error）
- [ ] 更新 README / demo 脚本 / `legacy-inventory`（尚未更新运行说明）
- [ ] 提交并推送（已提交本地分支，未推送）

**Phase 2 当前结果（2026-11-17）**：

- 新增 `src/lib/u14/`（config/paths/git/types/workspace/review/actions/reconcile）、`src/lib/execution/`（audit/trace/quality-gates/pipeline/u14-pipeline）、4 个任务审查 API、TaskDiffDialog。
- `executeTaskBatch` 支持 `workDirByTaskId`；U14 flag on 时任务在隔离 worktree 执行，projectDir 只在 Accept 写入。
- 全量测试：**171 files / 1734 passed / 3 skipped**；`npm run build` 通过；UI 3100（flag on）无 console/page error；dev server 已停止，端口释放。
- 第二轮复核修复：基于基线的 Diff（暂存/删除/重命名两端）、隔离助手恢复 staged/deleted tracked 文件、依赖拓扑顺序、回滚后代状态不再被覆盖、rollback operation stage、Accept 新增文件恢复、Reject 根任务恢复。
- 第三轮复核修复：保留 Git 原始大小写；依赖顺序按依赖边拓扑；prepared Rollback 按 targetRevs 重放；Reject/Accept/Rollback 恢复清理 worktree、workspacePath 与全部后代；回滚重建失败时恢复项目文件。
- 第四轮复核修复：prepared Rollback 改为恢复操作前状态（文件/accepted/acceptedOrder 一致，任务保持 accepted）；同一文件级联 targetRevs 取最早基线；Git 重建失败同时恢复磁盘、accepted HEAD 与 meta，只有一致时才清日志；恢复补齐 done→execute 与工作树清理。
- 第五轮复核修复：未完成 operation 检查提前到备份之前；Accept 备份目录按 opId 唯一；Rollback 补偿只有磁盘/Git/meta 全一致才清日志；工作树清理与阶段更新失败时保留日志；prepared Accept/Rollback 恢复失败保留日志供重试。
- 第六轮复核修复：operation 绑定操作时 `projectDir`（切换项目时拒绝恢复）；待恢复期间阻止续跑/redo/切换项目目录；缺失必需备份时保留日志；正常 Accept/Rollback/Reject 收尾（工作树、workspacePath、done→execute）全部成功后才清日志。
- 第七轮复核修复：工作区/任务/恢复日志统一绑定创建时 `projectDir`（旧日志回退到 meta.projectDir）；切换项目后旧任务 Accept/Reject/Rollback 返回 409；允许 PUT 改回绑定目录；正常收尾未完成时 API 返回 202 `recoveryPending`，UI 显示警告而非成功。
- 第八轮复核修复：projectDir PUT 与审查共用会话锁；Accept/Rollback 使用校验时快照的项目目录；启动恢复按 `meta.sessionId` 识别缩短目录，避免误删有效工作区；Windows 目录比较改为大小写不敏感（`samePath`）。
- 第九轮复核修复：启动清理遇到不可读 `meta.json` 时保留目录（仅删除明确 UUID 孤儿）；DELETE 遇到未完成 operation 或不可读工作区元数据时返回 409，保留恢复现场与备份。
- 尚未完成：golden path 实跑、analytics 基线、并行上限 semaphore、文件锁重试、敏感证据权限、补声明重做按钮、质量门（纠偏/LLM 审查/preflight）、三项既有 UI 问题、运行文档更新、推送。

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

## 如果 U14 不批准

**停在 Phase 1（设计完成），不做 Phase 2–P6。**

当前代码能跑、测试全绿、demo 可用；没有 U14 作为载体，独立重构只会增加风险和维护面。
