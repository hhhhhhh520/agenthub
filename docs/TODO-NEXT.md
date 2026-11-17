# AgentHub 下一阶段 TODO（2026-11-17）

> 状态：待执行 | 基线 HEAD：`0ef2470`（2026-11-16 清理提交） | 基线：**162 files / 1687 passed / 3 skipped**，`npm run build` ✓
>
> 接手顺序：先读本文件 → [`docs/design/legacy-inventory.md`](design/legacy-inventory.md) → `AGENTS.md` / `CLAUDE.md`。
>
> 红线：**U14 未明确批准前不实现隔离/回滚**；不启动 P2–P6 独立重构；不改 Prisma 字段/迁移，不改 `Message.rawContent`。

## 原则

- 先降“找路”成本，再降“改路”成本。
- 不做独立大重构；让 U14 成为执行层重构的载体。
- 每个阶段有 gate；不达标不进入下一阶段。

## Phase 0 — NOW（1–2 天，零运行风险）

### 0.1 入口文档

- [ ] 写 `docs/START-HERE.md`
  - 5 分钟产品模型与调用链：浏览器 → chat route → chat-router → 决策 → 对齐 → 执行 → adapter → 审计
  - 12 个必读文件及阅读顺序
  - “改哪里”表：UI / 对齐 / 执行 / 审计 / adapter / MCP / analytics
  - 当前文档 vs 历史文档（PROGRESS、handoffs、roadmap、experiments 按需）
- [ ] 写 `docs/GLOSSARY.md`
  - `phase / phaseStep / State / Action / Task.status / Member.status`
  - `decisionTrace / Task.trace / AgentProcessEvent`
  - `alignment / discussion / review / structured monitor / preflight / audit`
  - `correction / replan / redo`
  - `session / CLI session / member / agent`
- [ ] 写 `tests/README.md`
  - 按 `core-flow / adapters / audit / ui / infra / experiments` 分组
  - 标明 `experiments/p5` 不在 `npm test` 内
- [ ] 更新 `docs/README.md`：顶部指向 START-HERE / TODO-NEXT / Legacy Inventory
- [ ] 加一个简单的文档链接检查（脚本或测试）

**Gate**：找一个不了解项目的人或 AI，按文档 **2 小时内**画出完整调用链，并能回答“改 UI / 改审计 / 改 adapter 分别去哪”。

### 0.2 真相对齐

- [ ] 逐条核对 README 的功能声明，标出证据（测试 / golden path / demo）
- [ ] Diff Accept/Reject：确认当前是否真的会触发；不触发就标记为 U14，或从 README 去掉
- [ ] 真实 CLI stop：跑一次停止测试，记录结果
- [ ] schema 纠偏系统事件：统计 2–6 条噪音，决定修还是文档化

**Gate**：README 不再包含“代码里没有、demo 里也没发生”的功能。

## Phase 1 — U14 设计（2–3 天，需要明确批准）

- [ ] 写 `docs/design/u14-isolated-workspace.md`
- [ ] 明确隔离单位：session / batch / task
- [ ] 选型：git worktree 还是临时 clone；base commit 怎么选
- [ ] **非 git 项目 fallback**：demo 目录可能不是 git repo，必须支持或明确报错
- [ ] worktree 位置：不要在 `projectDir` 内被 shadow-git/审计扫到
- [ ] `Task.workspacePath` 复用：不要删该字段，用它存 worktree 路径，避免 schema 迁移
- [ ] Diff Accept/Reject：diff 怎么生成、怎么合并、冲突怎么处理
- [ ] 任务级回滚：回滚边界、下游任务、已 accept 的任务
- [ ] `cleanupUndeclared` 的 8 个旧测试不变量怎么迁进 U14
- [ ] 旧 `workspace.ts` 为什么不能直接用：`process.cwd()` 整库复制 + mtime 审计
- [ ] 失败 / 取消 / stop / session delete 的 worktree 清理
- [ ] Windows 路径长度、CRLF、文件锁、`git worktree prune`
- [ ] 验收标准：共享 `projectDir` 不被写；回滚可用；Diff Accept 真实触发；golden path 通过；analytics DFG/conformance 不变

**Gate**：用户确认设计后才进入 Phase 2。**不拍板就停在 Phase 0。**

## Phase 2 — U14 实施（1–2 周）

### 2.1 先写特征测试（P2 的前提）

- [ ] 固定一个会话，记录重构前的 `sendEvent` 序列、`Task.trace`、`Session.decisionTrace`、DB 写入顺序、phase 转移、audit / monitor / preflight 结果
- [ ] 保存 analytics 基线：固定会话的 DFG / conformance

### 2.2 顺带做 P2（只抽叶子步骤）

- [ ] 拆 `src/lib/execution/pipeline.ts`：`handleExecution` 只保留编排
- [ ] 拆 `audit.ts`：`auditBatchChanges` / `cleanupUndeclared` / `failBatchForAudit`
- [ ] 拆 `quality-gates.ts`：schema → structured monitor → review → preflight
- [ ] 拆 `trace.ts`：task trace / decision trace 写入
- [ ] 保留 `handleExecution` facade；不重排事件
- [ ] 每拆一步，跑特征测试对比

### 2.3 隔离实现

- [ ] worktree/temp clone helper
- [ ] adapter 的 `workDir` 指向隔离目录
- [ ] shadow-git / audit 读取隔离目录
- [ ] `Task.workspacePath` 写入实际路径
- [ ] 非 git fallback 或明确错误
- [ ] 并发限制：同一 session 仍然串行

### 2.4 Diff Accept / Reject + 回滚

- [ ] 生成 `artifact:diff` 或等价 diff 结构
- [ ] `/api/.../accept` 应用变更
- [ ] `/api/.../reject` 丢弃变更
- [ ] UI 的 Accept/Reject 按钮真实接线
- [ ] 冲突检测与提示
- [ ] 任务级回滚：单任务 / 下游任务
- [ ] 已 accept 的任务不被误回滚

### 2.5 边界与清理

- [ ] stop / cancel：杀 CLI + 清 worktree
- [ ] session delete：清所有 worktree
- [ ] 启动 reconcile：清残留 worktree
- [ ] Windows 路径/CRLF/文件锁
- [ ] `git worktree prune`
- [ ] 失败任务不留下半成品目录

### 2.6 验收

- [ ] 3 次 golden path 全过
- [ ] 共享 `projectDir` 在 Accept 前完全不变
- [ ] Reject 后项目目录无变化
- [ ] 回滚后任务/下游状态正确
- [ ] analytics DFG/conformance 与基线一致
- [ ] `npm test` / `npm run build` / 改动文件 ESLint / UI 3100 检查
- [ ] 更新 README / demo 脚本 / `legacy-inventory`
- [ ] 提交并推送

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

**停在 Phase 0，不做 Phase 2–P6。**

当前代码能跑、测试全绿、demo 可用；没有 U14 作为载体，独立重构只会增加风险和维护面。
