# 功能真相对齐（Phase 0.2）

> 日期：2026-12-26 | 基线：ACP 三助手唯一接法 + U14 默认开启 + Phase 2.9 定向跨栈回退 + P0–P2 瘦身与高内聚低耦合分层重构 + Phase 2.10 P0 Batch 1–3 与 B1/B2 实测两轮根治加固 + B3-Go 机制终验 + 全仓底盘 30 项缺陷 Batch A/B/C 清零（`76a38fe` / `63bb917` / `b4d15e1`）+ 交付质量三件套（`44326c4`）+ 阶段 B 账本/队列/记忆及前端抽屉（`49f3c0c` / `dce8149`，199 files / 1,781 passed / 4 skipped） | 方法：代码阅读、测试文件、真实 CLI 三助手混合任务、独立复核、真实供应商/工具探针、真实无头浏览器布局复现与 3100 端口实点验收、独立评测 DB 的三模型/双平台复刻评测。
>
> 目的：README 不再包含“代码里没有、demo 里也没发生”的功能。以后新增功能声明，先在这里补证据。

---

## 1. README 功能声明逐条核对

| README 声明 | 证据 | 结论 |
|---|---|---|
| 7 个预设 Agent（含 Orchestrator）；群聊、1v1、@ 提及 | DB 实测 `isPreset=1` 共 7 个；`chat/route.ts` 分支；`chat-router.ts` | ✅ 可用 |
| 先对齐再执行：PM 确认 → 架构师拆解 → Agent 提问澄清；拆解失败 3 次硬停 | `alignment.ts`；`MAX_REPLAN_ROUNDS = 3`；`alignment.test.ts` | ✅ 可用 |
| Contract v1：`<authoritative_input>` / `declaredFiles` / `outputSchema` | `orchestrator/index.ts`、`execution.ts`；`e2e-contract.test.ts`、`escape-contract-tags.test.ts`、`task-result-persistence.test.ts` | ✅ 可用 |
| 文件边界审计：每批影子 git diff；敏感路径整批失败；普通越界只告警；共享目录不自动删 | `execution.ts`、`shadow-git.ts`；`execution-audit.test.ts`、`shadow-git*.test.ts`；run3 golden path | ✅ 可用 |
| ACP 三助手（OpenCode / Claude Code / Codex；唯一接法） | `src/lib/adapter/acp-*`、`resume-id.ts`、`process-registry.ts` 外部进程生命周期；Run9 普通混合 + Run11/24/25 U14 混合均 `VERIFY_RESULT: PASS`；Run12 Claude 确认/拒绝/停止；Run15 三家真实失败+redo/刷新恢复；Run16 供应商路由探针；Run17/20 中文路径；Run19 角色改名；Run26 三助手讨论；2026-12-07 P0 解除 OpenCode `default` 交互权限误锁 | ✅ 验收项通过；Codex 任意工具白名单按方案 C 接受差异（仅策略提示，不宣称等价）；详见 [ACP 验收](reports/2026-11-22-acp-three-agent-acceptance/README.md) |
| 角色身份与权限护栏 | `agent-identity.ts`、`project-permissions.ts`、`opencode-permissions.ts`；相关测试 | ✅ 可用 |
| 会话管理：搜索、分组、重命名、自动标题、批量归档/删除 | `session-list.ts`、`session-sidebar.tsx`；`session-list.test.ts`、`api-sessions-*.test.ts` | ✅ 可用（UI 细节未在本轮重走） |
| 任务与系统事件：批次/进度/系统校验分层，告警进抽屉，trace 可下载 | `task-card.tsx`、`system-event-drawer.tsx`、`task-trace-dialog.tsx`（含 `handleDownload`）；`system-events.test.ts`、`task-card.test.ts` | ✅ 可用 |
| 新手引导：Setup Wizard 后 3 步 checklist、示例需求、对齐三拍 | `onboarding.ts`、`setup-wizard.tsx`、`empty-state.tsx`；`onboarding.test.ts` | ✅ 可用（UI 未在本轮重走） |
| 可停止、可恢复：同会话串行；stop/delete 等真实退出；失败/阻塞可 redo | `session-lock.ts`、`cancellation.ts`、`stop/route.ts`；`session-stop-delete.test.ts`；真实 stop 测试；私聊 stop 文案已于 `f4cb3a5` 收口 | ✅ 可用 |
| 流式与回放：SSE；过程事件落库；断线/刷新按 seq 补发 | `event-log.ts`、`events-replay.ts`、`use-chat.ts`；`event-log-*.test.ts`、`events-replay.test.ts` | ✅ 可用（未做真实断网演练） |
| 内联产物与任务审查：代码块、附件文件卡片、U14 任务级 Diff / Accept / Reject / Rollback | 旧 `code-diff.tsx` / `web-preview.tsx` / `/api/sessions/[id]/files/accept` 已于 2026-12-07（`74ea830`）正式退役；任务级 U14 路径见 §3 | ✅ 可用（代码审查统一走 U14 任务级 Diff） |
| 复杂任务自主执行（三模型/双平台评测） | 2026-11-26 基线未进入编码（[基线报告](reports/2026-11-26-three-model-autonomous-eval/README.md)）；2026-12-06 Phase 2.9 复跑：5/5 实现任务落盘过测（[Phase 2.9 报告](reports/2026-12-06-phase29-three-model-eval/README.md)）；2026-12-07 复验：`VERIFY_TARGETS` 实测定向重置 3/5 失配上游，4 核心任务 Accept 写回后 23 pytest / 32 vitest / `vite build` 全绿（[定向回退复验报告](reports/2026-12-07-targeted-rollback-eval/README.md)）；2026-12-24 双平台预跑：5/5 `proof.json` 退出码全 0、`VERIFY_RESULT: PASS → phase=done`，2A/2C 生效，人工补声明 1 次（[双平台预跑报告](reports/2026-12-24-two-platform-prerun/README.md)）；2026-12-25 Phase 2.10 B1（[报告](reports/2026-12-25-phase210-ab-eval/README.md)，3/8 PASS）→ 加固后 B2（[报告](reports/2026-12-25-phase210-ab-eval-b2/README.md)，零人工修补 7/10 业务任务 PASS、0 业务代码失败、`architecture.md`/OpenCode 隔离/嵌套 `node_modules`/1800s 增量续跑/2B 均获实证，未达 `done` 阻断于多提交 cherry-pick 与 `NODE_ENV` 泄漏，均已于 `c5303cf` 用确定性测试根治）；2026-12-26 B3-Go（A 方案 OpenCode Go 阵容）零人工修补 + 1 次允许的「继续执行」到达 `phase=done`，10/10 Proof PASS、9/9 拓扑 Accept、独立 pytest 320 / vitest 120 / build 与真实 uvicorn API/SSE 冒烟通过，但 UI 冒烟发现生成应用 `CompareTray` 定位缺陷与 favicon 404，UI 未全绿（[B3-Go 报告](reports/2026-12-26-phase210-ab-eval-b3-go/README.md)） | ⚠️ **部分达成（AgentHub 机制链已走通 done + Accept + 独立测试 + API；生成应用仍有真实浏览器布局缺陷，不宣称全自动一次交付大型复杂项目）** |
| 任务完成语义 | Phase 2.9 已改为 `pending → in_progress → reviewing → completed`：`task-proof.ts` 校验文件存在、三态 diff（`audit_unavailable / no_change / changed`）、`blocked_reason` 为空、schema、真实命令退出码与文件边界，落盘 `proofs/<sessionId>/<taskId>.json`；worktree 清理由 `u14/lifecycle.ts` 统一回收进程树与腾退 `cleanup_pending`；2026-12-25 起 Plan Compiler 默认 `schemaMode='soft'`（显式 `hard` 保留），常规 Proof 失败走增量纠偏保留 worktree/CLI 会话，同因两连击止损 `failed`，Gate 2 达上限明确 `failed` | ✅ **单任务完成已证明**；设计见 [任务执行契约](design/task-execution-contract.md) |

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
- 质量门 parity 已补：U14 与 legacy 共用 `runCompletionQualityGates`（schema → structured monitor → correction / LLM review → preflight）；2026-12-25 Phase 2.10 起常规 Proof 失败默认增量纠偏（保留 worktree + CLI 会话、注入失败命令/退出码/摘要），同因两连击止损 `failed`；仅 audit 越界/未知 diff 或上游回退才 invalidate CLI + 删除旧 worktree 重建；Gate 2 达 `maxCorrections` 仍要求纠偏时明确 `failed`；U14 已补 `start` trace；系统验证任务只读，跳过 correction / LLM review。确定性 parity harness 通过。
- 2026-11-20 固定输入真实 CLI Run6/7/8 **3/3 PASS**：三次全新 DB/项目，3 个代码任务 + 验证任务，依赖链 `index → styles → app → verify`；均 `VERIFY_RESULT: PASS`，执行后 Accept 前项目不变，Accept/Reject/Rollback 全部 200，最终回 baseline；analytics 状态序列一致。证据见 [固定输入验收报告](reports/2026-11-20-u14-fixed-input-acceptance/README.md)。
- 跨文件契约：U14 通过显式依赖链让下游读取上游实际 id/class；若验证仍失败，会把验证报告作为 correction 写回上游代码任务并自动重跑验证（`tests/u14-verification-correction.test.ts`）。U14 默认开启，`off` 为逃生门。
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
- 跨任务 `blocked_reason` 定向回退（2B）：2026-12-25 B2 实测首次自然触发并闭环（`strategy=structured_targets` 定向回退上游 `ad3e8014` → 上游修复 → 下游 PASS），但诱因是平台 `NODE_ENV=production` 泄漏而非业务接口/SSE 字段漂移；业务型 2B 仍需独立场景验证。
- 2026-12-25 Phase 2.10 全套底盘修复（含 `c5303cf` 单提交 squash 不变量、多提交范围兜底、按任务隔离建树异常、全仓子进程宿主环境清洗、OpenCode 隔离与 `agenthub` 异步加载重试）已通过 190 文件 / 1,710 passed 确定性测试与干净构建验证；2026-12-26 B3-Go（A 方案 OpenCode Go 阵容）0 人工修补 + 1 次「继续执行」到达 `done`，10/10 Proof PASS、9/9 Accept、独立 pytest 320 / vitest 120 / build 与 API/SSE 冒烟通过，但 UI 冒烟发现生成应用 `CompareTray` 定位缺陷与 favicon 404，UI 未全绿；规格小节需求派生与结构化结果独立通道未做，因此仍不宣称可自主完成复杂项目。
- 进程清理防误杀（短 taskId 生成规则 + 排除当前进程祖先链）已由 `tests/process-tree.test.ts`（fake 进程表）与 `tests/u14-cleanup.test.ts` 的 Windows CWD 真实子进程测试覆盖；未在真实 ACP 长任务上重跑进程终止冒烟。
- **2026-12-26 全仓底盘对抗式审查已识别但尚未修复的已知缺陷（30 项：12 P0 / 13 P1 / 5 P2）**：含 Windows Stop 进程在 grace 期退出后 `taskkill` exit-128 死锁、内置 MCP Server 在 Windows 三重启动失败（`where.exe` 无后缀 `npx` / `cmd.exe` 引号 / 缺 `tsx`）、`task-proof` Windows `cmd.exe` 破坏带引号验收命令、`isSensitivePath` 漏判子目录（如 `frontend/package.json`）与大小写、OpenCode 后台/讨论及私聊委派权限绕过、U14 Accept/Rollback/Redo 事务边界与 `GET` 5 分钟重置丢 Proof 等；详见 [2026-12-26 底盘审查报告](reports/2026-12-26-chassis-code-review/README.md)。
