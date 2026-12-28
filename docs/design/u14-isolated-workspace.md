# U14：隔离工作区、任务级回滚与真实 Diff Accept

> 状态：**已实现并默认开启（`AGENTHUB_U14_ISOLATION=off` 为逃生门；固定输入真实 CLI Run6/7/8 3/3 `VERIFY_RESULT: PASS`；收尾批次、三处 P1、Accept 文件锁重试与证据目录权限已实现）** | 日期：2026-11-26 | 代码基线：ACP-only 收口后 / 188 files / 1774 passed
>
> 设计已落入代码；任务型会话默认走隔离 worktree，显式 `AGENTHUB_U14_ISOLATION=off` 时才回退直接写 `projectDir`。固定输入验收：[`reports/2026-11-20-u14-fixed-input-acceptance/README.md`](../reports/2026-11-20-u14-fixed-input-acceptance/README.md)。三次验收已过；2026-11-26 用户决定默认开启。
>
> 实现入口：`src/lib/u14/`（workspace/review/actions/reconcile）、`src/lib/execution/u14-pipeline.ts`、任务审查 API、`TaskDiffDialog`。剩余非阻塞项见 [TODO-NEXT](../TODO-NEXT.md) Phase 2。
>
> 关联：[TODO-NEXT](../TODO-NEXT.md) Phase 1–2、[legacy-inventory](legacy-inventory.md)、[workspace-and-permissions](workspace-and-permissions.md)、[FEATURE-TRUTH](../FEATURE-TRUTH.md)。

---

## 0. 结论摘要

| 决策 | 结论 |
|---|---|
| 隔离单位 | **任务（task）** 是执行隔离单位；**会话（session）** 是集成仓库单位；**批次（batch）** 只保留审计分组语义 |
| 仓库模型 | 每个会话一个**私有 git 仓库**（临时副本 + `git init`，不碰用户 `.git`） |
| 任务工作区 | 每个任务一个 `git worktree`，从 `accepted` + **该任务的依赖闭包**开出；不共享 candidate |
| 基线 | 会话创建时复制 `projectDir` **当前工作树**（含未提交/未跟踪源码）为 `base` 提交 |
| 非 git 项目 | 同一条路径：复制后由 AgentHub 初始化私有 git；**不 fallback 到共享 projectDir** |
| 工作区位置 | `AGENTHUB_WORKSPACE_ROOT` 或系统临时目录下的 `agenthub-workspaces/<sessionId>`；不在 `projectDir` 内 |
| 字段复用 | `Task.workspacePath` 存任务 worktree 路径；**不改 schema、不做迁移** |
| 审查状态 | 写进 `Task.trace` 的 `review` 事件；不新增 DB 字段 |
| Diff 来源 | 服务端从任务分支生成，不依赖 Agent 输出 `artifact:diff` |
| Accept | 依赖已 accept + 基线 hash 冲突检查 + 操作日志；按文件写回 `projectDir` |
| Reject | 未 accept 的任务：删除分支/worktree，失效下游；`projectDir` 不变 |
| Rollback | 已 accept 的任务：全量预检/备份后反向 patch，重建 accepted；下游 accepted 必须显式 cascade |
| 审计 | 批次级三态审计；每个任务先按**自身 declaredFiles** 过滤，普通越界 quarantine |
| 开关 | 默认 `AGENTHUB_U14_ISOLATION=on`（未设置即 on）；`off` 保留为逃生门 |

**U14 v1 的隔离承诺只覆盖“任务型会话”**（group/orchestrator → alignment → task）。`private` / 1v1 / @mention / regenerate 仍是现状，不在本承诺内（见 §16.1）；U14 v1 至少修掉“`projectDir` 为空回落 `process.cwd()`”的应用源码风险。

---

## 1. 目标与非目标

### 目标（任务型会话）

1. 任务执行期间，Agent 不写共享 `Session.projectDir`；Accept 前 `projectDir` 的源码树不变。
2. 每个任务的改动可单独查看 diff、单独接受/拒绝、单独回滚。
3. Accept/Reject 在真实 golden path 中发生，而不是仅有 UI 组件。
4. 保留 U1–U13：对齐、DAG、批次审计、纠偏、redo、stop/delete、SSE/trace。
5. 不改 Prisma schema、不改 `Message.rawContent`、不引入通用 workflow engine。

### 非目标

- **不是安全沙箱**：Agent 仍有原生 Bash/Read/网络权限，可读取工作区外文件；U14 是“写入边界 + 审查边界”，不是防恶意代码的容器。
- 不做多租户/认证。
- 不自动解决语义冲突；冲突必须显式失败并让用户处理。
- 不重写 UI；只加任务 diff/审查入口。

---

## 2. 现状与问题

### 2.1 当前主链路

```text
Session.projectDir
  → chat/route.ts（workDir = projectDir || process.cwd()）
  → alignment / executeTaskBatch（只有一个 projectDir）
  → CLI adapter（spawn.cwd = workDir）
  → Agent 直接写共享 projectDir
  → execution.ts：shadow-git 快照/差异
  → auditBatchChanges（pass / violation / unavailable）
```

问题：

- Accept 前没有隔离；Agent 写的就是用户目录。
- `Task.workspacePath` 为空，没有任务边界。
- `shadow-git` 在 `projectDir/.agenthub/shadow-git/` 下建裸仓库；虽然不 `git init` 用户仓库，但仍会在用户目录落文件。
- Diff Accept 只有 artifact 解析器和 `/files/accept`；后者写 `workspaces/<sessionId>`，不是 `projectDir`，且 Agent 不输出 `artifact:diff`。
- 没有任务级 rollback；`cleanupUndeclared` 只保留、未接线。
- `executeTaskBatch` 只有一个 `projectDir`，无法给同批任务不同 workDir；U14 必须改签名并补特征测试。

### 2.2 为什么不能直接用 `src/lib/workspace.ts`

| 问题 | 说明 |
|---|---|
| 根目录错误 | 用 `process.cwd()`（应用仓库），不是 `Session.projectDir` |
| 无 git 边界 | 整库复制 + mtime 审计；`diffFileLists.modified` 实际永远为空 |
| 无任务提交 | 无法按任务 diff/rollback/accept |
| 无基线清单 | 无法检测“会话期间用户外部修改” |
| 与现有审计冲突 | 现有 `shadow-git` 已提供内容证据，旧实现是另一套 mtime 语义 |
| 产物位置 | `process.cwd()/workspaces` 与 `/files/accept` 的沙箱重叠，容易混淆 |

结论：**只复用它的“排除目录”思路，不复用实现**。Phase 2 可以在 U14 测试迁移完成后删除旧文件与 `tests/workspace.test.ts`（见 legacy-inventory）。

### 2.3 `cleanupUndeclared` 的 8 个不变量

现有测试 [execution-boundary-cleanup.test.ts](../../tests/execution-boundary-cleanup.test.ts) 编码了：

1. 清理不属于任何批次的普通越界文件。
2. 不清理属于其他批次的文件。
3. 混合清理/保护。
4. 文件不存在不崩溃。
5. 空输入 no-op。
6. Windows 路径归一化。
7. 清理后清空 `undeclared` 数组。
8. 清空后监控审查看不到越界文件。

外加 3 个护栏：拒绝共享 `projectDir`、其子目录、其祖先作为清理根。U14 迁移方式见 §9。

---

## 3. 核心模型：accepted 分支 + 任务依赖闭包

### 3.1 三层单位

| 层 | 单位 | 作用 |
|---|---|---|
| 集成 | **Session** | 一个私有 git 仓库 + `base` / `accepted` 分支 |
| 执行 | **Task** | 一个任务 worktree，Agent 只在这里写 |
| 审计 | **Batch** | 一组 ready task；保留批次级敏感越界归责 |

### 3.2 目录布局

```text
<AGENTHUB_WORKSPACE_ROOT>/<sessionId>/
  meta.json                 # 版本、baseline/accepted SHA、activeBatch、operation 日志
  manifest.json             # 基线 path→sha256/size/mode（含 .env* 等 ignored 文件）
  integration/              # 私有 git 仓库 + accepted 工作树（不跑 Agent）
    .git/
    ...baseline files...
  tasks/
    <taskId>/               # git worktree，Agent 在这里执行（含自己的 node_modules 副本）
  backups/
    <taskId>/               # Accept/Rollback 失败恢复副本
    undeclared/<taskId>/    # 普通未声明文件隔离区（可恢复）
    evidence/<taskId>/      # 敏感越界证据（只读，含敏感内容，权限收紧）
```

默认 `AGENTHUB_WORKSPACE_ROOT = path.join(os.tmpdir(), 'agenthub-workspaces')`；可用 env 指到与项目同盘的位置以降低复制成本。目录名使用完整 UUID；若绝对路径超过 220 字符，改用 `session8-hash` / `task8-hash` 短目录名，并在 `meta.json` 记录映射。

### 3.3 分支模型

```text
base        = 会话创建时的 projectDir 工作树快照（不可变）
accepted    = 已 Accept 的任务投影；projectDir 应与它一致
task/<id>   = 从 accepted 开 worktree；若有未接受依赖，先 cherry-pick 依赖 commit
              记录 baseSha = 依赖闭包后的 HEAD；再跑任务并 commit
```

```text
base ──► accepted
             │
             ├── task A（无依赖）
             ├── task B（依赖 A 的 pending commit → worktree 里先 cherry-pick A）
             └── task C（依赖 A、B 的 pending commit → 先 cherry-pick A、B）
```

- **没有 candidate 分支**：每个任务只看到 `accepted` + 自己的依赖闭包，不会被无关的未接受任务污染。
- `accepted` 只在用户 Accept/Rollback 时变化；任务完成不会自动进入 `accepted`。
- 下游任务依赖上游的 `commitSha`，不依赖共享 candidate；上游未 Accept 也能继续执行。
- 任务 commit 的父包含依赖 commit；`git diff baseSha..commitSha` 只包含该任务自己的改动。
- Accept 时依赖必须已 accepted，因此 `baseSha` 的内容已在 `accepted` 中；cherry-pick 任务 commit 只应用任务自己的 diff。
- 独立任务在同一批并行时，各自从同一个 `accepted` 开 worktree；互不污染。

### 3.4 基线快照

创建会话工作区时：

1. 校验 `Session.projectDir` 非空、存在、是目录。
2. `fs.cpSync(projectDir, integration, { recursive: true, filter })` 复制当前工作树（含未提交/未跟踪源码）。
3. `git init`，设置：
   - `core.autocrlf=false`
   - `core.safecrlf=false`
   - `core.hooksPath=<workspace>/empty-hooks`（禁用外部 hook）
   - `user.name=AgentHub` / `user.email=agenthub@local`
4. 写 `.git/info/exclude`：`node_modules/`、`.next/`、`dist/`、`coverage/`、`.agenthub/`、`dev.db*`、`.env*`（忽略文件由 manifest 跟踪）。
5. `git add -A` + `git commit -m "agenthub baseline"` → `base`。
6. `accepted = base`。
7. 写 `meta.json`：`{version, sessionId, projectDir, baselineSha, acceptedSha, lastStableAcceptedSha, acceptedOrder: [], activeBatch: null, operation: null, createdAt, exclusions, nodeModulesMode}`。
8. 写 `manifest.json`：复制树中所有普通文件的 `path → {sha256,size,mode}`（含 `.env*` 等 ignored 文件；不含 heavy dirs/symlink）。

> **基线是冻结的**：会话运行期间用户在 `projectDir` 的外部修改不会自动同步到工作区；Accept 时通过基线 hash 检测冲突。这是有意设计，避免“执行到一半项目被外部改动”导致任务基线漂移。

### 3.5 复制排除项与依赖

默认排除：

```text
.git/  node_modules/  .next/  dist/  build/  coverage/  test-results/
.agenthub/  workspaces/  dev.db  dev.db-*  *.log
```

- `.env*` **复制**（保持测试/运行行为），但不进 git，由 baseline manifest 记录 hash；Accept 永不写 `.env*`。
- 其他 ignored 运行时文件按 manifest 水合到 task worktree；只有 **declared + 非 always-sensitive** 的 ignored 文件会 `git add -f` 进入 task commit，其余变更视为 undeclared/敏感，不进入 Accept。
- 符号链接/junction：只复制目标仍在 `projectDir` 内的链接；指向外部的跳过并记录 warning。Accept 拒绝 symlink。
- `node_modules`：**每个 task worktree 独立复制一份**（默认），不 junction 到 projectDir，也不跨任务共享；超过 2GB 或复制失败时 fail closed，可切 `none`（见 §16.2）。
- `.gitmodules`/LFS：v1 不支持子模块初始化；已检出的子模块文件按普通文件复制，LFS 指针不自动拉取。

---

## 4. 选型：为什么不是直接 `git worktree` / `git clone`

| 方案 | 优点 | 无法满足的点 |
|---|---|---|
| 用户仓库上 `git worktree add` | 快、省空间 | 写用户 `.git/worktrees`；不包含未提交/未跟踪文件；要求用户是 git repo；非 git demo 目录不可用；每任务分支污染用户仓库 |
| `git clone` 用户仓库 | 有历史 | 不包含未提交改动；大仓库慢；非 git 不可用；每任务 clone 成本高 |
| **临时副本 + 私有 git（选用）** | 支持 git/非 git、包含脏工作树、不碰用户 `.git`、可任务提交/回滚 | 复制成本；需排除 heavy dirs；`node_modules` 需 per-task 复制策略 |

**结论**：用**临时副本**作为会话集成仓库，再在副本内部用 `git worktree` 给任务开子目录。这样：

- 非 git 项目不是特殊 fallback，而是同一条路径；
- 用户 `projectDir` 只被读取，不被 `git init`、不落 `.agenthub`；
- 每个任务有独立 commit，天然支持 diff/rollback；
- 代价是复制源码；通过排除 heavy dirs 控制。

---

## 5. 目录与路径安全

### 5.1 工作区根

- 必须 **不在 `projectDir` 内**、不在应用源码树内、不是 symlink/junction。
- 创建时用 `isPathRootSafe(workspaceRoot, os.tmpdir())` 或等价 guard；删除时 `lstat` 拒绝 symlink 根。
- 权限：目录 `0o700`（Windows 使用当前用户默认 ACL）。
- 路径长度：任务 worktree 绝对路径 > 220 字符 → 创建失败，提示改用更短的 `AGENTHUB_WORKSPACE_ROOT`。

### 5.2 Accept 路径安全

写回 `projectDir` 前逐文件校验：

- 必须是相对路径；拒绝绝对路径、`..`、盘符、UNC、ADS（`:`）、结尾点/空格。
- Windows 保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1..9`、`LPT1..9`）拒绝。
- `isPathSafe(path, projectDir)` + `isPathRootSafe(projectDir, ...)`；父目录不能被替换为 junction。
- 目标已存在时必须是普通文件；symlink/junction/目录一律拒绝。
- 路径必须来自任务 diff，不能由客户端任意指定。

### 5.3 敏感路径策略

沿用 `sensitive-paths.ts`，但 Accept 更严格：

| 路径 | Audit | Accept |
|---|---|---|
| `.git/`、`node_modules/`、`.next/`、`.agenthub/` | 敏感 | **永远拒绝** |
| `.env` / `.env.*` | 敏感 | **永远拒绝**（用户手工处理） |
| `package.json`、锁文件、`tsconfig*.json`、`.gitignore`、`prisma/schema.prisma`、其他 `sensitive-paths.ts` 命中项 | 敏感 | 仅当在 `declaredFiles` 且用户显式 `confirmSensitive` |
| 普通源码 | 未声明移出 | 允许，走冲突检查 |

> 若 Accept 了 `package.json`/锁文件，**不自动在 `projectDir` 跑 `npm install`**；UI 明确提示“依赖清单已变更，请在项目目录重新安装”，避免隐式网络/写入。

---

## 6. 数据模型复用（不改 schema）

### 6.1 `Task.workspacePath`

- 现有 nullable 字段，复用为**任务 worktree 绝对路径**。
- **不改 `prisma/schema.prisma`**（包括注释）；字段新语义以本文为准，代码侧加注释说明。
- 创建任务 worktree 时写入；Accept/Reject/Rollback 后 worktree 可删除，字段清空。
- 任务分支/commit 信息写入 `Task.trace` 的 `review` 事件，不依赖字段持久化。
- 旧值为空/失效：不 fallback 到 `projectDir`；标记任务 `failed` + trace `workspace_lost`，要求 redo。

### 6.2 `Task.trace` 的 `review` 事件

不新增字段，在现有 JSON 数组追加：

```json
{
  "ts": "2026-11-17T12:00:00.000Z",
  "event": "review",
  "status": "pending",
  "baseSha": "…",
  "commitSha": "…",
  "branch": "agenthub/s/<sid8>/t/<tid8>",
  "files": ["src/a.ts"],
  "undeclared": ["debug.log"],
  "cleanedUndeclared": ["debug.log"],
  "acceptBlockedReason": "no_declared_files",
  "message": "optional"
}
```

- `status`: `pending | accepted | rejected | rolled_back | not_applicable`。
- **latest wins**；UI 从最后一条 `review` 事件读状态。
- `Task.trace` 现有事件类型扩展 `review`；`task-trace-dialog` 增加格式化。
- `completed` 但无 `review` 事件：有 branch/commit → 视为 `pending`；旧 U14 前任务无 branch → `not_applicable`。
- `Session.decisionTrace` 不改；避免污染 DFG/conformance。
- **completed + review pending 必须一次 DB 写入**：`Task.status/result/trace` 同一 `updateMany`，避免“任务完成但无待合入标记”的崩溃窗口。

### 6.3 状态与 review 的关系

| Task.status | 含义 | Review |
|---|---|---|
| `pending` | 待执行/redo | 无 |
| `in_progress` | 执行中 | 无 |
| `completed` | 产出通过审计，等待/完成审查 | `pending` / `accepted` / `not_applicable` |
| `failed` | 执行/审计/拒绝/回滚失败 | `rejected` / `rolled_back` / 无 |
| `blocked` | 上游失效 | 可带 `review` 旧记录，但不可 Accept |

- Accept 不改变 `Task.status`（保持 `completed`）。
- Reject/Rollback 把任务置 `failed`（可 redo），并通过 `invalidateCliSession` 清 CLI 会话。
- Reject/Rollback 保留 `Task.result` 作为审计记录；`status=failed` 后下游不会消费它，redo 会覆盖。
- 下游失效置 `blocked`，**同时删除下游 worktree/branch**，trace 记 `invalidated_by`；否则 `handleExecution` 会自动复活 blocked 并撞旧分支。
- `phase=done` 表示“Agent 执行完成”，不等于“已写入 projectDir”。存在 review=pending 时 UI 显示“N 项待合入”，done 消息不得声称已应用；Reject/Rollback 会把 phase 拉回 `execution`。

---

## 7. 执行流程改动

### 7.1 工作区创建时机

- **任务型会话**（group/orchestrator，进入 alignment）在第一次 `handlePMConfirm` / `handleArchitectPlan` / `handleAgentQA` 前创建会话工作区；对齐 Agent 读 `integration/`，不读共享 `projectDir`。
- `Session.projectDir` 为空：对齐阶段使用**空 scratch workspace**（不回落 `process.cwd()`）；进入执行前仍为空则 400“请先设置项目目录”，不执行任务。
- **聊天型/private** 不创建任务工作区（见 §16.1，不在 U14 v1 隔离范围）；但 U14 v1 必须修掉空 `projectDir` 回落 `process.cwd()` 的应用源码风险（direct/private 用 scratch）。
- 对齐结束、进入执行前，检查 `integration/` 是否干净；如对齐 Agent 写了文件，`git reset --hard base` 并 warn（对齐不应产出源码）。
- 工作区创建/复制是可见操作：发 `status: 正在创建隔离工作区...`，失败发 `error`，不静默阻塞。

### 7.2 任务执行

```text
handleExecution
  ├─ ensureSessionWorkspace(sessionId)
  ├─ readyTasks（依赖 completed）
  ├─ meta.activeBatch = { acceptedSha, taskIds: [] }
  ├─ for each ready task（并行，受 AGENTHUB_MAX_PARALLEL_TASKS 限制）:
  │    ├─ activeBatch.taskIds.push(taskId)
  │    ├─ git worktree add tasks/<taskId> -b agenthub/s/<sid8>/t/<tid8> accepted
  │    ├─ cherry-pick 该任务未 accepted 的依赖 commit（拓扑顺序）
  │    ├─ baseSha = HEAD（依赖闭包后的基线）
  │    ├─ 复制本 task 的 node_modules + 水合 ignored 文件
  │    ├─ executeTaskBatch(workDirByTaskId=<task worktree>, MCP root per task)
  │    ├─ agent 完成 → 收集 changed files（git + manifest）
  │    ├─ 按本任务 declaredFiles 过滤：他人声明/普通未声明 → quarantine
  │    ├─ 敏感越界 → 证据复制 → 整批 failed / discard
  │    ├─ git add -A; git commit -m "task <id>"
  │    └─ 记录 commitSha/baseSha/files（暂不标 review）
  ├─ 批次审计（union declared/changed；三态）
  ├─ 审计 pass → 每个 task：一次写入 completed + result + review pending
  ├─ 审计 fail → Task failed；敏感证据保留在 backups/evidence/<taskId>
  ├─ activeBatch.taskIds.remove(taskId)
  └─ 本批结束：meta.activeBatch = null
```

关键顺序：

1. **`executeTaskBatch` 仍是一次调用处理整批**；`workDirByTaskId` 为每个 task 提供路径，避免丢失同批并行。不是每个 task 单独调一次 batch。
2. **先按自身 declared 过滤，再 commit**；他人声明的文件不能洗进本任务 diff。
3. **先审计，后 completed/review**；审计未通过不写 `result`/`completed`。
4. **任务 commit 不自动进 accepted**；只有用户 Accept 才 cherry-pick 到 accepted。
5. **并行保留**：同一批 task 并行跑各自 worktree；`executeTaskBatch` 内部用 semaphore 限制 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 3），不改变 batch 分组/审计边界。
6. **质量门同 worktree**：schema 校验、结构化监控、LLM 审查、preflight 都读 task worktree；preflight 命令仍来自项目脚本白名单，不来自 LLM。

### 7.3 `executeTaskBatch` 签名（必须改）

当前 `executeTaskBatch(tasks, agents, onChunk, chatSessionId, projectDir, ...)` 只有一个 `projectDir`；U14 必须新增：

```ts
workDirByTaskId?: Map<string, string>
// 或 resolveWorkDir?: (taskId: string) => string
```

- 每个 task 的 `adapter.connect({ workDir })`、`buildMCPConfig(..., workDir)`、monitor/preflight 都用该 task 的 workDir。
- 未传时回落 `projectDir`，保持 flag off/旧调用兼容。
- 先补特征测试（sendEvent 序列、Task.trace、DB 写入、phase、audit/monitor/preflight），再改签名；不允许“只改 batch 入口、内部仍用同一个 projectDir”。

### 7.4 批次级审计

保留 `auditBatchChanges` 的三态（`pass | violation | unavailable`）与“批次级归责”，但 U14 的 changed/declared 口径改为：

- **每个任务先按自身 `declaredFiles` 过滤**：他人 declared 的文件也 quarantine，不能靠批次并集洗白。
- changed = 本批各任务过滤后的 diff 并集 + manifest 差异；
- declared = 本批各任务自身 `declaredFiles` 的并集（只用于批次敏感判定，不用于单任务归属）；
- sensitive undeclared → 整批 failed；证据复制到 `backups/evidence/<taskId>/` 后再删除 worktree/branch；
- 普通 undeclared → `quarantineUndeclared` 移到 `backups/undeclared/<taskId>/`，trace 记录；
- **同批两个任务声明同一文件**：`enforceFileOverlap` 会注入串行依赖，把它们分到不同批（成环时保留现状并 warn）；U14 不改变这个语义。
- **保留现有审计例外**（U1–U13 / contract §1.2b）：本批所有任务 `declaredFiles` 都为空时，仍跳过声明边界/敏感判定，结果 pass。**但 U14 在 Accept 层加护栏**：任务有实际改动且自身 declared 为空 → review 仍 pending，但 `canAccept=false`（`no_declared_files`），不自动 failed；用户补计划后 redo。这样旧完成语义不回归，又不会把未声明产出合入 projectDir。
- audit unavailable → 整批 failed；不写 result/completed。

> U14 路径不再用 `shadow-git` 作为审计数据源：task commit diff + manifest 已覆盖 tracked/untracked/ignored，且不往 `projectDir` 落 `.agenthub`。`shadow-git` 仅保留给 `AGENTHUB_U14_ISOLATION=off` 的旧路径与旧会话；U14 已默认 on，后续按 legacy-inventory 退役。

实现上把纯判定抽成 `auditChangedFiles(files, taskDeclared, batchTasks)`，`auditBatchChanges` 和 U14 路径共用；这是 Phase 2.2 的 `audit.ts` 拆分内容之一。

### 7.5 CLI 会话与 MCP

- **任务执行不复用 alignment 的 `SessionMember.cliSessionId`**：不同 worktree 的 CLI 历史会带旧路径/旧文件假设。任务首次执行使用 `Task.cliSessionId`（为空则新会话），纠偏/重试只在同一 worktree 内复用；redo 重新建 worktree + 新 CLI 会话。
- `SessionMember.cliSessionId` 继续服务对齐讨论。
- MCP 配置的 `AGENTHUB_WORK_DIR` 指向 task worktree；`post_message`/`list_tasks` 仍走 session DB。
- ProcessRegistry key 已含 `workDir`，per-task worktree 天然隔离进程；`chatSessionId` 透传不变，stop/delete 仍按 owner session 杀进程。
- 权限路由按 `requestId` 反查，不依赖 workDir，无需改 API。

### 7.6 任务结果与依赖

- `Task.result` 仍由 Agent 输出持久化；下游注入 `<dependency>` 不变。
- 下游任务从 accepted + 自己的依赖 commit 构造 worktree；上游未 Accept 也能继续执行。
- 上游被 Reject/Rollback 后，下游任务失效（§8），不继续用旧结果。

---

## 8. Diff / Accept / Reject / Rollback

### 8.1 Diff 生成

服务端生成，不依赖 Agent 输出 artifact：

- 任务 diff：`git diff <baseSha>..<commitSha>`（文本，unified=3）。
- 文件列表：`git diff --name-status`。
- 二进制/大文件：显示文件条目 + “binary/large”，不内联内容；Accept 仍按字节复制。
- `review` 事件记录 `baseSha`/`commitSha`/`branch`，Worktree 删除后仍可生成 diff。
- UI 使用现有 Monaco `CodeDiff`，文件选择器 + 文件状态（A/M/D/R）。

### 8.2 Accept（任务）

前置条件（全部满足，否则 409）：

1. 会话锁已获取；无执行中的流。
2. Task.status = `completed`；review = `pending`。
3. 所有依赖任务 review = `accepted` 或 `not_applicable`。
4. 任务自身 `declaredFiles` 非空（verify 等空 diff 任务自动 `not_applicable`）。

流程（带崩溃日志）：

```text
1. 读取任务 diff 文件列表 + base 内容 hash（git 文件用 commit，ignored 文件用 manifest）
2. 冲突预检：projectDir 当前 hash == base hash ?
   - 不等 → 409 file_modified（除非 force）
3. 敏感策略检查（§5.3）
4. 备份受影响文件到 backups/<taskId>/
5. 写 meta.operation = { opId, type:'accept', taskId, files, backupDir, prevAcceptedSha, prevAcceptedOrder, stage:'prepared' }（fsync）
6. cherry-pick 任务 commit 到 accepted（stage='accepted-branch'）
7. 逐文件写入/删除（保留字节/CRLF）
7b. 可选 Accept 后 preflight：`AGENTHUB_ACCEPT_PREFLIGHT=on` 时在 projectDir 跑 `scripts.{test,build,lint}`；失败恢复备份 + accepted
8. 更新 meta.acceptedSha + acceptedOrder.push(taskId)；stage='applied'
9. Task.trace 追加 review accepted；stage='done'；清 meta.operation
10. worktree 可删除，Task.workspacePath=null；branch/commit 保留
```

- 崩溃恢复按 stage 裁决：
  - `prepared` / `accepted-branch`：回退 accepted、恢复 backup、清 operation（projectDir 未写或可恢复）。
  - `applied`：projectDir/accepted 已完成，只补写 review accepted 并清 operation；**不回滚**。
  - `done`：直接清残留 operation。
- **绝不猜测“可能已完成”而前滚**：只有 stage=`applied` 才前滚收尾。
- cherry-pick 冲突 → 清 operation，返回 409 `MERGE_CONFLICT`；projectDir 未动。
- 若 operation 已清但 trace 未写：`taskId` 在 `acceptedOrder` 且 review 仍 pending → 补记 review accepted；不在 `acceptedOrder` 且 review accepted → 补记 rolled_back。幂等，不重复写。
- 多文件不是数据库事务；用备份 + 失败恢复实现“要么全成功，要么恢复”。
- Accept 是**文件级合入**，不承诺整个项目可构建；需要构建保证时开启 `AGENTHUB_ACCEPT_PREFLIGHT=on`，或把构建/测试作为 verify 任务。
- `force` 必须由 UI 二次确认；默认不覆盖外部修改。
- Accept 后 preflight 默认 **off**（避免每次 Accept 长时间构建）；对高风险项目建议开启。
- Accept 只处理任务 diff 中的文件，不扫描整个项目。

**空声明任务的 redo**：任务有改动但自身 `declaredFiles` 为空时，保持 `completed`（不回归 U1–U13 完成语义），review 仍 pending，但 `acceptBlockedReason='no_declared_files'`、`canAccept=false`。UI 提供“补声明后重做”；redo 路由只对该原因开放 `completed → pending`，并删除旧 branch/worktree、失效下游。普通 `completed` 任务仍不能 redo。

### 8.3 Reject（未 Accept 的任务）

前置：会话锁、Task.completed、review=pending。

```text
1. 若存在已 accepted 的下游 → 409（需先 rollback 下游或 cascade）
2. 找出下游 pending/blocked 任务 D(T)
3. 写 meta.operation = { opId, type:'reject', taskId, descendantIds, branch, worktree, stage:'prepared' }（fsync）
4. 删除 task worktree / branch；Task.workspacePath=null
5. 下游 D(T)：删除 worktree/branch，置 blocked，trace invalidated_by
6. Task -> failed，trace review rejected
7. 清 meta.operation
8. 若 phase=done 且有未完成任务 -> transitionPhase('execute')
```

- 不修改 `projectDir`，不修改 accepted。
- 崩溃恢复：启动时若 `meta.operation.type='reject'` 未完成，幂等重做第 4–6 步（分支已删则跳过），再清 operation；不会留下“branch 删除但 Task 仍 completed”的半状态。
- 下游已 accepted 必须先 rollback；Reject 不会静默回滚。
- 拒绝后任务可 redo；redo 路由必须先删除旧 worktree/branch、清 `workspacePath`，再从 pending 重建。
- 下游任务被失效时**物理删除其 worktree/branch**，避免 `handleExecution` 复活 blocked 时撞旧分支。

### 8.4 Rollback（已 Accept 的任务）

前置：会话锁、review=accepted。

```text
1. 找出下游任务 D(T)
2. 若 D(T) 中存在 accepted 且未传 cascade → 409 + 列表
3. 全量预检：收集 T + 需级联的 accepted 下游的所有 diff 文件；
   检查 projectDir 当前 hash == 各自“接受后 hash”
   - 任一不等 → 409 conflict
4. 备份所有受影响文件
5. 写 meta.operation = { opId, type:'rollback', taskId, files, backupDir, prevAcceptedSha, prevAcceptedOrder, stage:'prepared' }（fsync）
6. 按逆拓扑顺序反向应用 diff
7. 重建 accepted：从 base 按 `acceptedOrder` 中剩余任务的实际接受顺序 cherry-pick（排除 T 与失效下游）；更新 meta.acceptedSha/acceptedOrder；stage='applied'
8. 任一步失败（stage < applied）→ 恢复全部备份 + accepted/acceptedOrder 回 prev + 清 operation；返回 409
9. T -> failed，trace review rolled_back；下游 blocked/failed；Task.workspacePath=null；stage='done'；清 operation
10. 下游 worktree/branch 物理删除
11. phase=done -> execute
```

- “已 accept 的任务不被误回滚”：只有显式 rollback + 依赖检查/级联才会动它；Reject 不会静默回滚已 accept 任务。
- 回滚边界 = T + 下游 D(T)，不碰祖先/无关任务。
- 若下游 accepted 文件与 T 冲突，cascade 也会失败并列出冲突文件；绝不强行覆盖。
- 崩溃恢复按 stage 裁决：
  - `prepared`：恢复备份 + accepted/acceptedOrder 回 prev + 清 operation（projectDir 未写或已恢复）。
  - `applied`：projectDir/accepted 已完成，只补写 T failed/review rolled_back、下游 blocked、清 operation；**不回滚已完成的反向 patch**。
  - `done`：清残留 operation。

### 8.5 审查状态机

```text
pending ──accept──► accepted ──rollback──► rolled_back
   │
   └──reject──► rejected

rejected / rolled_back ──redo──► pending
```

- `not_applicable`：verify/无文件变更任务。
- `rejected`/`rolled_back` 的任务必须 redo 才能再次进入 pending。
- 所有转换写 `Task.trace`，不新增 DB 字段。

### 8.6 API 与 UI

新增（均需 `acquireSessionLock`，无锁 429）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/sessions/[id]/tasks/[taskId]/diff` | diff + 文件列表 + review 状态 + canAccept/canReject/canRollback |
| POST | `/api/sessions/[id]/tasks/[taskId]/accept` | `{force?, confirmSensitive?}` |
| POST | `/api/sessions/[id]/tasks/[taskId]/reject` | `{cascade?}` |
| POST | `/api/sessions/[id]/tasks/[taskId]/rollback` | `{cascade?}` |
| POST | `/api/sessions/[id]/accept`（可选） | 按拓扑顺序 Accept 所有 pending |

- 现有 `/api/sessions/[id]/files/accept` 保持为 artifact/legacy 沙箱接口，**不作为 U14 任务 Accept**。
- UI：
  - `TaskCard` 增加 review badge（待合入/已合入/已拒绝/已回滚/需补声明）与“Diff”按钮；需补声明时显示“补声明后重做”。
  - 新增 `TaskDiffDialog`：文件列表 + Monaco diff + Accept/Reject/Rollback + 冲突/敏感确认；`acceptBlockedReason` 时 Accept 禁用并展示原因。
  - `AgentPanel` 汇总“N 项待合入”。
  - 会话 done 消息改为“任务已完成，N 项改动待合入项目目录”。

---

## 9. `cleanupUndeclared` / 未声明文件迁移

U14 **不在主路径直接 `unlink` 普通未声明文件**；它把“清理”升级为“移出 + 可恢复”：

```text
quarantineUndeclared(worktree, ownDeclaredFiles, otherDeclaredFiles, sharedProjectDir, quarantineDir)
  1. 敏感路径先由 audit 判失败，不进入这里
  2. 普通 undeclared 文件（含他人声明的文件）移动到 backups/undeclared/<taskId>/<relative-path>
  3. 从 task worktree 删除（保证不进入 commit/Accept）
  4. 清空 undeclared 数组引用，trace 记 cleanedUndeclared
```

- **按任务自身 declared 过滤**：A 写了 B 声明的文件，也属于 A 的 undeclared，必须移出，不能靠批次并集洗白。
- 移动失败（占用/权限）→ 整批 failed；不能保证边界时绝不继续。
- 隔离区保留到会话删除；用户可检查/手工恢复，但不会自动写回 `projectDir`。
- `cleanupUndeclared` 仍保留为底层 unlink 原语，只在**显式 discard 整个工作区**时使用；生产主路径用 `quarantineUndeclared`。
- **绝不在共享 `projectDir` 调用**。

| 旧测试不变量 | U14 落点 |
|---|---|
| 1. 清理不属于任何批次的越界文件 | 任务 worktree 内移出普通 undeclared；trace `cleanedUndeclared` |
| 2. 不清理其他批次声明的文件 | 传 `otherDeclaredFiles`；在 A 的 worktree 中把这些文件**移出到隔离副本**（不删除、不进入 A 的 commit）；B 自己的 worktree 不受影响 |
| 3. 混合清理/保护 | 测试矩阵保留（移出 vs 保护/隔离） |
| 4. 文件不存在不崩溃 | 保留 |
| 5. 空输入 no-op | 保留 |
| 6. Windows 路径归一化 | `normalizePath` 测试保留 |
| 7. 清理后清空 `undeclared` | 保留；同时清空 audit 结果引用 |
| 8. 监控审查看不到越界文件 | 移出后再构造 monitoring prompt；测试断言 `undeclared=[]` |
| 护栏：共享 projectDir/子目录/祖先 | 保留并扩到 workspace root |
| 新增：symlink/junction 清理根 | 保留 `lstat` 拒绝；新增 workspace root guard 测试 |

Phase 2.2 把 `cleanupUndeclared` / `quarantineUndeclared` 移到 `execution/audit.ts`，旧测试迁移到 `tests/u14-workspace-cleanup.test.ts`；迁移完成后删除 `tests/execution-boundary-cleanup.test.ts` 中的旧副本（保留 3 个护栏用例）。

---

## 10. 生命周期与清理

| 场景 | 行为 |
|---|---|
| 任务成功 | 分支/worktree 保留到 Accept/Reject；`Task.workspacePath` 有效；review pending |
| 任务失败 | 分支/worktree 保留供诊断；不可 Accept；redo 删除重建 |
| 敏感/审计失败 | 敏感证据复制到 `backups/evidence/<taskId>`；删除 task worktree/branch；整批 failed |
| stop | 杀 CLI → 本批 in_progress/failed 回 pending → 删除本批 worktree/分支；accepted 不变 |
| delete | 杀进程 → 等锁 → 删除整个 workspace root → 清 legacy shadow-git → 删 DB；删除失败记录路径，启动 orphan 清理 |
| 崩溃/重启 | `reconcile` 把 in_progress 置 pending；按 DB 状态裁决 `activeBatch.taskIds`：**只删除 in_progress/pending 的 worktree/branch**；completed + review pending 保留，accepted 不变 |
| Accept/Rollback 崩溃 | 按 `meta.operation.stage`：`prepared` → 恢复备份 + accepted/acceptedOrder 回 prev；`applied` → 补写 review/DB 收尾，不回滚已完成写入；`done` → 清残留 |
| Reject 崩溃 | `meta.operation.type='reject'` 未完成 → 幂等重做删除 worktree/branch、Task failed/review rejected、下游 blocked，再清 operation |
| 会话删除时 worktree 占用 | 重试后记录 orphan；启动时按 sessionId 清扫；不阻塞 DB 删除 |

> 现有 `reconcile.ts` 的注释断言“AgentHub 无每任务 git 边界，半成品不清理”；U14 后该前提失效：启动时按 `activeBatch.taskIds` + Task.status 丢弃**半成品** worktree（in_progress/pending），已完成/待审查任务保留，避免误删可 Accept 的产出。

`meta.json` 关键字段：

```json
{
  "version": 1,
  "sessionId": "…",
  "projectDir": "D:/…",
  "baselineSha": "…",
  "acceptedSha": "…",
  "lastStableAcceptedSha": "…",
  "acceptedOrder": ["taskId…"],
  "activeBatch": { "acceptedSha": "…", "taskIds": ["…"] },
  "operation": null,
  "nodeModulesMode": "per-task-copy",
  "createdAt": "…"
}
```

启动清理：

- 扫描 `AGENTHUB_WORKSPACE_ROOT` 下的 session 目录；不在 DB `Session.id` 集合内的删除。
- 对存活 session：校验 `meta.json`/分支/worktree；缺失或损坏 → 任务 `failed` + trace `workspace_lost`，不 fallback 到 `projectDir`。
- 删除时拒绝 symlink 根；`git worktree prune` 后 `rm -rf` 兜底。

### 10.1 兼容与迁移（无 schema）

- `AGENTHUB_U14_ISOLATION=off`：完全走现有 `projectDir` + shadow-git 路径，行为不变。
- flag `on` 的旧会话：有 pending 任务时，从当前 `projectDir` 创建 workspace（复制已完成的旧产出），`Task.workspacePath` 写入；已完成任务标 `review=not_applicable`（无历史 diff），不显示 Accept。
- 旧 `Task.workspacePath` 指向不存在的旧工作区：任务 failed + `workspace_lost`，要求 redo；绝不回落共享目录。
- 不做 Prisma migration；`Task.workspacePath` 仅从 null 变为路径，再在清理时回 null。

---

## 11. Windows / Git 边界

| 问题 | 设计 |
|---|---|
| 路径长度 | 工作区根短路径；task worktree 绝对路径 >220 字符拒绝；目录名可用短 ID |
| CRLF | `core.autocrlf=false`，复制/写回保留字节；测试 CRLF 文件 |
| 文件锁 | Accept 写/删重试 3 次（100/300/900ms，`EBUSY`/`EPERM`/`EACCES`）；仍失败 409 `ACCEPT_FILE_LOCKED`；清理重试后留 orphan |
| 后台进程占用 worktree | 所有清理路径（Accept/Reject/Rollback、纠偏、redo、reconcile、session delete、启动恢复）已在 Phase 2.9 统一收拢到 `src/lib/u14/lifecycle.ts`（`tests/u14-cleanup.test.ts` 架构守卫禁止外部直调 `removeTaskWorktree*`）：删除前按 worktree 路径、task ID 与 Claude 编码项目路径回收进程树；遇 Windows 沙箱 `0o700` 受限缓存子目录无法递归删除时，支持同卷原子腾退至 `cleanup-pending/` 释放槽位同时在 `meta.json` 保留诚实的 `cleanup_pending` 记录；`writeGitExclude`（`src/lib/u14/exclusions.ts`）已排除 `__pycache__/`、`.pytest_cache/`、`.pytest-tmp/` 与真实 `.env*` 密钥文件，同时保留 `.env.{example,sample,template}` 模板文件 |
| symlink/junction | 复制只保留内部链接；Accept 拒绝 symlink；删除前 `lstat` 拒绝链接根 |
| Unicode/中文路径 | `execFileSync` 参数数组、无 shell；测试中文目录/文件名 |
| Git 不可用 | 启动/创建 workspace 时 `git --version` 预检；失败 fail closed，不回落共享目录 |
| Git hooks | `core.hooksPath` 指向空目录；私有仓库不执行用户 hook |
| 子模块/LFS | v1 不初始化子模块、不拉 LFS；记录 warning，Accept 只处理已存在文件 |
| 大文件/二进制 | diff 显示 binary；Accept 按字节复制；单文件/总大小上限（建议 5MB/50MB，可配置） |
| 磁盘满/复制失败 | 删除半成品工作区；任务 failed；projectDir 不变 |
| 复制性能 | 工作区创建超时 5 分钟；源码 >500MB 提示；`node_modules` per-task >2GB 默认 fail closed，可切 `none` |
| 并发 | 同 session 仍串行（session lock）；同批 task 默认最多 3 个并行；Accept/Reject/Rollback 也拿锁 |

---

## 12. 安全边界（必须写进 README）

- U14 是**任务型会话的写入隔离 + 审查边界**，不是安全沙箱；Agent 的原生 Bash/Read 仍可访问工作区外文件。
- `private` / 1v1 / @mention / regenerate 不在 U14 v1 隔离承诺内；它们仍可能直接写 `projectDir`。U14 v1 至少修掉空 `projectDir` 回落 `process.cwd()` 的应用源码风险。
- `node_modules` 采用 **per-task 复制**，不 junction 到 `projectDir`；Accept 永不写 `node_modules`。
- 真实 `.env*` 密钥文件永远不进入 git 提交且不 Accept（安全模板文件 `.env.example/.sample/.template` 保留在工作树中）；敏感配置改动需显式声明并确认。
- MCP `read_artifact` 的路径检查不是安全边界；U14 不把它当安全控制。
- 所有新 API 仍无认证；只在本机运行。

---

## 13. 观测与 Analytics

- `Task.trace` 新增 `review` / `merge_conflict` / `undeclared_cleaned` / `workspace_lost` 等事件；UI trace dialog 增加格式化。
- `Session.decisionTrace` 不变；Reject/Rollback 的 `done -> execute` 是转移表内合法边，不制造 conformance 漂移。
- 日志只带 session/task/workspace ID，不打印文件内容/密钥。
- 验收时固定一个会话记录 `sendEvent` 序列、`Task.trace`、`Session.decisionTrace`、DB 写入顺序、phase 转移、audit/monitor/preflight 结果，与重构前对比。

---

## 14. Phase 2 实施拆分（确认后）

### 2.1 特征测试基线

- 固定会话的 SSE 事件序列、Task.trace、decisionTrace、DB 写入、phase、audit/monitor/preflight。
- 保存 analytics DFG/conformance 基线。
- 先跑旧路径（flag off）与 U14 路径（flag on）对照。

### 2.2 顺带 P2（只抽叶子）

- `execution/pipeline.ts`：`handleExecution` 编排；
- `execution/audit.ts`：`auditBatchChanges` / `auditChangedFiles` / `cleanupUndeclared` / `quarantineUndeclared` / `failBatchForAudit`；
- `execution/quality-gates.ts`：schema → structured monitor → review → preflight；
- `execution/trace.ts`：Task.trace / review 事件 / decision trace 写入；
- 保留 `handleExecution` facade；不重排事件。

### 2.3 隔离实现

- `workspace/` helper：copy、private git、baseline manifest、accepted 分支、task dependency closure、meta/operation 日志。
- `executeTaskBatch` 增加 `workDirByTaskId` / `resolveWorkDir`；adapter/MCP/monitor/preflight 按 task workDir。
- `Task.workspacePath` 写入；失效 fail closed。
- 非 git 项目同路径（私有 git）；git 不可用 fail closed。
- `node_modules` per-task 复制（默认）或 none；不做 junction。
- 并发上限 `AGENTHUB_MAX_PARALLEL_TASKS`（默认 3）；同 session 串行。
- direct/private 空 `projectDir` 改 scratch，不回落 `process.cwd()`。

### 2.4 Diff / Accept / Reject / Rollback + UI

- 服务端生成 task diff（不依赖 `artifact:diff`）。
- diff/accept/reject/rollback API + operation 崩溃日志。
- TaskCard review badge + TaskDiffDialog + AgentPanel 汇总。
- 冲突/敏感确认/备份恢复。
- `accept all` 可选。

### 2.5 清理与边界

- stop/cancel/delete/startup reconcile。
- `git worktree prune`、orphan workspace 清理。
- Windows/CRLF/文件锁/路径长度。
- `cleanupUndeclared` 不变量迁移为 `quarantineUndeclared` 测试。
- 敏感证据目录权限与清理。

### 2.6 验收

- 3 次 golden path（isolation on）— **固定输入 Run6/7/8 3/3 `VERIFY_RESULT: PASS`**（2026-11-20，见 [固定输入验收报告](../reports/2026-11-20-u14-fixed-input-acceptance/README.md)）；修复前 Run1–3 的 0/3 见 [历史报告](../reports/2026-11-19-u14-closeout/README.md)。
- Accept 前 projectDir 源码 hash 不变；Accept 后正确写入 — 三次真实 CLI 均通过。
- Reject 后 projectDir 不变；Rollback 恢复；下游状态正确 — 三次真实 CLI 均通过。
- system verification 任务 — 三次均 PASS；验证失败时标 failed、阻止 done；上游纠偏/自动重跑与 waiting 区分已实现。
- analytics DFG/conformance 与基线一致 — 三次 state sequence 均为 `idle→align_pm→align_arch→exec→done`。
- `npm test` / `npm run build` / 改动文件 ESLint / UI 3100 — 已通过，Run8 UI 截图已存档。
- README / demo / legacy-inventory 更新 — 已同步。

---

## 15. 验收标准（可执行，任务型会话）

### 功能

- [x] 任务执行时 `projectDir` 源码树（含 node_modules，因 per-task copy）hash 不变。真实 CLI：执行后仍只有 baseline README。
- [x] Accept 后任务 diff 的文件按预期写入；普通未声明/他人声明文件被 quarantine，不写入。真实 CLI：index/app 各自只写自己的文件。
- [x] Reject 后 `projectDir` 完全不变；任务 failed 可 redo。真实 CLI：styles.css rejected，项目 diff 为空。
- [x] Rollback 已 accept 任务后，文件恢复；下游 accepted 需 cascade，否则 409。真实路径：app/index 非 cascade 回滚，index 回滚后 app blocked；正式 cascade 仍由单测覆盖。
- [ ] `Task.workspacePath` 指向真实 task worktree；会话删除后目录消失。（真实 worktree 已验证；会话删除未在本轮真实路径重走）
- [ ] Diff API 能在 worktree 删除后从 branch/commit 生成。（本轮在 Accept 前取 diff；Accept 后未重取）
- [x] 空 `declaredFiles` 且有实际改动的任务不能 Accept（U14 路径）。
- [x] 无文件任务（`files=[] && declaredFiles=[]`）为 `not_applicable`，不要求 Accept，且满足下游依赖；依赖重放跳过 ancestor/empty commit（`4c5a14f`）。
- [x] 系统验证失败任务标 failed，阻止 `transitionPhase(done)`（`4c5a14f`）。
- [x] Accept 检查传递依赖图，不能绕过待合入的上游代码（`e57006f`）。
- [x] 验证门以行尾 `VERIFY_RESULT: PASS|FAIL` 标记为准；验证失败 redo 清理旧 worktree，系统任务卡可重做（`e57006f` + 收尾批次）。
- [x] 验证任务按稳定 `verify-` ID 识别；合法 `VERIFY_RESULT: PASS` 放行；未启动的验证任务保持 pending/blocked（不误标 failed）；目录缺失但分支残留的旧工作树可清理（`6e16840` + 收尾批次）。

### 回归

- [x] 162+ 测试文件全绿；新增 U14 测试。当前 188 files / 1774 passed / 5 skipped。
- [x] `npm run build` 通过；改动文件 ESLint 0 error（仅既有 warning）。
- [x] UI 3100 已打开并截图；页面无可见错误，发现系统验证任务 no-file pending 的显示缺口。
- [x] U1–U13 的 UX/TODO 行为不回归（flag off 旧路径 + flag on 任务路径）。

### 审计/分析

- [ ] 敏感越界仍整批 failed，不写 result/completed；证据可查。
- [ ] 任务自身 declared 过滤后，他人声明的文件不会进入本任务 diff。
- [ ] audit unavailable 仍整批 failed。
- [ ] analytics DFG/conformance 与基线一致。

### Windows

- [ ] 中文路径、空格、超长路径、CRLF、文件锁、symlink 测试。
- [ ] `git worktree prune` 后无残留。
- [ ] 崩溃重启后 `activeBatch` 丢弃半成品，accepted 不变。

---

## 16. 已采纳的默认决策（Phase 2 按此实施）

### 16.1 Direct chat / private / @mention 是否纳入 U14 v1？

**建议：不纳入。** U14 v1 只隔离编排任务执行（group → alignment → task）。`private`/1v1/@mention/regenerate 没有 Task/diff/rollback 模型，仍然写共享 `projectDir`；如果它们也写代码，隔离承诺不成立。要覆盖它们需要“session draft + session-level Accept”，建议作为 **U14.1**。

- 选项 A（推荐）：U14 v1 任务级隔离；direct chat 保持现状并文档化；但至少修掉空 `projectDir` 回落 `process.cwd()`。
- 选项 B：U14 同时做 session draft；工期 +3–5 天，验收标准增加。

### 16.2 `node_modules` 怎么处理？

**建议：per-task 复制，默认开启；可切 `none`。**

- 选项 A（推荐）：每个 task worktree 从 `projectDir/node_modules` 复制一份；任务间完全隔离，`projectDir` 不被写；>2GB 或复制失败 fail closed，可切 `none`。
- 选项 B：不提供 `node_modules`；测试/构建可能需要用户自行安装；最快。
- 选项 C：会话级复制 + task 共享（不推荐；并行任务可互相破坏依赖目录）。
- 选项 D：junction 到 `projectDir/node_modules`（禁止；会写共享项目目录）。

Accept 了 `package.json`/锁文件时不自动安装依赖；UI 提示在 `projectDir` 重新 `npm install`。

### 16.3 已 Accept 任务的 rollback 是否 v1 必做？

**建议：v1 必做，但只支持显式 `cascade`。** 未 accept 的 Reject 是简单路径；已 accept 的 rollback 需要反向 patch + 下游级联 + 重建 accepted，是 U14 最有价值也最容易出错的部分。若想缩小 v1，可先做“Reject 未 accept 任务”，把 accepted rollback 放 U14.1；但 TODO 明确要求任务级回滚，建议不要砍。

### 16.4 开关默认值

**已执行：实现期默认 `off`，验收通过后翻 `on`，保留 `off` 逃生门。** 2026-11-26 用户决定默认 `on`；golden path + analytics 基线已完成。

---

## 17. 失败码与用户提示（草案）

| code | HTTP | 场景 | 提示 |
|---|---|---|---|
| `WORKSPACE_CREATE_FAILED` | 500 | 复制/初始化失败 | 无法创建隔离工作区，请检查磁盘/权限 |
| `WORKSPACE_LOST` | 409 | worktree/meta 缺失 | 任务工作区已丢失，请 redo |
| `GIT_UNAVAILABLE` | 500 | git 不可用 | 需要 git 才能启用隔离工作区 |
| `PATH_TOO_LONG` | 400 | 路径超限 | 请把 AGENTHUB_WORKSPACE_ROOT 指到更短路径 |
| `NO_DECLARED_FILES` | 409 | 有改动但 declared 为空 | 任务未声明文件，需补计划后 redo |
| `MERGE_CONFLICT` | 409 | 任务 cherry-pick 冲突 | 任务改动与依赖/其他任务冲突，请 redo |
| `ACCEPT_CONFLICT` | 409 | projectDir 文件被外部修改 | 文件已被修改，是否覆盖？ |
| `ACCEPT_SENSITIVE` | 403 | 敏感路径未确认 | 该文件需要显式确认/手工处理 |
| `ACCEPT_LOCKED` | 409 | 文件被占用 | 文件被其他程序占用，请关闭后重试 |
| `ROLLBACK_CASCADE_REQUIRED` | 409 | 下游已 accept | 需要级联回滚下游任务 |
| `ROLLBACK_CONFLICT` | 409 | 反向 patch 冲突 | 下游/外部已改动，无法安全回滚 |
| `ISOLATION_DISABLED` | 409 | flag off 调新 API | 隔离工作区未启用 |

---

## 18. 收尾批次契约（2026-11-19 冻结；代码已实现；固定输入真实 CLI 3/3 PASS）

> 代码与确定性 harness 已完成。2026-11-20 固定输入 Run6/7/8：三次全新 DB/项目，3 个代码任务 + 验证任务，依赖链 `index → styles → app → verify`，均 `VERIFY_RESULT: PASS`；隔离/Accept/Reject/Rollback/analytics 一致。2026-11-26 用户决定默认开启，`off` 保留为逃生门。实现映射：`verification.ts` / `verification-gate.ts` / `quality-gates.ts` / `u14-pipeline.ts` / `workspace.ts` / `retry-input.ts`。

### 18.1 验证结果

- 最后非空行 `VERIFY_RESULT: PASS|FAIL`；同值重复取最后，冲突/缺失/格式错误 FAIL。
- 正文和单项结论不参与判定；提示与 U14/legacy 共用解析器；`verification` trace 记录状态、原始标记、摘要。

### 18.2 完成门禁

- U14 与 legacy 共用；flag off 行为变化接受。
- 新验证/恢复执行缺少合法 PASS 就阻止 `done`；历史会话按原记录。

### 18.3 Preflight

- U14 在 task worktree 内跑；`EXPERIMENT_PREFLIGHT_VERIFY=on`；纠偏尝试先重做，通过质量门那次才 preflight；legacy 用 projectDir。

### 18.4 Redo 清理

- 成功 = 目录不存在 + Git 注册项不存在 + task 分支不存在。
- 任一项失败：`409 WORKSPACE_CLEANUP_FAILED`，保留任务状态和 `workspacePath`，不重置/不执行。
- 成功后才 pending + 清指针 + 执行。

### 18.5 质量门 parity / 三次验收

- 顺序 schema → monitor → correction / LLM review → preflight；纠偏重置任务、invalidate CLI、删旧 worktree、从 accepted + 依赖闭包重建，最多 3 次。两者共用 `runCompletionQualityGates`，U14 补 `start` trace。
- 确定性 parity harness 已通过（验证标记矩阵、redo 三段清理、gate 顺序、U14 纠偏事务）。
- 固定输入真实 CLI Run6/7/8 全部 PASS：隔离/审查/回滚机制通过、`VERIFY_RESULT: PASS`、执行后 Accept 前项目不变、最终回 baseline、analytics 状态序列与基线一致；详见 [验收报告](../reports/2026-11-20-u14-fixed-input-acceptance/README.md)。U14 已默认开启。

## 19. 一句话总结

**U14 不是“把项目复制一份”那么简单，而是把“执行边界、审查边界、回滚边界”同时落到任务级：Agent 在 task worktree 写，任务只看到 accepted + 自己的依赖，审计按自身 declared 过滤，Accept 才写 `projectDir`，Reject/Rollback 只动任务和下游。**
