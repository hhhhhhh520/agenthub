# Legacy Inventory（历史包袱清单）

> 建立：2026-11-16 | 最后更新：2027-01-01（考古 Wave 0 + Wave 1 清理完成：归档 `experiments/p5/`、撤除 5 个 `EXPERIMENT_*` 开关与 `preflight-verify.ts`、移除已断联玩具残骸与 3 个 Vercel AI SDK 依赖、收口 `/projects` 与 `components-v2/`）
>
> 删除/复用决策以 [TODO-NEXT](../TODO-NEXT.md) 为准；U14 设计见 [u14-isolated-workspace](u14-isolated-workspace.md)；Phase 2.9 见 [task-execution-contract](task-execution-contract.md)。本文件记录“仍在仓库中的历史保留项”与“已正式退役项”，避免新贡献者和 AI Agent 把遗留当主链路。

## 当前生产主链路

- **传输层**：统一 ACP v1（`AcpAdapter` + `src/lib/adapter/process-registry.ts` 外部进程注册表，覆盖 Claude Code / OpenCode / Codex 三助手）。
- **执行与隔离**：默认开启 U14（`src/lib/u14/*` + `src/lib/execution/u14-pipeline.ts` + `TaskContract` / `Proof of Done` / `u14/lifecycle.ts`）；任务级 Diff 审查由 `src/components/task-diff-dialog.tsx` 与 `/api/sessions/[id]/tasks/[taskId]/{diff,accept,reject,rollback}` 承载。
- **逃生门**：显式 `AGENTHUB_U14_ISOLATION=off` 时回退到共享 `projectDir` + `src/lib/execution/pipeline.ts` + `shadow-git`。

## 仍保留的历史项（按需/等迁移窗口处理）

| 项 | 位置 | 引入 / 变化 | 现状 | 处理建议 |
|---|---|---|---|---|
| 旧 Set 差异 API | `src/lib/services/shadow-git.ts` 的 `getChangedFiles` / `getGitSnapshot` | `67b8bd4` / `3b73f38`（2026-10-19/20）引入 `getChangedFilesDetailed` + `GitEvidence` | legacy 逃生门 `execution/pipeline.ts` 只用 Detailed；旧包装被 ~10 个历史测试文件引用/mock | 标 deprecated，等下次专门收敛 legacy 审计测试时迁移删除 |
| 全局 Agent 状态列 | `prisma/schema.prisma` 的 `Agent.status` | 早期全局状态（2026-05-22 前后）；后改为 `SessionMember.status` | `/api/agents` 不 select、生产无写入；`sessions/[id]` 与 `members` 仍兼容 select | 等 schema 迁移窗口（U15）再 drop；不要用于 UI 状态 |
| `AppConfig` 凭据双写 | `src/lib/app-config.ts`、`api/config/import-provider`、`api/config/orchestrator` | Orchestrator 迁至 `Agent(isOrchestrator=true)` 后保留的向后兼容双写 | 首次迁移/fallback 仍读 `AppConfig` | 确认不再需要旧库自动迁移后再移除双写 |
| 历史受管配置目录启动清扫 | `src/lib/services/claude-cfg-maintenance.ts`、`claude-code-env.ts` 的 `sweepAgentClaudeConfigDirs` | ISSUE-027（2026-09-28）；2026-12-07 已摘出 `GET /api/agents` 热路径 | ACP 不再落盘配置目录；仅在 `src/instrumentation.ts` 启动时做一次历史残留出清 | 保留启动一次性清理一段时间，待老机器无旧目录后可整块移除 |
| 讨论摘要写端标记 | `src/lib/services/review.ts` 的 `[DISCUSSION_SUMMARY][STATUS:...]` | `ff6c9b8`（2026-06-14）；读取端已于 `0ef2470`（2026-11-16）移除 | `message-parser` / `context-builder` 仍识别与剥离该前缀 | 保持旧消息前缀兼容；待统一协议常量（P1）时再简化 |
| `/projects` 与 `/projects/[id]` 兼容壳 | `src/app/(dashboard)/projects/{page,[id]/page}.tsx` | 2026-12-29 收口侧栏，2027-01-01 降级为重定向壳 | `/projects` 服务端重定向至 `/`；`/projects/[id]` 重定向至 `/chat?session=<id>` | 仅保留防旧书签 404，不再扩展业务 UI |

## 已完成退役清理的项（勿再寻找或重建）

- **P5 消融实验套件、5 个 `EXPERIMENT_*` 开关与 `preflight-verify.ts`**（2027-01-01 考古 Wave 1）：完整归档至 Git 标签 `archive/p5-ablation-experiments`，主干已移除 `experiments/p5/`、`src/lib/services/preflight-verify.ts` 及全部 `EXPERIMENT_*` 生产分支。
- **已断联玩具时代残骸、冗余路由与 3 个 Vercel AI SDK 依赖**（2027-01-01 考古 Wave 0/1）：移除 `agent-factory.ts`、`isCreateAgentIntent`、`reviewResult`、`analyzeScene`/`generateRoles`、`cleanupUndeclared`、`opencode-readonly-hint.tsx`、`project-permissions.ts`、`/api/sessions/recommend-agents`、`/api/sessions/[id]/agents`（已归并 `/members`）、`src/components-v2/`（`AppSidebar` 迁至 `src/components/app-sidebar.tsx`）；`llm-connection.ts` 改为原生 `fetch` 并卸载 `ai`、`@ai-sdk/anthropic`、`@ai-sdk/openai`。

- **旧 CLI 适配器与 `AGENTHUB_AGENT_TRANSPORT`**（2026-11-25 `9be4f77`）：`claude-code-adapter.ts`、`opencode-adapter.ts` 已删除，统一 ACP-only。
- **旧 CLI 进程池、配置指纹与 `shell: true` 防护**（2026-12-07 P1）：`process-registry.ts` 中 `getOrCreate`/`spawnProcess`/`send`/FIFO 锁/`readRound`/`readNdjsonRound`/`permissionCache`/`promptAsArg`/`buildConfigHash`、适配器 `getSpawnConfig()`、`arg-safety.ts`、`resume-id.ts:normalizeLegacySessionId` 已彻底移除。
- **2026-05 `workspaces/<sessionId>` 沙箱与死内联 Artifact 残链**（2026-12-07 P2）：`src/lib/workspace.ts`、`api/deploy`、`api/sessions/[id]/files/{accept,[filename]}`、`code-diff.tsx`、`web-preview.tsx`、`src/utils/parser.ts`、`ui/collapsible.tsx` 及依赖 `@monaco-editor/react`、`dompurify`、`uuid` 已移除。
- **原型期 `LLMAdapter` 类**（2026-12-07 P2）：`detectUseAnthropic` 已迁入 `src/lib/llm-connection.ts`，`src/lib/adapter/llm-adapter.ts` 已删除。
- **复活复用的列**：`prisma/schema.prisma` 的 `Task.workspacePath` 已被 U14 正式复用存储 task worktree 路径（非遗留）。

## 不要误删的“看起来像包袱”

- `src/lib/services/sensitive-paths.ts`：写审计的敏感路径清单，生产在用。
- `src/components/file-card.tsx` 与 `src/lib/url-safety.ts`：聊天附件下载卡片仍在用。
- `detectUseAnthropic`（已迁至 `src/lib/llm-connection.ts`）：连接测试在用。
- `shadcn` 依赖：`src/app/globals.css` 里有 `@import "shadcn/tailwind.css"`。
- CAS、取消状态、U14 `meta.operation` 启动恢复（不依赖开关）、历史「已自动清理」展示层改写：都有活跃消费者或数据安全保障。
