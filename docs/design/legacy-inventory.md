# Legacy Inventory（历史包袱清单）

> 建立：2026-11-16 | 状态：维护中
>
> 删除/复用决策以 [TODO-NEXT](../TODO-NEXT.md) 的 Phase 1–3 为准；U14 设计见 [u14-isolated-workspace](u14-isolated-workspace.md)。本文件只记录“是什么/为什么/何时处理”。
>
> 用途：解释仓库里那些“看起来像现行架构、实际已退役/未接线/仅测试使用”的代码，避免新贡献者和 AI Agent 把它们当成可复用基座。
>
> 原则：不为了“干净”盲目删除。先确认生产消费者、政策方向、U14/U15 依赖，再按触发条件处理。删除前先读本文件对应条目。

## 快速判断

- 生产主链路：`Session.projectDir` → CLI adapter（Claude Code / OpenCode）→ `execution.ts` → `shadow-git.getChangedFilesDetailed` → `auditBatchChanges`。
- 下面列出的项不在主链路上；其中 `cleanupUndeclared` 仍带文件删除能力，调用前必须读护栏说明。
- “无 import”不等于可安全删除：可能被动态 import、测试 mock、运行时字符串、Next.js 路由约定或外部脚本使用。

## 清单

| 项 | 位置 | 引入 / 退役 | 现状 | 处理建议 |
|---|---|---|---|---|
| 旧隔离工作区 | `src/lib/workspace.ts` | `9996fed`（2026-05-21）引入；`cb27594`（2026-05-28）移除调用 | 生产无调用；只有 `tests/workspace.test.ts` 覆盖 `diffFileLists`。实现基于 `process.cwd()` 整库复制 + mtime 审计，与当前 `Session.projectDir` 模型不兼容 | 不要作为 U14 基座（原因见 [U14 设计](u14-isolated-workspace.md) §2.2）。等 U14 测试迁移后删除；不要复用 |
| 越界文件清理原语 | `src/lib/services/execution.ts` 的 `cleanupUndeclared` | `b0e1969`（2026-06-26）引入自动删除；`67b8bd4`（2026-10-19）改为共享目录只告警 | 生产无调用；8 个旧测试 + 3 个护栏测试。函数会 `unlink` 文件；已加隔离根护栏：拒绝共享 `projectDir`、其祖先/子目录、symlink/junction 根 | 保留给 U14；U14 用 `quarantineUndeclared` 移出未声明文件（见 [U14 设计](u14-isolated-workspace.md) §9）。不要移除护栏 |
| 直连 SDK 适配器 | `src/lib/adapter/llm-adapter.ts` 的 `LLMAdapter` 类 | `7490bf1`（2026-05-19）引入；`28d32c4`（2026-05-27）改为 CLI-first | 类只在 4 个测试文件里使用；同文件 `detectUseAnthropic` 仍被生产 `src/lib/llm-connection.ts` 使用 | 这是产品决策，不是死代码清理。若直连 LLM 不再是 supported fallback：先把 `detectUseAnthropic` 拆到独立 helper，再删类。不要整文件删 |
| 位置参数 prompt 开关 | `src/lib/adapter/process-registry.ts` 的 `promptAsArg` | `4c1348d`（2026-06-09）引入；全仓从未在生产设为 `true` | 参与 `buildConfigHash`；仅 `tests/process-registry-refactor.test.ts` 设为 `true` | 删除会改变进程配置指纹，需单独一批 process-registry 清理并跑相关测试。当前保留，勿在新 adapter 使用 |
| 旧工作区字段 | `prisma/schema.prisma` 的 `Task.workspacePath` | 与 v2 schema / 隔离工作区同期（2026-05-21） | 只有 schema、migrations、`tests/database.test.ts` 引用；生产不读不写 | **U14 复用**存 task worktree 路径；保持 nullable，不做 schema 迁移 |
| 全局 Agent 状态 | `prisma/schema.prisma` 的 `Agent.status` | 早期全局状态（2026-05-22 前后）；后改为 `SessionMember.status` per-session | `/api/agents` 已不 select；更新路由不写；`reconcile` 只写 `SessionMember.status`；客户端圆点已于 2026-11-16 移除 | 列先保留（seed 仍写默认值）。等 schema 迁移窗口再 drop；不要再用它做 UI 状态 |
| 旧 Set 差异 API | `src/lib/services/shadow-git.ts` 的 `getChangedFiles` | 旧审计路径；`67b8bd4` / `3b73f38`（2026-10-19/20）引入 `getChangedFilesDetailed` + `GitEvidence` | 生产 `execution.ts` 只用 Detailed；旧包装被约 12 个测试文件引用/mock | 保留，标 deprecated。删除是测试语义迁移，不是一行删除；等下次专门收敛审计测试时做 |
| 整数字符串解析 | `src/utils/parser.ts` | `af9b15b`（2026-09-27） | 全仓无 import，也没有落盘测试 | 低优先级。可在独立小清理里删；不要和新功能混 |
| 未使用的 Collapsible | `src/components/ui/collapsible.tsx` | shadcn 脚手架（2026-05-27 存档中出现） | 无组件 import；`@base-ui/react` 仍被 avatar/button/dialog 等 10+ 组件使用 | 可保留为 UI primitive，也可在组件库清理时删；**不要**因此删除 `@base-ui/react` |
| 模拟部署端点 | `src/app/api/deploy/route.ts` | `4eed416`（2026-05-19） | 返回假 Vercel URL；无 UI 调用；`web-preview.tsx` 仍用于 artifact 预览 | 产品决定：改 501“未实现”比假成功诚实；若 roadmap 有部署计划，保留路径 + 501 |
| P5 报告里的旧政策描述 | `experiments/p5/report.ts` | `d29169b`（2026-09-21） | 文字仍描述 `cleanupUndeclared` 自动清理；当前生产已改为只告警 | 这是受控实验 harness 的历史口径。加“历史政策”注记或按 run 参数生成；不要改写历史结果 |
| 讨论摘要读取端 | `src/lib/services/context-builder.ts` 的 `buildDiscussionSummary` | `ff6c9b8`（2026-06-14）前后出现；`6f315ce`（2026-06-23）Contract v1 改为 `task.result` 注入 | 读取端已于 2026-11-16 移除。**写端仍活着**：`review.ts:229` 仍写 `[DISCUSSION_SUMMARY]`；`message-parser` / `buildContextFromHistory` 仍兼容旧前缀 | 不要把整个“讨论摘要”当死代码删。写端、UI 展示、旧消息前缀兼容都要保留 |

## 不要误删的“看起来像包袱”

- `src/lib/services/sensitive-paths.ts`：写审计的敏感路径清单，生产在用；不要拿它直接做 MCP 读黑名单（它包含 `package.json` / `tsconfig.json` 等 agent 正常需要读的文件）。
- `detectUseAnthropic`：`llm-connection.ts` 的连接测试在用。
- `shadcn` 依赖：`src/app/globals.css` 里有 `@import "shadcn/tailwind.css"`，删了会坏样式。
- CAS、取消状态、研究开关（`EXPERIMENT_*`）、历史消息兼容、只读提示组件：都还有消费者或研究用途。
- `web-preview.tsx`：artifact 预览还在用；只有 `/api/deploy` 是孤儿。

## 退役协议（新增/替换路径时）

1. 替换主路径的同一个提交里，删除旧 API、旧测试、旧运行时文案；如果必须保留兼容层，标 `@deprecated` 并写移除条件。
2. 不把“死代码 + 行为变更 + schema 迁移”放进同一个提交。
3. 删除前跑：`npm test`、`npm run build`、改动文件 ESLint；涉及 agent 行为时再跑一次真实 golden path。
4. 文档只更新“当前基线”（README、TODO 当前状态、issue 当前结论）；历史快照（PROGRESS 历史行、旧实验报告）不要改写。
5. 发布前可用仓库外的 `inventory.cjs`（若存在）做一次 runtime-unreachable 人工审计；暂不把它做成 blocking CI 门禁，避免 Next.js 路由/动态 import 误报。
