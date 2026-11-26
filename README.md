<div align="center">

# AgentHub

**IM 风格的多 Agent 协作平台** — 在聊天里拉起一支 AI 团队，Orchestrator 负责选人、拆任务、监督、纠偏。

[English](README.en.md) | 简体中文

[![CI](https://github.com/hhhhhhh520/agenthub/actions/workflows/ci.yml/badge.svg)](https://github.com/hhhhhhh520/agenthub/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.1.0-blue)](package.json)
[![Tests](https://img.shields.io/badge/tests-1862%20passing-brightgreen)](tests/)
[![Next.js](https://img.shields.io/badge/Next.js-16-black)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)](https://www.typescriptlang.org)

![工作区首页](docs/screenshots/01-dashboard.png)

![发起 → 执行 → 复用](docs/screenshots/flow-storyboard.png)

</div>

## 演示

[![AgentHub 3 分钟演示](docs/demo/poster.jpg)](docs/demo/agenthub-demo-3min.mp4)

## 这是什么

AgentHub 是一个本地优先的多 Agent 工作区。你用聊天描述任务，Orchestrator 把任务拆给 PM、架构师、前端、后端、测试等角色；每个 Agent 通过 Claude Code 或 OpenCode CLI 在真实项目目录里读写代码。

它不是模型，也不是 IDE，而是 **agent CLI 之上的编排与边界控制层**：负责选人、拆任务、串行执行、文件边界审计、权限审批和失败重试。

**适合：** 已经在用 Claude Code / OpenCode，想让多个 Agent 围绕同一个仓库协作的开发者；尤其适合 Windows 用户（测试跑在 `windows-latest`）。

**不适合：** 需要多租户、企业权限或公网部署的团队——当前是单用户、本地运行，没有认证。

## 核心能力

- **多 Agent 编排** — 7 个预设 Agent（含 Orchestrator）；群聊、1v1、@ 提及。
- **先对齐再执行** — PM 确认需求 → 架构师拆解 → Agent 提问澄清；拆解失败 3 次硬停转人工。
- **Contract v1** — `<authoritative_input>`、`declaredFiles`、`outputSchema` 把 Agent 间的数据流和产物写成契约，而不是靠 prompt 自觉。
- **文件边界审计** — 每批任务后做影子 git diff；未声明的敏感路径让整批失败，普通越界只告警，共享目录文件不自动删除。
- **任务级隔离与审查（实验，默认关闭）** — `AGENTHUB_U14_ISOLATION=on` 时任务在私有 git worktree 执行，Accept 才写回 `projectDir`；支持任务级 Diff / Reject / Rollback。固定输入真实 CLI Run6/7/8 3/3 PASS；默认仍 off，是否打开由用户决定。
- **三助手适配（实验，默认关闭）** — Claude Code + OpenCode + Codex 统一抽象；设置 `AGENTHUB_AGENT_TRANSPORT=acp` 时走 ACP v1，未设置时保留旧 Claude/OpenCode 接法。Codex 只有 ACP 接法；转接程序安装在项目外，启动时不自动下载。
- **角色身份与权限护栏** — Agent 以角色名发言，不复述 CLI 身份；ACP 模式支持逐次确认，旧 headless OpenCode 仍以 auto 运行，身份/平台变更会清旧 CLI 会话。
- **会话管理** — 搜索、按项目/时间分组、重命名、首条消息自动标题、批量归档/删除。
- **可读的任务与系统事件** — 任务按批次/进度/系统校验分层，告警合并进右侧系统事件抽屉，trace 可下载；旧规则文案会标记为历史记录，原始内容保留。
- **新手引导** — Setup Wizard 完成后的 3 步 checklist、空工作区示例需求、对齐三拍说明和首次产物提示。
- **可停止、可恢复** — 同会话串行执行；stop/delete 会取消执行并等待进程真实退出；失败/阻塞任务可编辑后重做并级联下游。
- **流式与回放** — SSE 推送输出；过程事件落库，断线/刷新后按 seq 补发。
- **内联产物** — 代码块、Web 预览、文件卡片、Monaco Diff 预览；任务级 Accept/Reject 已实现（U14，默认关闭），artifact diff 仍未接线。

## 快速开始

**前置条件：** Node.js 20.19+，以及至少一个 AI CLI：

- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code)（`npm install -g @anthropic-ai/claude-code`）
- [OpenCode CLI](https://open-code.ai)（`npm install -g opencode`）
- Codex（可选；仅 ACP 接法使用，桌面版自带 `codex.exe` 即可复用）

> ACP 三助手接法是实验功能，默认关闭；两个 ACP 转接程序需单独安装到 `AGENTHUB_ACP_HOME`，
> AgentHub 启动时不会自动下载。详见 [ACP 设计](docs/design/acp-agent-transport.md)。

```bash
git clone https://github.com/hhhhhhh520/agenthub.git
cd agenthub
npm install
npx prisma db push
npx tsx prisma/seed.ts
npm run dev
```

打开 http://localhost:3000，首次启动进入 Setup Wizard 配置 CLI 和 Agent。

## 安全模型

- **无认证，按本机单用户设计。** `npm run dev` 绑定 `127.0.0.1`；不要用 `npm start` 把服务暴露到局域网/公网，除非先补认证。
- **Agent 有真实文件/命令权限。** 它会在你指定的项目目录里读写文件并执行命令；Claude Code 可从 `default` 模式开始；ACP OpenCode/Codex 也支持逐次确认。旧 headless OpenCode 无法呈现逐次确认，群聊会强制 `auto` 并明确提示风险。只对可信仓库使用。
- **不要公开贴密钥。** 请通过 [SECURITY.md](SECURITY.md) 的私密渠道报告，不要公开贴 API Key 或可直接利用的细节。完整威胁模型见 [docs/security/threat-model.md](docs/security/threat-model.md)。

## 架构

```text
浏览器
  ↓
Next.js App（SSE）
  ├── Orchestrator：对齐 → DAG 拆解 → 分批执行 → 越界审计 → 验证/纠偏
  ├── Contract v1：权威输入 / declaredFiles / outputSchema / CLI session
  ├── Session lock & cancellation：串行执行、停止/删除的退出确认
  ├── Adapters：Claude Code CLI / OpenCode CLI（NDJSON）
  └── MCP server：read_artifact / list_files / list_tasks / post_message / read_messages
```

技术栈：Next.js 16 · TypeScript · TailwindCSS 4 + shadcn/ui · Prisma 7 + SQLite · Monaco。

## 测试与 CI

```bash
npm test          # Vitest 全量 + 覆盖率
npm run test:e2e  # Playwright UI E2E
```

基线（2026-11-16）：**162 个测试文件，1,687 passed / 3 skipped**。CI 在 `windows-latest` 上跑全量测试、`next build`、改动文件 ESLint 0-error 和架构守卫；每次 push/PR 都会触发。

## 路线

- [x] 多 Agent 编排、Contract v1、文件边界审计、双 CLI 适配
- [ ] 发布 v0.1.0 GitHub Release 与升级说明
- [ ] 多用户隔离与认证（团队/公网部署前）
- [ ] macOS / Linux 验证

## 文档

- [从这里开始](docs/START-HERE.md) — 调用链、必读文件、改哪里
- [术语表](docs/GLOSSARY.md) — 状态、事件、流程词汇
- [功能真相](docs/FEATURE-TRUTH.md) — 功能证据与已知缺口
- [Contract v1](docs/discussions/agenthub-contract-v1.md)
- [3 分钟演示视频](docs/demo/agenthub-demo-3min.mp4)（2:03，中文旁白）
- [3 分钟 Demo 脚本](docs/demo-3min.md)
- [下一阶段 TODO](docs/TODO-NEXT.md) — Phase 2.7 U14 3/3 PASS；Phase 2.8 ACP 三助手已接通（实验，默认关闭）
- [ACP 三助手接入设计](docs/design/acp-agent-transport.md) — 统一 ACP v1、恢复标识、权限/停止/MCP 差异
- [ACP 三助手真实验收（2026-11-22）](docs/reports/2026-11-22-acp-three-agent-acceptance/README.md) — 普通/U14 混合、逐次确认、失败重做、停止、恢复、中文路径、角色改名、讨论；Codex 任意工具白名单已按 C 接受差异
- [U14 隔离工作区设计](docs/design/u14-isolated-workspace.md) — 已实现并验收 3/3，默认 `AGENTHUB_U14_ISOLATION=off`
- [v2 设计决策](docs/design/agenthub-v2-design-decisions.md)
- [工作区与权限](docs/design/workspace-and-permissions.md)
- [开发问题记录](issues/)

## 贡献

欢迎贡献，请先读 [CONTRIBUTING.md](CONTRIBUTING.md)。当前是单人维护，PR review 可能较慢。

## License

[MIT](LICENSE)
