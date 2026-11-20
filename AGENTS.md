# AgentHub Agent 规则

## 代码修改前

1. 读 `CLAUDE.md` 了解项目结构和关键规则
2. 新接手先读 `docs/START-HERE.md`（调用链 / 必读文件 / 改哪里）；词汇见 `docs/GLOSSARY.md`
3. 读 `issues/` 目录了解已知踩坑
4. 改聊天/任务面板/会话列表/智能体状态/等待态/引导前读 `docs/TODO-ux.md`（U1–U13 已完成；U14 已实验实现但默认 off；U15 待做）
5. Prisma 操作前确认 v7 API（不是 v5/v6）；schema 变更用 `npx prisma db push`（勿跑 migrate dev，会要求 reset 丢数据）

## 下一阶段（2026-11-18）

- U14（隔离工作区 / 任务级回滚 / 任务级 Diff Accept）已在 `feature/u14-isolated-workspace` 实现，入口 `src/lib/u14/` + `src/lib/execution/u14-pipeline.ts`；收尾批次代码与确定性 parity harness 已完成；固定输入真实 CLI Run6/7/8 **3/3 PASS**（隔离、Accept/Reject/Rollback、验证门、analytics 一致）；**默认 `AGENTHUB_U14_ISOLATION=off`，是否翻 on 等用户明确决定**。
- 接手先读 `docs/TODO-NEXT.md` Phase 2.7：`VERIFY_RESULT` 行尾标记与 U14/legacy 完成门禁、redo 三段清理、质量门 parity、验证失败上游纠偏、长任务 heartbeat 已实现；真实验收见 `docs/reports/2026-11-20-u14-fixed-input-acceptance/`。
- 默认路径仍是直接写 `Session.projectDir`；只有 flag on 的任务型会话走隔离 worktree。

## UX 身份与权限红线

- Agent 身份、OpenCode 权限、CLI session 失效的统一入口与红线见 `CLAUDE.md`「UX 身份与权限不变量」。
- 不要绕过 `buildAgentSystemPrompt` / `resolveSessionPermissionMode` / `invalidateAgentCliSessions` 另写一套。
- 系统提示文案变更必须在 `src/lib/system-events.ts` 做历史展示改写/标记；禁止修改 `Message.rawContent`。

## CI 门禁（GitHub Actions）

改动的 .ts/.tsx 必须过 eslint 0-error（tests/ 的 no-explicit-any 已放宽）；phase 写入架构守卫会拦截绕过 state-machine 的写法。test job 跑 windows-latest（测试是 Windows 平台假设）。详见 `CLAUDE.md`「CI 门禁」节与 `.github/workflows/ci.yml`。

## OpenCode CLI 兼容性（2026-11）

- 本机 opencode v2.2.5 已移除 `run --dir`：工作目录只靠 `spawn.cwd` + `PWD`，不要再加 `--dir`。
- 动态 agent 文件必须带 `--standalone`：后台服务会缓存 agent 列表，否则报 `Agent not found`。
- 决策/结构化调用要 `rawSystemPrompt`，不要套身份 + behavior 包装；工作目录用 `tmpdir()/agenthub-analysis`，避免加载项目 `AGENTS.md` 带偏 JSON 输出。

## 禁止行为

- 不要修改 `prisma/schema.prisma` 不了解关系
- 不要删除 `issues/` 目录的问题文档
- 不要在 `src/generated/` 下手动生成代码

## 依赖说明

- `@prisma/adapter-libsql` — Prisma v7 SQLite 适配器（必须）
- `@monaco-editor/react` — 代码 Diff 编辑器（客户端动态加载）
- `shadcn/ui` 组件在 `src/components/ui/`，通过 `components.json` 配置

## 环境变量

CLI 模式（默认）复用已有认证，无需额外配置。

Agent 通过 CC-Switch 导入或 Agent 级别配置（`agent.baseUrl`/`agent.apiKey`）。
CLI 可用性由 `detectCLIPlatform()` 自动检测，结果持久化到 Orchestrator Agent 记录。
