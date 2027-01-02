# AgentHub Agent 规则

## 代码修改前

1. 读 `CLAUDE.md` 了解项目结构和关键规则
2. 新接手先读 `docs/START-HERE.md`（调用链 / 必读文件 / 改哪里）；词汇见 `docs/GLOSSARY.md`
3. 读 `issues/` 目录了解已知踩坑
4. 改聊天/任务面板/会话列表/智能体状态/等待态/引导前读 `docs/TODO-ux.md`（U1–U13 已完成；U14 为唯一执行架构，U15 待做）
5. Prisma 操作前确认 v7 API（不是 v5/v6）；schema 变更用 `npx prisma db push`（勿跑 migrate dev，会要求 reset 丢数据）

## 下一阶段（2027-01-01）

- ACP 三助手（OpenCode / Claude Code / Codex）是**唯一接法**：SDK 随项目，两个转接包在 `D:\agenthub-acp`，启动时不联网下载。三助手均支持 `default` 逐次确认与 `auto`（2026-12-07 P0 已解除 OpenCode `default` 误锁）；Codex 任意工具白名单按方案 C 接受差异（仅策略提示，不宣称等价）。证据见 `docs/reports/2026-11-22-acp-three-agent-acceptance/`。
- U14（隔离工作区 / 任务级回滚 / 任务级 Diff Accept）是**唯一执行架构**（原 `AGENTHUB_U14_ISOLATION=off` 与共享目录旧路径已于 Wave 3 退役）；删除 worktree 前统一经 `src/lib/u14/lifecycle.ts` 清理进程树与 Windows CWD 孤儿进程。
- **Phase 2.9（任务执行可信化）已落地 v1 并完成定向回退复验**：单任务须经 `TaskContract` + `Proof of Done`（`reviewing → completed` + `proof.json`）才标 `completed`；跨栈验证失败优先按 `VERIFY_TARGETS` 定向重置失配上游子集（无标记回退全量上游）；worktree 清理严禁外部直调 `removeTaskWorktree*`。**仍不宣称可零人工介入自主完成大型复杂项目，也不宣称三家工具限制完全等价**。设计见 `docs/design/task-execution-contract.md`，复验见 `docs/reports/2026-12-07-targeted-rollback-eval/`。
- **Phase 2.10/2.11、底盘审查、小团队闭环、Quiet Studio、Windows 启动器、跨层接缝清零与首轮老库压测修复（见 `docs/TODO-NEXT.md` 与 `CLAUDE.md`）**：PR #2 已合入 `master`（`97a3f0c`，主线 CI 全绿）。Batch 1–3 与 B1/B2 加固（`c5303cf`）、全仓 30 项底盘审查清零（`76a38fe`/`63bb917`/`b4d15e1`）、交付质量三件套（`44326c4`）、阶段 B 账本/预算熔断/90m 队列租约/项目记忆与抽屉（`49f3c0c`/`dce8149`）、一键拓扑 `Accept All` 建分支 + 无锁 `Mid-flight Steer`（`33881c3`）、B4-Go 全 OpenCode Go 0 修补全栈 100% 全绿实证（`6dd38e8`）、小团队局域网双口令门禁/无密钥团队模板/签名 Webhook（`7c6fffa`）、任务 DAG + Quiet Studio P0/P1 全站升级（`b1bd0ed`/`422c5e6`）、Windows 一键启停/桌面图标/品牌 Favicon（`4a955e1`/`0f87b02`）、日常桌面工作流调优（`1f8b26a`）、6 项主流程逻辑漏洞修复（`2d0222f`）、23 项跨层接缝审计清零（`926f2ad..0f87b02`，报告见 `docs/reports/2026-12-27-cross-layer-seam-audit/README.md`）、首轮存量老库硬改造压测与 5/5 缺口闭环（`8fba4e0`/`26f67f7`，报告见 `docs/reports/2026-12-28-brownfield-interview-eval/README.md`）及 **Phase 2.11 #1/#2/#3**（`ebec634`/`86417c2`/`ababf67`）、**运行统计重构与上半身交互瘦身**（`bee18cc`/`ebbf585`）及 **编排路由与协议现代化**（`d6de952`：清晰需求直达架构师、闲聊单跳直回、砍空群编角色/聊天劫持捏角色与委派旧质检、SSE 实时驱动看板、`decision-llm` JSON 约束与 `verify-*` MCP 通道）及 **HomeRail 6 包 TS Monorepo 实战验收与 4/4 缺口闭环**（`383db45`，报告见 `docs/reports/2026-12-29-monorepo-homerail-eval/README.md`，Phase 2.11 #4 已拍板搁置）、**三包 Monorepo 压测 Batch 1 + P1-1/P1-2 + P2-1~4 修复**（`559903e`/`f84b1a4`）及 **全仓代码考古 Wave 0–3 清理瘦身**（`6e8c29e`/`5a8917a`/`bef5d42` + Wave 3：归档 `experiments/p5/` 至标签 `archive/p5-ablation-experiments` 并清理本地产物、卸载 Vercel AI SDK、解除 U14 空转 Gate 2、瘦身 `ProcessRegistry`、`buildMCPConfig` 直返 `McpServer[]`、统一 `architect-plan` 编译链并退役 `decomposeTasks`/`callLLM`、清掉 `permission-mode` 空壳/`<!-- artifact: -->` 死解析/`[DISCUSSION_SUMMARY]` 写端/`AppConfig` Raw SQL 双写与 CC-Switch 隐式劫持/`claude-cfg-maintenance`，以及 **Wave 3 战略清仓**：彻底退役 `AGENTHUB_U14_ISOLATION=off` 旧执行栈 `pipeline.ts`/`quality-gates.ts`/`shadow-git.ts`/`structured-monitor.ts`/`buildMonitoringPrompt` 与 12 处双轨分支并顺手修复 U14 B1 CAS 空批缺陷、移除首页重复 `ChatFab`（保留 `/analytics/diagnostics`）、解除 `'架构师'` 与 `SessionMember.role='orchestrator'` 硬编码绑定、移除 `seed.ts` 讯飞预设并归档 12 份 2026-10 handoff 至 `docs/archive/handoffs/`）均已落地；全量基线 **197 文件（195 passed / 2 skipped）/ 1,691 passed / 2 skipped（覆盖率 Lines 85.80% / Branches 72.25% / Funcs 88.81% / Stmts 82.97%），`npm run build` ✓，Playwright E2E 13/13 ✓**；U14 事件驱动并发池（`concurrent-pool.ts`）、Mac/Linux POSIX 进程树（`posix-process-tree.ts`）、Unix 一键启停、`Dockerfile`/`docker-compose.yml` 与 Linux CI 门禁均已落地（v0.2.0 备妥）；仍不做三平台等价或超大型存量库全自动交付声明。
- `ProcessRegistry` 仅承载 ACP 外部进程生命周期；已退役历史模块与保留项以 `docs/design/legacy-inventory.md` 为准，勿重新引入。接手先读 `docs/TODO-NEXT.md` 与 `CLAUDE.md`。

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
