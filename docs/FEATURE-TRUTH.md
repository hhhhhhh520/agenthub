# 功能真相对齐（Phase 0.2）

> 日期：2026-12-06 | 基线：ACP 三助手唯一接法 + U14 默认开启 + 三模型自主评测基线 | 方法：代码阅读、测试文件、真实 CLI 三助手混合任务、独立复核、真实供应商/工具探针、独立评测 DB 的三模型复刻评测。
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
| 双 CLI：Claude Code + OpenCode；工具白名单、default/auto、进程池/配置指纹 | 适配器与 process-registry 测试；run3 同一会话混合平台（前端 Claude Code，后端/测试 OpenCode） | ✅ 可用 |
| ACP 三助手（OpenCode / Claude Code / Codex；唯一接法） | `src/lib/adapter/acp-*`、`resume-id.ts`、process-registry 外部 entry；Run9 普通混合 + Run11/24/25 U14 混合均 `VERIFY_RESULT: PASS`；Run12 Claude 确认/拒绝/停止；Run15 三家真实失败+redo/刷新恢复；Run16 供应商路由探针；Run17/20 中文路径；Run19 角色改名；Run26 三助手讨论 | ✅ 验收项通过；Codex 任意工具白名单按方案 C 接受差异（仅策略提示，不宣称等价）；详见 [ACP 验收](reports/2026-11-22-acp-three-agent-acceptance/README.md) |
| 角色身份与权限护栏 | `agent-identity.ts`、`project-permissions.ts`、`opencode-permissions.ts`；相关测试 | ✅ 可用 |
| 会话管理：搜索、分组、重命名、自动标题、批量归档/删除 | `session-list.ts`、`session-sidebar.tsx`；`session-list.test.ts`、`api-sessions-*.test.ts` | ✅ 可用（UI 细节未在本轮重走） |
| 任务与系统事件：批次/进度/系统校验分层，告警进抽屉，trace 可下载 | `task-card.tsx`、`system-event-drawer.tsx`、`task-trace-dialog.tsx`（含 `handleDownload`）；`system-events.test.ts`、`task-card.test.ts` | ✅ 可用 |
| 新手引导：Setup Wizard 后 3 步 checklist、示例需求、对齐三拍 | `onboarding.ts`、`setup-wizard.tsx`、`empty-state.tsx`；`onboarding.test.ts` | ✅ 可用（UI 未在本轮重走） |
| 可停止、可恢复：同会话串行；stop/delete 等真实退出；失败/阻塞可 redo | `session-lock.ts`、`cancellation.ts`、`stop/route.ts`；`session-stop-delete.test.ts`；**本轮真实 stop 测试** | ✅ 可用，有 1 个 UX 小缺口（见 §2） |
| 流式与回放：SSE；过程事件落库；断线/刷新按 seq 补发 | `event-log.ts`、`events-replay.ts`、`use-chat.ts`；`event-log-*.test.ts`、`events-replay.test.ts` | ✅ 可用（未做真实断网演练） |
| 内联产物：代码块、Web 预览、文件卡片、Diff（Accept/Reject）、Monaco 编辑器 | 解析器/组件/旧 accept API 存在；任务级 U14 路径见 §3 | ⚠️ **部分**：任务级 Accept/Reject 默认启用；artifact diff 未接线；Monaco 实际是 Diff 预览，不是通用编辑器 |
| 复杂任务自主执行（三模型评测） | 2026-11-26 基线未进入编码（[基线报告](reports/2026-11-26-three-model-autonomous-eval/README.md)）；2026-12-06 Phase 2.9 复跑：5/5 实现任务（Codex 后端 ×2、OpenCode 前端 ×2、Claude E2E ×1）全部编码通过并落盘 56 个文件（`pytest` 31 passed、`vitest` 7 文件全过、`vite build` 0 错误），随后 `verify-*` 诚实拦下前后端 `CompareResponse` 字段偏差，全量上游重跑触发单请求 60 分钟上限 | ⚠️ **部分达成（可验证执行已打通，不宣称全自动一次交付复杂项目）**；证据见 [Phase 2.9 评测报告](reports/2026-12-06-phase29-three-model-eval/README.md) |
| 任务完成语义 | Phase 2.9 已改为 `pending → in_progress → reviewing → completed`：`task-proof.ts` 校验文件存在、三态 diff（`audit_unavailable / no_change / changed`）、`blocked_reason` 为空、schema、真实命令退出码与文件边界，落盘 `proofs/<sessionId>/<taskId>.json`；worktree 清理由 `u14/lifecycle.ts` 统一回收进程树与腾退 `cleanup_pending` | ✅ **单任务完成已证明**；设计见 [任务执行契约](design/task-execution-contract.md) |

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
- **UX 小缺口**：私聊分支在 stop 时先发出 `执行失败: Session ... cancelled`，而不是统一的“执行已停止”。原因是 `chat/route.ts` 的 private 分支 catch 先于外层取消判断发错。本轮不改代码，记录为后续小修。

**结论**：README 的“stop/delete 会取消执行并等待进程真实退出”成立；真实进程退出已从 ProcessRegistry 返回值确认。

---

## 3. Diff Accept / Reject：artifact 未接线；任务级 U14 默认启用

**旧 artifact 路径（仍未接线）**：

1. 解析器支持 `<!-- artifact:diff ... -->...<!-- /artifact -->`（`message-parser.ts`）。
2. 聊天区有 `CodeDiff` + Accept/Reject 按钮，Accept 调 `POST /api/sessions/[id]/files/accept`（`chat-area.tsx`）。
3. **没有任何 prompt 指示 Agent 输出 `artifact:diff`**；DB 实测 `artifact:%` = 0。
4. accept 路由的写入根是 `process.cwd()/workspaces/<sessionId>`，**不是** `Session.projectDir`；`target=project` 已被 403 禁用。

**任务级 U14 路径（默认启用）**：

- 服务端从 task commit 生成 diff；新增 `GET /api/sessions/[id]/tasks/[taskId]/diff`、`POST .../accept|reject|rollback`。
- Accept 经过基线 hash 冲突检查、备份、`meta.operation` 日志后写回 `projectDir`；Reject/Rollback 支持下游失效与级联。
- 2026-11-19 真实 CLI 机制链路（1 次）：执行完成时项目目录只有 baseline；Accept index 只写 index、Reject styles 不改项目、Accept app 写 app、Rollback app/index 回到 baseline；UI review 标签一致。但系统验证任务明确“未通过”（index 未引用 CSS/JS、选择器不匹配）；功能 golden path 未通过。报告见 [reports/2026-11-19-u14-golden-path](reports/2026-11-19-u14-golden-path/README.md)。
- 后续 `4c5a14f` / `e57006f` / `6e16840` 已修：无文件任务 `not_applicable` 且不阻塞下游；传递依赖 Accept 检查；系统验证失败阻止 done；验证任务按 `verify-` ID 识别；目录缺失但分支残留的 worktree 可清理。
- **当前代码现状（2026-11-19 收尾批次）**：验证门已改为共享的行尾 `VERIFY_RESULT: PASS|FAIL` 标记（`src/lib/execution/verification.ts`）；U14 与 legacy 共用 `enforceSystemVerification` 完成门禁；`verification` trace 记录状态、原始标记、摘要。redo 清理改为目录 + Git worktree 注册项 + `task/<id>` 分支三段确认，失败 `409 WORKSPACE_CLEANUP_FAILED` 并保留任务状态/`workspacePath`。
- 质量门 parity 已补：U14 与 legacy 共用 `runCompletionQualityGates`（schema → structured monitor → correction / LLM review → preflight）；U14 纠偏会重置任务、invalidate CLI、删除旧 worktree，并从 accepted + 依赖闭包重建，最多 3 次；U14 已补 `start` trace；系统验证任务只读，跳过 correction / LLM review。确定性 parity harness 通过。
- 2026-11-20 固定输入真实 CLI Run6/7/8 **3/3 PASS**：三次全新 DB/项目，3 个代码任务 + 验证任务，依赖链 `index → styles → app → verify`；均 `VERIFY_RESULT: PASS`，执行后 Accept 前项目不变，Accept/Reject/Rollback 全部 200，最终回 baseline；analytics 状态序列一致。证据见 [固定输入验收报告](reports/2026-11-20-u14-fixed-input-acceptance/README.md)。
- 跨文件契约：U14 通过显式依赖链让下游读取上游实际 id/class；若验证仍失败，会把验证报告作为 correction 写回上游代码任务并自动重跑验证（`tests/u14-verification-correction.test.ts`）。U14 默认开启，`off` 为逃生门。
- 设计/实现入口：[u14-isolated-workspace.md](design/u14-isolated-workspace.md) + `src/lib/u14/`。

**结论**：README 不再说“Accept/Reject 完全没有”；准确说法是“任务级 Accept/Reject 默认启用；artifact diff 仍未接线”。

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

**建议**：后续可在 `execution.ts` 把 schema 警告与纠偏消息合并为一条系统事件（保留 trace 两条），或让前端系统事件抽屉按 `taskId + signal` 聚合。未拍板前不要动。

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
