# AgentHub Agent 规则

## 代码修改前

1. 读 `CLAUDE.md` 了解项目结构和关键规则
2. 新接手先读 `docs/START-HERE.md`（调用链 / 必读文件 / 改哪里）；词汇见 `docs/GLOSSARY.md`
3. 读 `issues/` 目录了解已知踩坑
4. 改聊天/任务面板/会话列表/智能体状态/等待态/引导前读 `docs/TODO-ux.md`（U1–U13 已完成；U14 为唯一执行架构，U15 待做）
5. Prisma 操作前确认 v7 API（不是 v5/v6）；schema 变更用 `npx prisma db push`（勿跑 migrate dev，会要求 reset 丢数据）

## 当前架构与基线（2027-01-02，v0.2.0）

- **唯一接入与执行架构**：ACP v1 三助手（OpenCode / Claude Code / Codex，转接包位于 `AGENTHUB_ACP_HOME`，启动时不联网下载）是**唯一接法**；U14 隔离工作区 + 事件驱动并发池（`concurrent-pool.ts`）+ `TaskContract` / `Proof of Done`（`reviewing → completed` + `proof.json`）+ 多轮同步（`workspace-sync.ts`）是**唯一执行架构**（原 `AGENTHUB_U14_ISOLATION=off` 旧执行栈已退役）。
- **已验证基线（`master @ 1210981`）**：全量 Vitest **204 文件（202 passed / 2 skipped）/ 1,723 passed / 2 skipped**，`npm run build` ✓（30/30 路由 + Proxy），Playwright E2E 13/13 ✓，Windows + Linux 3-Job CI（Run `#53262600710`）全绿。三类实战验收、Mac/Linux/Docker 跨平台分发、代码考古 Wave 0–3 与 2027-01-02 全仓 32 项潜伏缺陷排雷（Batch A–D）详情见 `docs/TODO-NEXT.md` 与 `PROGRESS.md`。
- **诚实边界与禁止回归**：仍不宣称三家工具限制完全等价（Codex 任意工具白名单按方案 C 为策略提示）或超大型存量库零介入全自动交付；`ProcessRegistry` 仅承载 ACP 外部进程生命周期；删除 worktree 严禁绕过 `src/lib/u14/lifecycle.ts`；已退役模块见 `docs/design/legacy-inventory.md`，勿重新引入。

## UX 身份与权限红线

- Agent 身份、OpenCode 权限、CLI session 失效的统一入口与红线见 `CLAUDE.md`「UX 身份与权限不变量」。
- 不要绕过 `buildAgentSystemPrompt` / `invalidateAgentCliSessions` 另写一套。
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
