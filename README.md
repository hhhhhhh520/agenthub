<div align="center">

# AgentHub

**IM 风格的多 Agent 协作平台** — 在聊天里拉起一支 AI 团队，Orchestrator 负责选人、拆任务、监督、纠偏。

[English](README.en.md) | 简体中文

[![CI](https://github.com/hhhhhhh520/agenthub/actions/workflows/ci.yml/badge.svg)](https://github.com/hhhhhhh520/agenthub/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.2.0-blue)](package.json)
[![Tests](https://img.shields.io/badge/tests-1691%20passing-brightgreen)](tests/)
[![Next.js](https://img.shields.io/badge/Next.js-16-black)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)](https://www.typescriptlang.org)

![工作区首页](docs/screenshots/01-dashboard.png)

![发起 → 执行 → 复用](docs/screenshots/flow-storyboard.png)

</div>

## 演示

[![AgentHub 3 分钟演示](docs/demo/poster.jpg)](docs/demo/agenthub-demo-3min.mp4)

## 这是什么

AgentHub 是一个本地优先的多 Agent 工作区。你用聊天描述任务，Orchestrator 把任务拆给 PM、架构师、前端、后端、测试等角色；每个 Agent 通过 ACP v1（Claude Code / OpenCode / Codex）在真实项目目录或隔离 worktree 里读写代码。

它不是模型，也不是 IDE，而是 **agent CLI 之上的编排与边界控制层**：负责选人、拆任务、串行执行、文件边界审计、权限审批和失败重试。

**适合：** 已经在用 Claude Code / OpenCode / Codex，想让多个 Agent 围绕同一个仓库协作的个人开发者或 2–5 人小团队；尤其适合 Windows 用户（测试跑在 `windows-latest`）。

**不适合：** 需要多租户 SaaS、企业 SSO/RBAC 或公网直接暴露的场景——提供可选局域网双口令门禁，但无多用户账号体系。

## 核心能力

- **多 Agent 编排** — 7 个预设 Agent（含 Orchestrator）；群聊、1v1、@ 提及。
- **先对齐再执行** — PM 确认需求 → 架构师拆解 → Agent 提问澄清；拆解失败 3 次硬停转人工。
- **任务契约与交付证明（Phase 2.9 / 2.10 P0）** — 架构师输出经 `Plan Compiler` 编译为 `TaskContract`（校验需求覆盖、角色工具能力、文件重叠、验收命令可满足性——自动感知存量仓库已有文件，全新项目须声明对应生态测试文件与 `package.json`/Vite `index.html`，失败直接报 `PLAN_INVALID`；并行任务支持互斥 `allowedScopes` 目录范围）；U14 路径经 `pending → in_progress → reviewing → completed` 校验文件存在、三态 diff、`blocked_reason`、schema（默认 soft，显式 hard 可选）与验收命令真实退出码并落盘 `proof.json`；常规失败保留 worktree + CLI 会话做增量修复，同因两连败止损 `failed`；worktree 清理由 `u14/lifecycle.ts` 统一回收进程树（短 taskId 不参与全机匹配、排除宿主祖先链；不宣称全自动一次交付大型复杂项目）。
- **文件边界审计** — 每个任务在独立 worktree 执行并按自身 `declaredFiles` / `allowedScopes` 审计 diff；未声明敏感路径直接失败并保留证据，普通越界文件自动隔离（quarantine，不破坏共享目录）。
- **任务级隔离、一键拓扑合入与运行中插话（唯一执行架构）** — 任务在私有 git worktree 执行（干净大 Git 仓 ≥500 文件自动切共享对象 `git-shared` 快速模式，零改 `projectDir/.git`），支持 `.agenthub/workspace.json` `copyFiles`/白名单 `worktreeSetup`、`pnpm` 离线硬链与 1–2 级 Monorepo `node_modules` 复用；Accept 才写回 `projectDir`，支持单任务 Diff（含零 Token 静态密钥/膨胀审阅与一键独立只读 AI 复核）/Reject/Rollback，以及一键拓扑 `Accept All`（可选新建独立 Git 分支精准提交并生成附带 `proof.json` 验收摘要的 PR）；执行期间支持无锁运行中插话纠偏（Mid-flight Steer）。
- **外部 MCP 透传与项目自带 Lint 硬门禁（Phase 2.11）** — 支持通过全局 `<workspaceRoot>/mcp.json` 或项目 `<projectDir>/.agenthub/mcp.json` 向三家助手透传外部 MCP Server（如 `oraios/serena` LSP，支持 `${WORK_DIR}`/`${ENV:VAR}`，禁覆盖内置 `agenthub`/shell 包装/SSRF）；Proof 阶段自动探测并强制执行项目已安装的 `eslint --quiet` / `npm run lint`、`tsc --noEmit` / `npm run typecheck` 及宿主 `ruff check`，Plan Compiler 同步放行 `turbo`/`nx`/`make`/`eslint`/`biome`/`ruff`。
- **运行统计、项目记忆与小团队共用（`/analytics` · `/team`）** — `/analytics` 汇总跨会话任务一次通过率、累计耗时、非缓存/缓存 Token、各模型性价比对比与高频返工原因（状态机诊断视图收于右上角 `/analytics/diagnostics`）；右侧任务栏提供单会话「运行记录」（耗时/Token/预算与断点续跑）与「项目记忆」（`.agenthub/{MEMORY.md,skills/*.md}` 在线编辑与历史避坑记录）；`/team` 提供可选局域网访问门禁（`AGENTHUB_ACCESS_TOKEN` / `AGENTHUB_READONLY_TOKEN`）、无密钥仓库级角色模板导入导出（`.agenthub/team-config.json`）及飞书/钉钉/Slack 群机器人通知。
- **三助手统一 ACP（唯一接法）** — Claude Code + OpenCode + Codex 统一走 ACP v1；旧 Claude/OpenCode CLI adapter 与 `AGENTHUB_AGENT_TRANSPORT` 开关已删除。转接程序安装在项目外，启动时不自动下载。
- **角色身份与权限护栏** — Agent 以角色名发言，不复述 CLI 身份；ACP 支持逐次确认与 default/auto，身份/平台变更会清旧会话。
- **会话管理** — 搜索、按项目/时间分组、重命名、首条消息自动标题、批量归档/删除。
- **可读的任务、DAG 流程图与 Quiet Studio 工作台** — 任务按批次/进度/系统校验分层并支持纯 SVG 依赖 DAG 视图（自动折叠冗余跨层边、运行中节点实时工具流透视、点击联动 Diff/轨迹/重做、全景缩放），可拖宽/收起右侧栏；架构师计划收束为展示层「执行计划」卡片（折叠长文、隐藏内部指令、一键快评 1 轮与 0 延迟确定性按钮直通执行）；主聊天区提供任务进展卡；宽屏任务 Diff 支持按文件切分、合并/左右分栏高亮与「代码检查 / AI 复查」；建群弹窗秒开默认勾选核心研发角色；全站仪表盘统一浅/暗双主题，告警进右侧系统事件抽屉，trace 可下载。
- **新手引导** — Setup Wizard 完成后的 3 步 checklist、空工作区示例需求、对齐三拍说明和首次产物提示。
- **可停止、可恢复** — 同会话串行执行；stop/delete 会取消执行并等待进程真实退出；失败/阻塞任务可编辑后重做并级联下游。
- **流式与回放** — 执行在后台继续。断线、刷新或从另一标签页打开同一会话后，可以接着看进度。
- **内联产物与任务审查** — 聊天区支持代码块与附件文件卡片；代码改动统一走 U14 任务级 Diff 审查与 Accept / Reject / Rollback（默认开启）。

## 快速开始

**前置条件：** Node.js 20.19+，以及至少一个 AI CLI：

- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code)（`npm install -g @anthropic-ai/claude-code`）
- [OpenCode CLI](https://open-code.ai)（`npm install -g opencode`）
- Codex（可选；仅 ACP 接法使用，桌面版自带 `codex.exe` 即可复用）

> ACP 三助手是唯一接法；两个 ACP 转接程序需单独安装到 `AGENTHUB_ACP_HOME`，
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

### Windows 一键启动与桌面快捷方式

日常自用无需每次开终端敲命令，直接生成桌面图标（双击后台静默启动生产服务，并以 Edge 无地址栏独立应用窗口打开）：

```powershell
# 生成桌面图标 AgentHub.lnk（可选加 -IncludeStopShortcut 同时生成停止图标）
powershell -ExecutionPolicy Bypass -File scripts/windows/create-desktop-shortcut.ps1

# 也可直接一键启动 / 停止（支持 -Rebuild 重编、-Lan 局域网模式、-Port 指定端口）
powershell -ExecutionPolicy Bypass -File scripts/windows/start-agenthub.ps1
powershell -ExecutionPolicy Bypass -File scripts/windows/stop-agenthub.ps1
```

### macOS / Linux 一键启停与 Docker 分发

```bash
# macOS / Linux（默认安装外部 ACP 转接包至 ~/.agenthub-acp）
bash scripts/unix/install-acp-adapters.sh
bash scripts/unix/start-agenthub.sh          # 支持 --port 3000 / --lan / --rebuild / --no-browser
bash scripts/unix/stop-agenthub.sh

# Docker（持久化 /data、/workspaces、/acp-home，局域网建议设置 AGENTHUB_ACCESS_TOKEN）
docker compose up -d --build
```

## 安全模型

- **默认本机免登，支持可选局域网门禁。** `npm run dev` 绑定 `127.0.0.1`；如需在局域网或内网开发机给队友共用，请先设置 `AGENTHUB_ACCESS_TOKEN`（及可选只读 `AGENTHUB_READONLY_TOKEN`）启用 Cookie/Bearer 拦截，再监听 `0.0.0.0`；仍不建议裸暴露公网。
- **Agent 有真实文件/命令权限。** 它会在你指定的项目目录里读写文件并执行命令；Claude Code / OpenCode / Codex 均支持 `default` 逐次确认或 `auto`。只对可信仓库使用。
- **不要公开贴密钥。** 请通过 [SECURITY.md](SECURITY.md) 的私密渠道报告，不要公开贴 API Key 或可直接利用的细节。完整威胁模型见 [docs/security/threat-model.md](docs/security/threat-model.md)。

## 架构

```text
浏览器
  ↓
Next.js App（SSE）
  ├── Orchestrator：对齐 → DAG 拆解 → 分批执行 → 越界审计 → 验证/纠偏
  ├── Contract v1：权威输入 / declaredFiles / outputSchema / CLI session
  ├── Session lock & cancellation：串行执行、停止/删除的退出确认
  ├── Adapters：统一 ACP v1（Claude Code / OpenCode / Codex）
  └── MCP server：read_artifact / list_files / list_tasks / post_message / read_messages / submit_task_result
```

技术栈：Next.js 16 · TypeScript · TailwindCSS 4 + shadcn/ui · Prisma 7 + SQLite · ACP SDK。

## 测试与 CI

```bash
npm test          # Vitest 全量 + 覆盖率
npm run test:e2e  # Playwright UI E2E
```

基线（2027-01-01）：**197 个测试文件（195 passed / 2 skipped），1,691 passed / 2 skipped**，Playwright E2E 13/13。CI 在 `windows-latest` 上跑全量测试、`next build`、改动文件 ESLint 0-error 和架构守卫，并在 `ubuntu-latest` 同步校验 Linux 兼容门禁与构建（`master` push 与 PR 触发）。

## 路线

- [x] 多 Agent 编排、Contract v1、文件边界审计、ACP 三助手统一接入、U14 任务级隔离与事件驱动并发池（P1-3）、共享对象大仓快速模式、一键拓扑建分支合入、Phase 2.9/2.10/2.11 交付证明（外部 MCP 透传、Monorepo Worktree Setup、项目自带 Lint 硬门禁与合入前独立只读审阅）、B4-Go 全栈 / 百文件老库 / HomeRail 6 包 Monorepo 实战全绿及小团队局域网门禁/模板共享/Webhook
- [x] macOS / Linux 跨平台进程树隔离与清理、一键启停脚本、Docker 分发与 Linux CI 门禁
- [ ] 三平台混编（Claude Code + OpenCode + Codex）终验
- [ ] 发布 v0.2.0 GitHub Release 与升级说明（见 [v0.2.0 发布说明](docs/releases/v0.2.0.md)）

## 文档

- [从这里开始](docs/START-HERE.md) — 调用链、必读文件、改哪里
- [术语表](docs/GLOSSARY.md) — 状态、事件、流程词汇
- [功能真相](docs/FEATURE-TRUTH.md) — 功能证据与已知缺口
- [Contract v1](docs/discussions/agenthub-contract-v1.md)
- [3 分钟演示视频](docs/demo/agenthub-demo-3min.mp4)（2:03，中文旁白）
- [3 分钟 Demo 脚本](docs/demo-3min.md)
- [下一阶段 TODO](docs/TODO-NEXT.md) — Phase 2.7 U14、Phase 2.8 ACP 三助手、Phase 2.9/2.10 交付质量与 30 项底盘清零、一键拓扑 `Accept All` / `Mid-flight Steer`、[B4-Go 全 OpenCode Go 0 修补全栈全绿终验](docs/reports/2026-12-26-phase210-ab-eval-b4-go/README.md) 及小团队内网三件套均已落地
- [任务执行契约](docs/design/task-execution-contract.md) — TaskContract / Plan Compiler / Proof of Done / Resource Ownership（[Phase 2.9 三模型复跑评测](docs/reports/2026-12-06-phase29-three-model-eval/README.md)）
- [ACP 三助手接入设计](docs/design/acp-agent-transport.md) — 统一 ACP v1、恢复标识、权限/停止/MCP 差异
- [ACP 三助手真实验收（2026-11-22）](docs/reports/2026-11-22-acp-three-agent-acceptance/README.md) — 普通/U14 混合、逐次确认、失败重做、停止、恢复、中文路径、角色改名、讨论；Codex 任意工具白名单已按 C 接受差异
- [U14 隔离工作区设计](docs/design/u14-isolated-workspace.md) — U14 唯一执行架构（固定输入验收 3/3 PASS，原 `off` 旧路径已退役）
- [v2 设计决策](docs/design/agenthub-v2-design-decisions.md)
- [工作区与权限](docs/design/workspace-and-permissions.md)
- [开发问题记录](issues/)

## 贡献

欢迎贡献，请先读 [CONTRIBUTING.md](CONTRIBUTING.md)。当前是单人维护，PR review 可能较慢。

## License

[MIT](LICENSE)
