# Legacy Inventory（历史包袱清单）

> 建立：2026-11-16 | 最后更新：2026-12-29（补记 `recommend-agents` / `/projects` 仅保留直链兼容）
>
> 删除/复用决策以 [TODO-NEXT](../TODO-NEXT.md) 为准；U14 设计见 [u14-isolated-workspace](u14-isolated-workspace.md)；Phase 2.9 见 [task-execution-contract](task-execution-contract.md)。本文件记录“仍在仓库中的历史保留项”与“已正式退役项”，避免新贡献者和 AI Agent 把遗留当主链路。

## 当前生产主链路

- **传输层**：统一 ACP v1（`AcpAdapter` + `src/lib/adapter/process-registry.ts` 外部进程注册表，覆盖 Claude Code / OpenCode / Codex 三助手）。
- **执行与隔离**：默认开启 U14（`src/lib/u14/*` + `src/lib/execution/u14-pipeline.ts` + `TaskContract` / `Proof of Done` / `u14/lifecycle.ts`）；任务级 Diff 审查由 `src/components/task-diff-dialog.tsx` 与 `/api/sessions/[id]/tasks/[taskId]/{diff,accept,reject,rollback}` 承载。
- **逃生门**：显式 `AGENTHUB_U14_ISOLATION=off` 时回退到共享 `projectDir` + `src/lib/execution/pipeline.ts` + `shadow-git`。

## 仍保留的历史项（按需/等迁移窗口处理）

| 项 | 位置 | 引入 / 变化 | 现状 | 处理建议 |
|---|---|---|---|---|
| 越界文件清理原语 | `src/lib/execution/audit.ts` 的 `cleanupUndeclared`（由 `services/execution.ts` facade 转出） | `b0e1969`（2026-06-26）引入自动删除；`67b8bd4`（2026-10-19）改为共享目录只告警 | U14 主路径使用 `src/lib/u14/workspace.ts` 的 `quarantineUndeclared`；`cleanupUndeclared` 仅保留为底层 unlink/护栏原语与单测覆盖 | 不要移除护栏；不要把 U14 的 quarantine 改回共享目录删除 |
| 旧 Set 差异 API | `src/lib/services/shadow-git.ts` 的 `getChangedFiles` / `getGitSnapshot` | `67b8bd4` / `3b73f38`（2026-10-19/20）引入 `getChangedFilesDetailed` + `GitEvidence` | legacy 逃生门 `execution/pipeline.ts` 只用 Detailed；旧包装被 ~10 个历史测试文件引用/mock | 标 deprecated，等下次专门收敛 legacy 审计测试时迁移删除 |
| 全局 Agent 状态列 | `prisma/schema.prisma` 的 `Agent.status` | 早期全局状态（2026-05-22 前后）；后改为 `SessionMember.status` | `/api/agents` 不 select、生产无写入；`sessions/[id]` 与 `members` 仍兼容 select | 等 schema 迁移窗口（U15）再 drop；不要用于 UI 状态 |
| `AppConfig` 凭据双写 | `src/lib/app-config.ts`、`api/config/import-provider`、`api/config/orchestrator` | Orchestrator 迁至 `Agent(isOrchestrator=true)` 后保留的向后兼容双写 | 首次迁移/fallback 仍读 `AppConfig` | 确认不再需要旧库自动迁移后再移除双写 |
| 历史受管配置目录启动清扫 | `src/lib/services/claude-cfg-maintenance.ts`、`claude-code-env.ts` 的 `sweepAgentClaudeConfigDirs` | ISSUE-027（2026-09-28）；2026-12-07 已摘出 `GET /api/agents` 热路径 | ACP 不再落盘配置目录；仅在 `src/instrumentation.ts` 启动时做一次历史残留出清 | 保留启动一次性清理一段时间，待老机器无旧目录后可整块移除 |
| 讨论摘要写端标记 | `src/lib/services/review.ts` 的 `[DISCUSSION_SUMMARY][STATUS:...]` | `ff6c9b8`（2026-06-14）；读取端已于 `0ef2470`（2026-11-16）移除 | `message-parser` / `context-builder` 仍识别与剥离该前缀 | 保持旧消息前缀兼容；待统一协议常量（P1）时再简化 |
| `EXPERIMENT_*` 研究开关 | `state-machine.ts`、`alignment.ts`、`structured-monitor.ts`、`preflight-verify.ts`、`experiments/p5/` | 2026-08~09 消融实验引入 | `EXPERIMENT_STRUCTURED_MONITOR` 已转正默认开；`EXPERIMENT_PREFLIGHT_VERIFY` 已被 Phase 2.9 验收命令取代（默认关） | 冻结到历史 tag 后可在主干撤除生产分支 |
| P5 报告旧政策文字 | `experiments/p5/report.ts` | `d29169b`（2026-09-21） | 保留实验当时历史口径 | 不改写历史实验结果 |
| LLM 建群角色推荐端点 | `src/app/api/sessions/recommend-agents/route.ts` | 2026-12-29（`ebbf585`） | `CreateGroupDialog` 已改打开预拉 `/api/agents` 秒开并默认勾核心 4 角色，前端已无调用方 | 暂保留 API 路由防外部脚本 404；确认无需求后可移除 |
| 重复「项目」卡片页 | `src/app/(dashboard)/projects/page.tsx` | 2026-12-29（`ebbf585`） | 已从主侧栏移除，统一收口到「工作区」(`/`)；页内按钮已统一复用 `CreateGroupDialog` | 保留直链防旧书签 404，不再新增独立创建逻辑 |
| 聊天动态建角色与 500 字文本质检 | `src/lib/services/agent-factory.ts`、`review.ts` 的 `reviewResult`、`planner.ts` 的 `analyzeScene`/`generateRoles` | 2026-12-29（`d6de952`） | 已从 `chat/route.ts`、`pm-confirm.ts`、`delegateToAgent` 等全部生产主链路断开，仅保留函数导出供历史单测覆盖 | 确认无需兼容调用后可整块归档删除 |

## 已完成退役清理的项（勿再寻找或重建）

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
