# 功能真相对齐（Phase 0.2）

> 日期：2027-01-02 | 基线：`master` v0.2.0 `@ 1210981`（云端 3-Job CI Run `#53262600710` 全绿）— ACP 三助手唯一接法 + U14 唯一执行架构（含事件驱动并发池 P1-3 与多轮同步 `workspace-sync.ts`）+ Mac/Linux POSIX 进程树/Unix 脚本/Docker 分发/Linux CI + Phase 2.9/2.10/2.11 #1/#2/#3（#4 已搁置）+ 30 项底盘审查清零 + 23 项跨层接缝清零 + 三类实战验收闭环（绿地/老库/6 包 Monorepo）+ 全仓代码考古 Wave 0–3 清理瘦身 + **32 项潜伏缺陷排雷（Batch A–D：`03b2863..1210981`）**（204 files：202 passed / 2 skipped，1,723 passed / 2 skipped；`npm run build` 30/30 路由 + Proxy；Playwright E2E 13/13） | 方法：代码阅读、确定性单测/集成测试、真实 CLI 验收、真实无头浏览器布局/交互与 E2E 验收、Windows 启动器实测、百文件存量老库迁移 E2E 及 506 文件 6 包 Monorepo 跨 4 包实战与独立 HTTP/CLI 联调实测。
>
> 目的：README 不再包含“代码里没有、demo 里也没发生”的功能。以后新增功能声明，先在这里补证据。

---

## 1. README 功能声明逐条核对

| README 声明 | 证据 | 结论 |
|---|---|---|
| 7 个预设 Agent（含 Orchestrator）；群聊、1v1、@ 提及 | DB 实测 `isPreset=1` 共 7 个；`chat/route.ts` 分支；`chat-router.ts` | ✅ 可用 |
| 先对齐再执行：PM 确认 → 架构师拆解 → Agent 提问澄清；拆解失败 3 次硬停 | `alignment.ts`；`MAX_REPLAN_ROUNDS = 3`；`alignment.test.ts` | ✅ 可用 |
| Contract v1：`<authoritative_input>` / `declaredFiles` / `outputSchema` | `orchestrator/index.ts`、`execution.ts`；`escape-contract-tags.test.ts`、`task-result-persistence.test.ts`、`task-contract.test.ts` | ✅ 可用 |
| 文件边界审计：U14 worktree 隔离与任务级 diff；敏感路径直接拦截失败并保留证据；普通未声明文件 quarantine（不删除共享目录） | `u14/workspace.ts`、`execution/audit.ts`、`sensitive-paths.ts`；`execution-audit.test.ts`、`u14-quarantine-tracked.test.ts`、`sensitive-paths.test.ts` | ✅ 可用（原 `shadow-git.ts` 已于 Wave 3 随 `off` 路径退役） |
| ACP 三助手（OpenCode / Claude Code / Codex；唯一接法） | `src/lib/adapter/acp-*`、`resume-id.ts`、`process-registry.ts` 外部进程生命周期；Run9 普通混合 + Run11/24/25 U14 混合均 `VERIFY_RESULT: PASS`；Run12 Claude 确认/拒绝/停止；Run15 三家真实失败+redo/刷新恢复；Run16 供应商路由探针；Run17/20 中文路径；Run19 角色改名；Run26 三助手讨论；2026-12-07 P0 解除 OpenCode `default` 交互权限误锁 | ✅ 验收项通过；Codex 任意工具白名单按方案 C 接受差异（仅策略提示，不宣称等价）；详见 [ACP 验收](reports/2026-11-22-acp-three-agent-acceptance/README.md) |
| 角色身份与权限护栏 | `agent-identity.ts`、`permission-router.ts`、`opencode-permissions.ts`；相关测试 | ✅ 可用 |
| 会话管理：搜索、分组、重命名、自动标题、批量归档/删除 | `session-list.ts`、`session-sidebar.tsx`；`session-list.test.ts`、`api-sessions-*.test.ts` | ✅ 可用（UI 细节未在本轮重走） |
| 任务与系统事件：批次/进度/系统校验分层、任务 DAG 流程图、告警进抽屉、trace 可下载 | `task-card.tsx`、`task-dag-graph.tsx`、`task-dag-layout.ts`、`system-event-drawer.tsx`、`task-trace-dialog.tsx`（含 `handleDownload`）；`task-dag-layout.test.ts`、`system-events.test.ts`、`task-card.test.ts` + 3100 实点验收 | ✅ 可用 |
| 新手引导：Setup Wizard 后 3 步 checklist、示例需求、对齐三拍 | `onboarding.ts`、`setup-wizard.tsx`、`empty-state.tsx`；`onboarding.test.ts` | ✅ 可用（UI 未在本轮重走） |
| 可停止、可恢复：同会话串行；stop/delete 等真实退出；失败/阻塞可 redo | `session-lock.ts`、`cancellation.ts`、`stop/route.ts`；`session-stop-delete.test.ts`；真实 stop 测试；私聊 stop 文案已于 `f4cb3a5` 收口 | ✅ 可用 |
| 流式与回放：SSE；过程事件落库；断线/刷新按 seq 补发 | `event-log.ts`、`events-replay.ts`、`use-chat.ts`；`event-log-*.test.ts`、`events-replay.test.ts` | ✅ 可用（未做真实断网演练） |
| 内联产物与任务审查：代码块、附件文件卡片、U14 任务级 Diff / Accept / Reject / Rollback | 旧 `code-diff.tsx` / `web-preview.tsx` / `/api/sessions/[id]/files/accept` 已于 2026-12-07（`74ea830`）正式退役；任务级 U14 路径见 §3 | ✅ 可用（代码审查统一走 U14 任务级 Diff） |
| 复杂任务自主执行（绿地 + 存量老库实证） | 绿地同题全栈评测：2026-11-26 基线未进入编码 → 2026-12-06 Phase 2.9 5/5 过测 → 2026-12-07 `VERIFY_TARGETS` 定向回退实证 → 2026-12-24 A 组 1 次人工介入过关 → 2026-12-25 B1/B2 加固根治 → 2026-12-26 B3-Go 机制终验 → **2026-12-26 B4-Go（全 OpenCode Go `@ 33881c3`）0 修补 73.8m 一轮直达 `phase=done`，10/10 一次过 Proof、一键 `Accept All` 建分支提交 53 文件、480 pytest / 73 vitest / 真浏览器双视口 100% 全绿**（[B4-Go 报告](reports/2026-12-26-phase210-ab-eval-b4-go/README.md)）；存量老库硬改造压测：**2026-12-28（`@ 73df37c`）在 102 文件真实全栈老库脱敏副本 0 修补约 40m 直达 `phase=done`，6/6 经 MCP 过 Proof（5/6 一次过，Task 3 增量自愈），16 份既有测试 0 字节改动，独立 `pytest` 207 / `npm test` 26 / 真实旧版 SQLite 无损迁移 E2E 14/14 + Playwright 双视口全绿**，并同步修复暴露的 `.env.example` 排除、老库存量文件可满足性、审批短语、多依赖水桶配额与老库大文件引导/缓存 Token 分显全部 5 项缺口（[老库评测报告](reports/2026-12-28-brownfield-interview-eval/README.md)） | ✅ **中等复杂度全新全栈与百文件存量老库跨层改造单模型实证达成**；仍不宣称三平台混合或超大型存量库零介入一次交付 |
| 个人效率、Quiet Studio 界面、Windows 启动器与小团队内网共用（`33881c3` / `7c6fffa` / `b1bd0ed` / `422c5e6` / `4a955e1` / `1f8b26a` / `2d0222f` / `0f87b02`） | 一键拓扑 `Accept All`（干净工作区建独立 Git 分支提交与 Proof 摘要 PR：`tests/accept-all.test.ts` + B4-Go 实战）；无锁 `Mid-flight Steer`（`tests/mid-flight-steer.test.ts`）；Quiet Studio 全站双主题（计划确认卡 + 1-Click 快捷推进 + 批次完成轻播报卡、可拖宽/收起左右侧栏与 `/chat` 全站导航/主题切换、`Ctrl+K` 搜会话、多行中文输入法防误发输入器 + 截图粘贴/拖拽上传、跨会话草稿与刷新保活、顶栏即时切权限与改目录、动态标题/后台桌面通知、纯 SVG DAG 与运行中节点实时工具流透视、宽屏分栏高亮 Diff 与未验先合入门禁：`tests/task-dag-layout.test.ts`、`tests/plan-message-parser.test.ts`、`tests/diff-parser.test.ts`、`tests/quiet-studio-p1.test.ts`、`tests/daily-ux-polish.test.ts`、`tests/workflow-logic-guards.test.ts`、`tests/cross-layer-seam-batch{1,2,3}.test.ts` + 3100 全站深浅色与只读模式 Playwright 实点）；Windows 一键静默启停脚本与 Edge `--app` 桌面快捷方式（`scripts/windows/` 经 ShellExecute 无句柄继承拉起 + 3105 端口 4 阶段闭环实测）；`src/proxy.ts` 局域网双级口令门禁、仓库 `.agenthub/team-config.json` 零密钥同步与飞书/钉钉/Slack 签名 Webhook（`tests/team-*.test.ts` + 3100 实点） | ✅ 可用（2026-12-27 跨层接缝审计 23/23 已清零，见 [审计报告](reports/2026-12-27-cross-layer-seam-audit/README.md)；仍非多租户 SaaS，非容器安全沙箱） |
| 外部 MCP 透传、Monorepo Worktree Setup、项目自带 Lint 硬门禁、合入前独立只读审阅与大仓快速模式（Phase 2.11 #1/#2/#3：`ebec634` / `86417c2` / `ababf67`） | `src/lib/contracts/{external-mcp,workspace-setup,project-lint-gate,diff-review-audit}.ts`、`src/lib/u14/{worktree-setup,node-modules,fast-workspace}.ts`、`src/lib/services/{plan-commands,independent-reviewer}.ts`、`POST /api/sessions/[id]/tasks/[taskId]/review`、`src/components/task-diff-review-panel.tsx`；`tests/phase211-*.test.ts`（21 项确定性回归，含 550 文件大仓自动切换 `git-shared`）；3110 端口无头 Edge 挂真实老库 `eval.db` 实点 Diff 弹窗验证检出 `LARGE_FILE_BLOAT@backend/app/services/interview.py`，双主题 0 报错/0 溢出 | ✅ **确定性回归与真浏览器面板验收通过**；待多包 TS Monorepo 脱敏实跑验证端到端 LLM 协作表现；容器沙箱（#4）暂缓 |
| 跨会话运行统计、去 AI 味 UI、上半身瘦身与协议现代化（2026-12-29，`bee18cc` / `ebbf585` / `d6de952`） | `src/lib/contracts/run-analytics.ts`、`GET /api/analytics/runs`、`/analytics` 与 `/analytics/diagnostics`、全站文案清洗与 `TaskCard` Lucide 图标、1 轮讨论 + 全路径移除冗余 500 字 `reviewResult`、清晰需求直进架构师与 `self` 闲聊单跳直回、确定性按钮前置 0 延迟直通、停用空群编角色/聊天劫持捏角色、建群秒开、`agent-qa.ts` 仅问领任务成员、主侧栏收口 4 项、SSE 实时驱动任务板、`decision-llm` `json_object` 与 `verify-*` MCP `verify_result` 通道；无头 Edge 实测 0 报错 | ✅ **实测通过**（`/api/sessions/recommend-agents`、`/projects` 与 `agent-factory.ts` 已断开主链路仅保留兼容，登记 `legacy-inventory.md`） |
| 6 包 TS Monorepo 实战验收与 4/4 缺口根治（2026-12-29，`383db45`） | HomeRail 506 文件 6 包仓 15m39s 0 修补直达 `done`（6/6 一次过 Proof + MCP 100%、`git-shared` 1.8s 初始化、外部 MCP 7/7 退出 0 孤儿、独立只读 AI 审阅官实捕 Manager 崩溃 DoS、独立 4 包测试与真实 HTTP/CLI 8/8 全绿）；根治 `actions.ts` `git-shared` CRLF 假冲突、`node-modules.ts` `file:../` 跨包 Junction 重映射、CLI `console.log` 审阅误报与 `spec-requirements.ts` 去重双验证，全量 **1,930 passed** | ✅ **实测通过**（[HomeRail 评测报告](reports/2026-12-29-monorepo-homerail-eval/README.md)；#4 容器沙箱已拍板搁置） |
| 任务完成语义 | Phase 2.9 已改为 `pending → in_progress → reviewing → completed`：`task-proof.ts` 校验文件存在、三态 diff（`audit_unavailable / no_change / changed`）、`blocked_reason` 为空、schema、真实命令退出码与文件边界，落盘 `proofs/<sessionId>/<taskId>.json`；worktree 清理由 `u14/lifecycle.ts` 统一回收进程树与腾退 `cleanup_pending`；Plan Compiler 默认 `schemaMode='soft'`（显式 `hard` 保留），常规 Proof 失败走增量纠偏保留 worktree/CLI 会话，同因两连击止损 `failed`，Gate 2 达上限明确 `failed` | ✅ **单任务完成已证明**；设计见 [任务执行契约](design/task-execution-contract.md) |
| 32 项潜伏缺陷与跨层接缝排雷（2027-01-01~02，Batch A–D：`03b2863..1210981`） | 4 路只读审计逐行核实 9 P0 / 16 P1 / 7 P2 并分四批全清零：外部 MCP `${ENV:*}` 黑名单与项目凭据防泄、`test-connection` URL 绑定与禁 302、独立审阅 headless+禁 MCP+绑定 `commitSha`、`cancellation.ts` 懒创建实时 `AbortController`、并发池审阅期取消防卡死与 `AcpAdapter` 单任务强杀防复活、`workspace-sync.ts` 多轮基线同步、`enforceFileOverlap` 历史任务隔离、多轮规划草稿清理、`run-ledger` `totalTokens`/`cumulativeCost` 修正、SSE `deliveredAhead` 防死循环与 `coalescing` 思考流修复、`POST /messages` 防 `system` 伪造及配置 API 防绕过；新增 8 份回归套件 `tests/latent-audit-batch-{a,b,c,d}*.test.ts`，Windows+Linux 3-Job CI Run `#53262600710` 全绿 | ✅ **确定性回归与双平台 CI 全部通过** |

---

## 2. 真实 CLI stop 测试

**设置**：本地 dev server `127.0.0.1:3100`；private session；Agent = 后端工程师（OpenCode，`opencode-go/mimo-v2.6-flash`）；`permissionMode=auto`；项目目录为临时目录；请求 Agent 执行 `ping -n 120 127.0.0.1`，在 CLI 进程启动后调用 `POST /api/sessions/[id]/stop`。

**结果**：

```json
{"stopped":true,"deleting":false,"unlocked":true,"total":1,"exited":1,"unconfirmed":[]}
```

- 进程数 `total=1`，真实退出 `exited=1`，无未确认进程。
- stop 后 SSE 流结束，锁释放，`GET /api/sessions/[id]` 可正常读取。
- 没有把半成品 Agent 输出写成 `Message`；测试会话随后通过 DELETE 清理。
- **测试边界**：本次在 `tool_use` 之前停止（进程已 spawn，但仍在启动/重试），验证的是 stop 路由 + ProcessRegistry 的真实退出确认；**不等于长工具执行中的中断**。mid-tool stop 留给 U14 验收补测。
- **UX 小缺口（已于 `f4cb3a5` 修复）**：2026-11-17 实测时私聊分支在 stop 时先发 `执行失败: ... cancelled`，后续已改为统一按取消路径收尾。

**结论**：README 的“stop/delete 会取消执行并等待进程真实退出”成立；真实进程退出已从 ProcessRegistry 返回值确认。

---

## 3. Diff Accept / Reject：旧 artifact 链已退役；任务级 U14 为唯一路径

**旧 artifact 路径（2026-12-07 `74ea830` 已正式退役）**：

- 历史 `CodeDiff` / `WebPreview` 组件、`/api/sessions/[id]/files/accept`、`workspace.ts` 及 `@monaco-editor/react`、`dompurify` 已删除（从未接入任何 prompt，且写入根是旧 `workspaces/<sessionId>` 而非 `projectDir`）。详见 [Legacy Inventory](design/legacy-inventory.md)。

**任务级 U14 路径（默认启用）**：

- 服务端从 task commit 生成 diff；新增 `GET /api/sessions/[id]/tasks/[taskId]/diff`、`POST .../accept|reject|rollback`。
- Accept 经过基线 hash 冲突检查、备份、`meta.operation` 日志后写回 `projectDir`；Reject/Rollback 支持下游失效与级联。
- 2026-11-19 真实 CLI 机制链路（1 次）：执行完成时项目目录只有 baseline；Accept index 只写 index、Reject styles 不改项目、Accept app 写 app、Rollback app/index 回到 baseline；UI review 标签一致。但系统验证任务明确“未通过”（index 未引用 CSS/JS、选择器不匹配）；功能 golden path 未通过。报告见 [reports/2026-11-19-u14-golden-path](reports/2026-11-19-u14-golden-path/README.md)。
- 后续 `4c5a14f` / `e57006f` / `6e16840` 已修：无文件任务 `not_applicable` 且不阻塞下游；传递依赖 Accept 检查；系统验证失败阻止 done；验证任务按 `verify-` ID 识别；目录缺失但分支残留的 worktree 可清理。
- **当前代码现状（2026-11-19 收尾批次）**：验证门已改为共享的行尾 `VERIFY_RESULT: PASS|FAIL` 标记（`src/lib/execution/verification.ts`）；U14 与 legacy 共用 `enforceSystemVerification` 完成门禁；`verification` trace 记录状态、原始标记、摘要。redo 清理改为目录 + Git worktree 注册项 + `task/<id>` 分支三段确认，失败 `409 WORKSPACE_CLEANUP_FAILED` 并保留任务状态/`workspacePath`。
- 质量门收敛（2027-01-01 Wave 2–3）：U14 为唯一执行架构（原 `AGENTHUB_U14_ISOLATION=off`、`pipeline.ts`、`quality-gates.ts`、`shadow-git.ts`、`structured-monitor.ts` 已全部退役）；审查阶段由 `verifyTaskProof`（交付物存在/三态 diff/`blocked_reason`/项目 Lint & Typecheck/静态审阅/真实命令退出码）与可选独立只读 AI 审阅官兜底；常规 Proof 失败默认增量纠偏（保留 worktree + CLI 会话、注入失败命令/退出码/摘要），结构化指纹两连击止损 `failed`；仅 audit 越界/未知 diff 或上游回退才 invalidate CLI + 删除旧 worktree 重建；U14 已补 `start` trace；系统验证任务只读。
- 2026-11-20 固定输入真实 CLI Run6/7/8 **3/3 PASS**：三次全新 DB/项目，3 个代码任务 + 验证任务，依赖链 `index → styles → app → verify`；均 `VERIFY_RESULT: PASS`，执行后 Accept 前项目不变，Accept/Reject/Rollback 全部 200，最终回 baseline；analytics 状态序列一致。证据见 [固定输入验收报告](reports/2026-11-20-u14-fixed-input-acceptance/README.md)。
- 跨文件契约：U14 通过显式依赖链让下游读取上游实际 id/class；若验证仍失败，会把验证报告作为 correction 写回上游代码任务并自动重跑验证（`tests/u14-verification-correction.test.ts`）。U14 为唯一执行架构（`off` 路径已退役）。
- 设计/实现入口：[u14-isolated-workspace.md](design/u14-isolated-workspace.md) + `src/lib/u14/`。

**结论**：代码 Diff 审查与 Accept/Reject/Rollback 统一走 U14 任务级路径（默认开启）；旧内联 artifact diff 链已移除。

---

## 4. schema 纠偏系统事件噪音

**现象**：`outputSchema` 是软校验；缺 JSON 块/缺字段时，`execution.ts` 先写一条 `[schema 警告]` 消息，随后结构化监控把同一信号判为 `correction`，再写一条“Orchestrator 纠偏：...”。因此一次 schema 失败会产生 **2 条可见消息**。

**实测计数**（`Message.rawContent` 含 `schema` 警告）：

| Session | 消息数 | 其中纠偏消息 |
|---|---:|---:|
| `e30a4126...`（历史会话） | 13 | 0 |
| `fc628784...`（run2） | 8 | 4 |
| `9c8203fb...`（run1） | 6 | 3 |
| `e7b5e21f...`（run3） | 6 | 3 |
| `75c4ee4f...`（历史会话） | 5 | 0 |
| `bfa9f2c6...`（敏感路径验证） | 4 | 2 |
| `e4417cc6...`（U13 边界） | 2 | 1 |

- 近三次 golden path：run1 6 条、run2 8 条、run3 6 条；与“每个代码任务一次警告 + 一次纠偏”一致。
- 历史会话 `e30a4126` 有 13 条但 0 条纠偏，说明早期版本只警告不纠偏；这不是当前行为。

**决定**：本轮**文档化，不修代码**。理由：

- `[schema 警告]` 是 Contract v1 的软信号，保留可见性有价值；
- “警告 + 纠偏”是结构化监控转正后的预期链路，直接删一条会改变纠正行为；
- 更合适的优化是“同一信号去重/合并展示”，应与 U14/P2 的 trace/消息整理一起做，而不是 Phase 0 临时改执行层。

**2026-12-07 补充（`537649a`）**：U14 路径已透传 `TaskContract.acceptance.schemaMode` 至 `structuredMonitorVerdict`，`soft`/`none` 模式下 S2 不再误升级为纠偏；且 `verifyTaskProof` 通过后跳过冗余的 LLM review（legacy 逃生门路径维持原行为）。

**2026-12-25 补充（Phase 2.10 Batch 1–3）**：Plan Compiler 新建契约默认 `schemaMode='soft'`（显式 `schema_mode:"hard"` 仍按硬门）；交付真实性由 `verifyTaskProof` 的交付物存在/diff/真实命令退出码硬兜底，`blocked_reason` 仍独立强解析；Agent 提示明确 `blocked_reason` 只填阻断当前任务验收的真实缺陷，下游未实现项留空串。上述变化有单测/集成测试（`tests/plan-satisfiability.test.ts`、`tests/task-proof.test.ts` 等），未做真实模型 A/B。

---

## 5. 本轮文档修正

- `README.md` / `README.en.md`：内联产物改为“代码块、Web 预览、文件卡片、Monaco Diff 预览”；明确 Diff Accept/Reject 留给 U14；补充 START-HERE / GLOSSARY / FEATURE-TRUTH 入口。
- `docs/README.md`：顶部先指 START-HERE / TODO-NEXT / Legacy Inventory / FEATURE-TRUTH。
- 新增 `docs/START-HERE.md`、`docs/GLOSSARY.md`、`tests/README.md`、本文件。
- 修复 4 个历史坏链（`docs/archive/参考报告/borrowable-patterns.md` 与 `docs/reference/cc-connect-multica-borrowable-patterns.md` 的相对路径/缺失报告）。
- 新增 `scripts/check-doc-links.mjs` + `npm run docs:check`。

---

## 6. 仍未被本轮证明的声明

以下不是“假”，而是本轮没有重新实测；下次改动相关代码时补证据：

- 断网/刷新后的 SSE 补发（只有单元测试与代码路径）。
- Setup Wizard 的完整 UI 流程（只有组件与 onboarding 测试）。
- 会话批量归档/删除的完整 UI 流程。
- macOS / Linux 行为（README 已明确未验证）。
- 跨任务 `blocked_reason` 定向回退（2B）：2026-12-25 B2 实测自然触发 1 次（平台 `NODE_ENV` 诱因），`44326c4` 已补齐业务字段漂移型 2B 确定性集成测试（`tests/structured-result-channel.test.ts`）；B4-Go 全程 10/10 一次过未触发故障回退，真实 LLM 业务型 2B 场景待按需复验。
- 三模型混编验收：B4-Go 为全 OpenCode Go 单模型 100% 全绿实证（[B4-Go 报告](reports/2026-12-26-phase210-ab-eval-b4-go/README.md)）；Codex 额度恢复后补正式三平台混编验收。
- 运行中插话纠偏（`Mid-flight Steer`）与飞书/钉钉/Slack 外网群机器人：已通过本地真实 HTTP 监听器、HMAC 验签与 Playwright 3100 实点验收，尚未在真实外网飞书/钉钉群实测。
- 进程清理防误杀（短 taskId 生成规则 + 排除当前进程祖先链）已由 `tests/process-tree.test.ts` 与 `tests/u14-cleanup.test.ts` 覆盖；2026-12-26 全仓 30 项底盘审查缺陷已于 `76a38fe`/`63bb917`/`b4d15e1` 全部清零并由 `tests/chassis-batch-{a,b,c}.test.ts` 锁死（见 [底盘审查报告](reports/2026-12-26-chassis-code-review/README.md)）。
