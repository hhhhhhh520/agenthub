# AgentHub Agent 规则

## 代码修改前

1. 读 `CLAUDE.md` 了解项目结构和关键规则
2. 新接手先读 `docs/START-HERE.md`（调用链 / 必读文件 / 改哪里）；词汇见 `docs/GLOSSARY.md`
3. 读 `issues/` 目录了解已知踩坑
4. 改聊天/任务面板/会话列表/智能体状态/等待态/引导前读 `docs/TODO-ux.md`（U1–U13 已完成；U14 已默认开启，`AGENTHUB_U14_ISOLATION=off` 可回退；U15 待做）
5. Prisma 操作前确认 v7 API（不是 v5/v6）；schema 变更用 `npx prisma db push`（勿跑 migrate dev，会要求 reset 丢数据）

## 下一阶段（2026-12-26）

- ACP 三助手（OpenCode / Claude Code / Codex）是**唯一接法**：SDK 随项目，两个转接包在 `D:\agenthub-acp`，启动时不联网下载。三助手均支持 `default` 逐次确认与 `auto`（2026-12-07 P0 已解除 OpenCode `default` 误锁）；Codex 任意工具白名单按方案 C 接受差异（仅策略提示，不宣称等价）。证据见 `docs/reports/2026-11-22-acp-three-agent-acceptance/`。
- U14（隔离工作区 / 任务级回滚 / 任务级 Diff Accept）默认开启，`AGENTHUB_U14_ISOLATION=off` 为逃生门；删除 worktree 前统一经 `src/lib/u14/lifecycle.ts` 清理进程树与 Windows CWD 孤儿进程。
- **Phase 2.9（任务执行可信化）已落地 v1 并完成定向回退复验**：单任务须经 `TaskContract` + `Proof of Done`（`reviewing → completed` + `proof.json`）才标 `completed`；跨栈验证失败优先按 `VERIFY_TARGETS` 定向重置失配上游子集（无标记回退全量上游）；worktree 清理严禁外部直调 `removeTaskWorktree*`。**仍不宣称可零人工介入自主完成大型复杂项目，也不宣称三家工具限制完全等价**。设计见 `docs/design/task-execution-contract.md`，复验见 `docs/reports/2026-12-07-targeted-rollback-eval/`。
- **Phase 2.10 P0、底盘审查与本地运行时增强（见 `docs/TODO-NEXT.md` 与 `CLAUDE.md`）**：Batch 1–3 与 B1/B2 两轮加固（`c5303cf`）已落地；2026-12-26 B3-Go 零人工修补 + 1 次「继续执行」走通 `done`（10/10 Proof PASS、9/9 拓扑 Accept、独立测试与 API/SSE 冒烟通过，UI 暴露生成应用 `CompareTray` 定位缺陷）。全仓底盘对抗式审查定位的 30 项缺陷（12 P0 / 13 P1 / 5 P2，含 MCP Windows `tsx` + `node` 直启方案 2）已按 **Batch A（`76a38fe`）/ Batch B（`63bb917`）/ Batch C（`b4d15e1`）全部清零**；随后落地 **Phase 2.10 交付质量三件套（`44326c4`：规格 `###`/编号 `##` 需求自动派生、MCP `submit_task_result` 独立结构化通道与业务型 2B 闭环、`scripts/browser-smoke.mjs` 真实无头浏览器布局/控制台验证左移）**与 **阶段 B 运行时增强（`49f3c0c`：不可变 Run/Attempt 账本 + ACP 用量与预算熔断、90 分钟可配执行上限 + 持久运行队列租约/心跳 + `GET /api/sessions/[id]/runs`、项目级 `.agenthub/{MEMORY.md,skills/*.md}` 与外置跨会话排坑记忆）**，全量基线 **198 文件（196 passed / 2 skipped）/ 1,780 passed / 4 skipped，`npm run build` ✓**。仍不做无依据的自主完成声明。报告：`docs/reports/2026-12-26-chassis-code-review/`、`docs/reports/2026-12-26-phase210-ab-eval-b3-go/`、`docs/reports/2026-12-25-mainstream-multi-agent-gap/`。
- `ProcessRegistry` 仅承载 ACP 外部进程生命周期；已退役历史模块与保留项以 `docs/design/legacy-inventory.md` 为准，勿重新引入。接手先读 `docs/TODO-NEXT.md` 与 `CLAUDE.md`。

## UX 身份与权限红线

- Agent 身份、OpenCode 权限、CLI session 失效的统一入口与红线见 `CLAUDE.md`「UX 身份与权限不变量」。
- 不要绕过 `buildAgentSystemPrompt` / `resolveSessionPermissionMode` / `invalidateAgentCliSessions` 另写一套。
- 系统提示文案变更必须在 `src/lib/system-events.ts` 做历史展示改写/标记；禁止修改 `Message.rawContent`。

## CI 门禁（GitHub Actions）

改动的 .ts/.tsx 必须过 eslint 0-error（tests/ 的 no-explicit-any 已放宽）；静态架构守卫会拦截绕过 state-machine 的 phase 写入、绕过 `u14/lifecycle.ts` 的 worktree 清理、循环依赖、跨层反向 import 以及单文件超 800 行膨胀（`architecture-phase-guard` / `architecture-cohesion-coupling`）。test job 跑 windows-latest（测试是 Windows 平台假设）。详见 `CLAUDE.md`「CI 与平台门禁」节与 `.github/workflows/ci.yml`。

## 禁止行为

- 不要修改 `prisma/schema.prisma` 不了解关系
- 不要删除 `issues/` 目录的问题文档
- 不要在 `src/generated/` 下手动生成代码

## 依赖说明

- `@prisma/adapter-libsql` — Prisma v7 SQLite 适配器（必须）
- `@agentclientprotocol/sdk` — ACP v1 客户端 SDK（唯一传输层）
- `tsx` — 内置 MCP Server 运行时（`buildMCPConfig` 由 `process.execPath` 直调 `node_modules/tsx/dist/cli.mjs`）
- `shadcn/ui` 组件在 `src/components/ui/`，通过 `components.json` 配置

## 环境变量

CLI 模式（默认）复用已有认证，无需额外配置。

Agent 通过 CC-Switch 导入或 Agent 级别配置（`agent.baseUrl`/`agent.apiKey`）。
CLI 可用性由 `detectCLIPlatform()` 自动检测，结果持久化到 Orchestrator Agent 记录。
