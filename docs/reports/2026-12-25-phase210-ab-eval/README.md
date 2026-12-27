# Phase 2.10 P0 真实端到端 A/B 复验评测报告（2026-12-25）

> **结论（不粉饰）：B 组未做到零人工介入完成全栈交付，也没有到达 `phase=done`。** 本轮 **0 次人工修补**、0 源码 / DB / 契约改动，但执行在约 51 分钟时因两个进行中任务分别触发 **ACP 180 秒无输出看门狗**与 **30 分钟单任务超时**被判 `failed`，剩余 4 个任务（含 `verify-5`）无法派发。按约定只额外发送了 1 次「继续执行」，确定性路由到 `execute` 正确，但没有任何就绪任务可跑，16 秒后原样停在 `execution`。
>
> 正面变化：**Phase 2.10 的计划可满足性修复生效**——架构师一次编译出 9 个任务（8 个带契约的代码/文档任务 + 1 个 verify），无 repair、无 `PLAN_INVALID`；前 3 个任务各 **1 次启动即 Proof PASS**，0 次 Proof 失败 / 纠偏（12-24 A 组任务 A 因 `pytest exit=5` 循环 4 次）。**但阻断点已转移**：不再是“契约不可满足 + 推倒重写”，而是“**慢模型静默/执行超时 + 失败依赖阻塞后无法续跑**”。
>
> 重要缺口：`architecture.md` 落盘机制在真实回复上**未触发**（发现 fence 解析 fallback 缺陷）；依赖块 12k 预算、增量纠偏、同因止损、2B 均未在本轮获得真实触发证据。**未执行 Accept、写回、独立测试与全栈冒烟**（核心任务未全部完成，按规则不凑通过）。

- 日期：2026-12-25
- 分支：`feature/acp-agent-transport`；B 组代码基线 `e2f25af`（运行工作树 HEAD `ca11ef0` 仅比它多 10 个文档同步提交，代码一致；工作树中另有评测开始前已存在、未触碰的 `CLAUDE.md` 未提交文档改动）
- 评测规格：`D:\agenthub-eval-phone-pick-20261126\project\EVAL_SPEC.md`（与本报告使用的隔离副本 SHA-256 均为 `bb46f51d…c35a`）
- 隔离环境：`D:\agenthub-eval-phone-pick-20261225\`（独立 DB `agenthub.db`、`project\` 仅含 `EVAL_SPEC.md`、独立 `workspaces\` 与 `logs\`；未触碰主库 `dev.db`、未触碰 `D:\agenthub-eval-phone-pick-20261224\`）
- 评测会话：`61d59a97-2180-4d83-afdd-3b4ebbff27bc`（`permissionMode=auto`，U14 默认开启）
- A 组数据口径：**未重跑 A 组**，采用 [`2026-12-24 双平台预跑报告`](../2026-12-24-two-platform-prerun/README.md) 中 `@ 8d5873a` 的结果，并用 `failure_stats.py` 对 12-24 DB 重算核对（见 [`failure-stats-a-1224.txt`](failure-stats-a-1224.txt)）

## 1. A/B 硬指标对比

| 指标 | A 组（12-24 @ `8d5873a`） | B 组（12-25 @ `e2f25af`） | 根因报告目标 | 判定 |
|---|---|---|---|---|
| 是否 0 人工介入到达 `done` | 否；人工补声明/契约 1 次后 `done` | **否**；0 人工修补，但停在 `execution` | 是 | ❌ 未达标 |
| 人工介入次数 | 1（补任务 A/C 声明与契约、重算 hash、改 `correctionCount`、重启） | **0**（仅按约定发送 Turn1 / 确认需求 / 确认执行 / 1 次允许的继续执行） | 0 | 0 修补达成，但未完成 |
| 任务数 | 5（4 任务 + 1 verify） | 9（8 任务 + 1 verify；`verify-5` 自动生成） | — | 计划更细 |
| 任务最终分布 | 5 completed / 0 failed / 0 pending，`phase=done` | 3 completed / 2 failed / 4 pending（含 verify），`phase=execution` | — | ❌ |
| 启动次数合计 / 每任务平均启动次数 | 11 次 / **2.2**（任务 A 6、B 1、C 1、D 2、verify 1） | 5 次 / **0.56**（9 任务口径；已启动的 5 任务各 1 次 = **1.0**） | < 1.5 | ⚠️ 数字达标但只覆盖 5/9 任务，不能视为完成 |
| Proof 通过 / 失败总数 | 5 通过（5 份 proof.json）/ **5 失败** | 3 通过（3 份 proof.json）/ **0 失败** | — | — |
| 非代码原因 Proof 失败占比 | **5/5 = 100%**（4 次 `pytest exit=5` 缺测试声明；1 次 schema hard 缺 JSON 块） | 无 Proof 失败（0/0）；另有 **2 次非代码原因任务失败**：ACP 无输出超时、1800s 任务超时（占已启动 5 任务的 40%） | < 20% | ❌ 未达标 / 无有效 Proof 样本 |
| schema 伪失败数 | 1（`bd6b588e` hard schema 缺 JSON 块） | **0**（8/8 契约 `schemaMode=soft`；3 个完成任务 `schema=ok`） | 0 | ✅ 达标 |
| 纠偏模式分布 | 5 次自动纠偏全部是清空重置（另有补声明后 1 次重做，共 6 次 worktree 清理）；incremental 0 | incremental 0 / reset 0（无 Proof 失败，未触发） | — | — |
| 同因止损命中 | 0（旧版无此机制；任务 A 同因 `exit=5` 连续 4 次） | 0（未触发） | — | — |
| 依赖块截断日志 | 3 条（`13782→4360`、`9113→6199`、`9113→6093`） | **0 条**（前 3 个任务上游依赖块小；12k 骨架优先预算未获验证） | — | — |
| 2B 自然触发次数 | 0 | **0**（`verify-5` 未运行，无 `blocked_reason`） | ≥ 1 | ❌ 未验证 |
| 总墙钟耗时 | **148.9 分钟**（13:28:51→15:57:47 UTC；补声明后有效执行 53.6 分钟） | **60.5 分钟**到 Turn2 停止（计划 8.0 分钟 + 执行 51.0 分钟）；到 Turn3 结束共 **64.6 分钟**；未完成 | < 60 分钟且完成 | ❌ 未达标 |
| Accept + 写回 + 全栈实跑 + 冒烟 | 12-24 报告未记录 | **未执行**（核心任务未全部完成；`project\` 仍仅 `EVAL_SPEC.md`） | — | — |

> 口径说明：A 组的 5 次 Proof 失败与 4 次自动纠偏 + 1 次补丁后重做来自 `failure_stats.py` 对 12-24 DB 的输出；12-24 报告原文为“纠偏/重做触发 6 次工作树清理”。B 组的 `0.56` 是 9 个计划任务的启动均值，因 4 个任务从未启动而不具可比性；按实际启动任务算为 `1.0`。

## 2. 模型与权限配置（与 12-24 A 组严格对齐）

| 角色 | 平台 | 模型 | `tools` |
|---|---|---|---|
| Orchestrator | OpenCode | `opencode/deepseek-v4.1-flash-free` | `[]` |
| 产品经理 | OpenCode | `opencode/deepseek-v4.1-flash-free` | `["Read","Glob","Grep"]`（只读） |
| 架构师 | Claude Code | 本地 Spark X2.6（`spark2_5`，`http://127.0.0.1:8012`） | `["Read","Glob","Grep"]`（只读） |
| 前端工程师 | OpenCode | `opencode/deepseek-v4.1-flash-free` | 读写 + Bash |
| 后端工程师 | OpenCode | `opencode/deepseek-v4.1-flash-free` | 读写 + Bash |
| 测试工程师 | Claude Code | 本地 Spark X2.6（`spark2_5`，`http://127.0.0.1:8012`） | 读写 + Bash |
| UI 设计师 | Claude Code | 本地 Spark X2.6（`spark2_5`，`http://127.0.0.1:8012`） | 只读（未加入本次会话） |

- 模型探活：`opencode models` 列表含 `opencode/deepseek-v4.1-flash-free`；本地 `llama-server.exe` 按 12-24 参数（`-c 98304 -cram 1024 -fa on -ctk q8_0 -ctv q8_0 -ngl 99 --jinja --port 8012 -a spark2_5`，加载 `Spark-X2.6-4B-Q4_K_M.gguf`）启动，`POST /v1/messages` 返回 200。
- Codex：按额度耗尽跳过，与 12-24 相同。
- 运行参数：`AGENTHUB_U14_ISOLATION=on`、`AGENTHUB_MAX_PARALLEL_TASKS=3`、`AGENTHUB_AGENT_TASK_TIMEOUT_MS=1800000`、`next start -H 127.0.0.1 -p 3100`；`prisma db push` + `tsx prisma/seed.ts` 建独立库（含去技术栈化新预设，再按上表配置平台/模型/工具）；实际生效配置见 [`agents-config.json`](agents-config.json)。
- 角色配置对齐过程未改 AgentHub 源码；数据库只写入本隔离库。
- `server.err.log` 全程仅有两条：`[acp] model "spark2_5" 不在 claude-code 的可用模型列表中，使用默认模型`（Spark 本地端点仍正常工作）与 `[event-log] 过程事件触顶(500)，丢弃最旧`。

## 3. 执行时间线（UTC，2026-12-25）

| 时间 | 事件 |
|---|---|
| 17:00:16 | Turn1 POST：发送“请阅读 EVAL_SPEC.md…先给出架构方案和任务计划等待我确认” |
| 17:00:46 | 产品经理输出需求理解，停在 `alignment / pm_confirm`（30s） |
| 17:00:51 | 发送确认消息“确认需求，请由架构师拆解架构方案与可执行任务计划” |
| 17:08:18 | 架构师完成：一次编译通过 **9 个任务（8 个带契约 + `verify-5`）**，17 条需求，8 份契约落盘；未出现 repair / `PLAN_INVALID`（447s） |
| 17:09:40 | Turn2 POST“确认执行”；17:09:52 决策 `execute`（无纠正） |
| 17:09:53 | 批次 1：`55f855d3`（契约文档）启动 |
| 17:21:23 | `55f855d3` **Proof PASS**（1 次启动；`docs/api-contract.md` 1067 行） |
| 17:21:24 | 批次 2：`ea65735f`（后端骨架）与 `bf519042`（前端骨架）并行启动 |
| 17:30:34 / 17:30:39 | `ea65735f` **Proof PASS**（`pytest -q` 9 passed）、`bf519042` **Proof PASS**（`npm test` 32 passed + `npm run build` 成功） |
| 17:30:40 | 批次 3：`a438e55b`（后端规则引擎）与 `4f938ffb`（前端聊天 UI）并行启动 |
| 18:00:41 | `4f938ffb` 最后一条过程事件（仍在调试 headless Edge 截图验证脚本） |
| 18:00:43 | `a438e55b` → `failed: ACP 无输出超过 180000ms`；`4f938ffb` → `failed: [withTimeout] 超时 1800s`。Turn2 SSE 结束：“执行结束，系统验证尚未执行（等待上游任务完成）。可继续执行或重做失败任务。” |
| 18:04:39 | Turn3 POST“继续执行”（约定的 1 次） |
| 18:04:55 | 决策 `execute`（无纠正；`decisionTrace` 显示 LLM 已直接提议 execute），`handleExecutionU14` 无就绪 pending 任务，16 秒后返回同样等待提示，状态不变 |

- 计划阶段墙钟：8.02 分钟（17:00:16→17:08:18）；执行阶段：51.05 分钟（17:09:40→18:00:43）；全程 64.65 分钟。
- 任务详情与完整 trace 摘要见 [`final-state-summary.json`](final-state-summary.json)。

## 4. 计划、契约与 Phase 2.10 新机制逐项验证

### 4.1 架构师产出

- 9 个任务：`55f855d3` 契约文档 → `ea65735f` 后端骨架 ∥ `bf519042` 前端骨架 → `a438e55b` 后端规则/查询对比 API ∥ `4f938ffb` 前端聊天/卡片 → `b152b6d7` `/api/chat` SSE + LLM 兜底 ∥ `ece8257d` 对比托盘/视图 → `7f584421` 收口验收 + README → `verify-5` 系统验证。
- 8 份契约（[`contracts/`](contracts/)）：`schemaMode` **全部 `soft`**；7/8 带 `allowedScopes`（`app/**`、`tests/**`、`frontend/src/**`；单文件契约文档任务无 `allowedScopes`）；并行前后端 scope 互斥；`requiredTools` 与只读/读写角色匹配；验收命令均声明了对应测试/构建/入口文件（`pytest -q`、`npm test`、`npm run build` 的 cwd 与 `package.json`/`index.html`/测试文件齐全）。
- 计划一次通过：SSE 中没有 `任务计划未通过校验`、`PLAN_INVALID`、`可满足` 等 repair 提示，Plan Compiler 未触发任何修复轮次。

### 4.2 Phase 2.10 新机制真实验证情况

| 机制 | 本轮真实结果 | 证据/说明 |
|---|---|---|
| `plan-satisfiability` | ✅ 正向生效（负向未触发） | 8/8 契约命令可满足；前 3 个任务 1 次启动即 Proof PASS，未复现 12-24 的 `pytest exit=5` 不可满足循环。没有出现需要 repair 的坏计划，因此未实测 `UNSATISFIABLE_ACCEPTANCE_COMMAND` 拦截 |
| `architecture.md` 落盘共享事实源 | ❌ **未落盘**（新发现缺陷） | `workspaces/contracts/<sid>/` 只有 8 份契约 JSON，没有 `architecture.md`；server 日志也没有 `架构方案已落盘共享事实源`。根因见 §6.1。任务 `55f855d3` 在 SSE 中明确说“工作区里只有 EVAL_SPEC.md，没有独立设计稿；本次注入的权威输入已给出完整契约要点，我据此撰写契约文档” |
| 依赖块骨架优先 12k 预算 | ⚠️ 未触发 | `server.out.log` / `server.err.log` 无“依赖块已截断”日志；只完成了前 3 个任务，依赖块都很小，无法验证优先保留骨架逻辑 |
| 默认 `soft` schema | ✅ 配置生效；未遇到失败场景 | 8/8 契约 `schemaMode=soft`；3 个完成任务的 `proof.schema=ok`；0 次 schema 失败 |
| `allowedScopes` | ✅ 配置生效；部分行为可见 | 7/8 契约带目录范围；`4f938ffb` 在 `.verify-tmp/` 写 10 张截图（范围外）被审计隔离到 `backups/undeclared/4f938ffb-…/.verify-tmp/`，其 `frontend/src/**` 内的源码改动保留在 worktree；3 个完成任务 `audit=pass`。尚未出现“scope 内额外文件通过审计”的完成样本 |
| 增量纠偏 + 同因止损 | ⚠️ 未触发 | 本轮 0 次 Proof 失败、0 次纠偏；两个失败任务是 agent 运行期超时而非 Proof 失败，未进入纠偏分支 |
| `explicit-intent` 确定性入口 | ⚠️ 路由正确，但覆盖表未触发 | `确认执行` 与 `继续执行` 的 `llmProposal.action` 都已是 `execute`，`corrections=[]`；未出现需要把 `delegate/self` 纠正为 `execute` 的真实场景。`继续执行` 确实进入 `execute` 且 16 秒返回 |
| 2B 跨任务 `blocked_reason` 定向回退 | ❌ 未触发 | `verify-5` 未运行，没有任何 `blocked_reason`；仍只有单测证据 |
| `redo` 契约保留 / Gate 2 上限 / Gate 1 竞态 | ⚠️ 未触发 | 无 redo、无 Gate 2 / 纠偏 |

## 5. 本轮未执行 Accept / 全栈实跑 / 冒烟的原因

- 按任务要求，只有“全部核心任务完成”后才执行 Accept 写回、在写回后的 `project\` 上独立跑 `pytest -q` / `npm test` / `npm run build`、启动 `uvicorn` + 前端并做 `/api/phones`、`/api/chat` SSE、`/api/compare` 与前端浏览器冒烟。
- 本轮 8 个代码/契约任务只完成 3 个（契约文档 + 后端骨架 + 前端骨架），后端规则/API 与前端聊天/对比/验收/README/系统验证均未完成，**不具备可运行的全栈产物**。因此：
  - Accept 调用 0 次；`meta.json` 中 `acceptedOrder=[]`、`acceptedSha=baselineSha=06cafcd5fac45b8ff15550d09d2011e1800e4f20`；
  - 未运行独立测试/构建，未启动 18000 / 15173 端口服务，未做 API/UI 冒烟；
  - 未手修、未补声明、未改契约、未调用 redo 凑通过。
- 零污染检查（运行结束后）：`project\` 仅含 `EVAL_SPEC.md`（SHA-256 与源规格一致，见 [`proof-and-verification.md`](proof-and-verification.md) §3）。
- 评测服务清理：AgentHub `3100` 与 Spark `8012` 已停止，3100/8012/18000/15173 复查无监听，评测目录无残留子进程。

## 6. 新发现的问题与根因分析（按优先级）

### 6.1 [P0·新缺陷] `architecture.md` 在真实架构师回复上未被解析/落盘

- **现象**：计划编译成功但 `architecture.md` 未写入；`agent-executor.ts` 的共享事实源注入依赖 `existsSync(archPath)`，因此下游任务完全没有看到架构方案正文，只能依赖任务描述与契约文档。
- **根因链**：`parseArchitectPlanOutput`（`src/lib/services/architect-plan-prompts.ts`）先用 fence 扫描找含 `"tasks"` 的 `json` 代码块。本轮架构师原始输出共 37,786 字符，包含大量短反引号/代码围栏（统计到 739 个三反引号序列，为奇数，配对错位），fence 扫描没有匹配到真正的 plan.json 块；随后的 `parseJSON(rawOutput)` 兜底逐字符提取成功了 plan.json，但该分支固定返回 `architectureMd: ''`。`architect-plan.ts:120` 的 `architectureSummary = architectureMd || (preservedArchText !== candidateOutput ? preservedArchText : '')` 因 `preservedArchText` 初始值就是 `candidateOutput`，结果仍为空串；`if (architectureSummary.trim())` 为假，`saveSessionArchitecture` 被跳过，且没有任何告警日志。
- **直接证据**：对 SSE 中 `agentId=架构师` 的 text 分片重放 `parseArchitectPlanOutput` 的 fence 逻辑，结果无任何 fence 匹配到 `"tasks"`；而取原始输出里最后一个 ` ```json ` 到其后 ` ``` ` 之间的内容直接 `JSON.parse` 成功（8 个任务、`JSON.parse OK`）。
- **影响**：Phase 2.10 的核心交付物“共享架构事实源”在本次真实运行中没有生效；本次因契约文档任务产出了 1067 行 `docs/api-contract.md` 才没有导致前后端漂移，但这是偶然补偿，不是机制保证。
- **建议**：兜底 `parseJSON(rawOutput)` 路径也要保留架构正文（用匹配到的 JSON 起止位置切除后得到 `architectureMd`，而不是返回空串）；fence 扫描改为按行识别围栏起点/终点或直接尝试解析“最后一个 ` ```json ` 起、配对围栏止”的内容；落盘为空时打印 warning 并记录诊断。

### 6.2 [P0] 慢模型/静默步骤被 ACP 180 秒空闲看门狗直接判任务失败

- **现象**：`a438e55b`（后端规则引擎，7 个交付文件）启动 30 分钟后以 `ACP 无输出超过 180000ms` 失败；worktree `git status` 为空，说明它尚未写出任何文件。
- **根因**：`acp-adapter.ts` 的 `idleTimeoutMs` 默认 `NO_DATA_TIMEOUT_MS=180000`，在等待流式下一帧时计时。该任务已读完 1067 行契约、上游模型/仓库/种子测试，随后陷入长时间静默（Free 模型/供应商流停顿或超长无输出推理），180 秒后被 `AcpTimeoutError` 直接终止，任务落 `failed` 且不重试。对“先读大量契约再思考”的任务，3 分钟无输出门槛过紧；且失败发生在 agent 层，Phase 2.10 的增量纠偏/止损根本没有机会介入。
- **建议**：把 ACP 空闲超时做成可配置（评测/慢模型场景 ≥600s）并区分“工具调用静默执行中”与“模型流停顿”；对瞬时静默/供应商超时走可恢复路径（保留 worktree，重试或续跑），不要把整个任务直接判死；日志记录最后收到的 chunk 时间与阶段（thinking/tool_use）。
- **后续 SSE 深挖勘误（2026-12-25）**：逐条回放 `turn2-exec-sse.log` 后确认，`a438e55b` 在数据行 **#10426（0 基 #10425）** 发出最后一条 thinking 后即已断流（SSE 中再无其任何事件）；批级 `Promise.all` 一直等到 `18:00:43` 才与 `4f938ffb` 的超时一起把两者写库为 `failed`，所以“18:00:43 才失败”只是落库时间，不是它实际停摆的时间。

### 6.3 [P0] 30 分钟单任务超时仍被“自验证失控”的大任务击穿

- **现象**：`4f938ffb`（前端聊天 UI，9 个交付文件）在 30 分钟内已写出 `ChatPanel.tsx`、`MessageList.tsx`、`EmptyState.tsx`、`PhoneCard.tsx`、`useChat.ts` 及测试、并修改 `App.tsx`/`styles.css`，随后自行用 headless Edge + CDP 做 10 张截图的视觉验收，同时调试 PowerShell 重定向 BOM，最终在 18:00:43 触发 `[withTimeout] 超时 1800s`；源码改动仍在 worktree 中未提交、无 Proof。
- **根因**：契约/编译器的任务粒度仍偏大（本轮 7 份契约有 7–12 个交付物、7–10 个源码/测试文件；prompt 的“≤6 源文件”只是建议、编译器未限制）；慢免费模型单任务已接近 15–20 分钟，再叠加 agent 自发的浏览器视觉验证就超过 30 分钟；`budget.deadlineMs=900000` 写在契约里但运行期实际用全局 `AGENTHUB_AGENT_TASK_TIMEOUT_MS=1800000`，没有任务级预算/超时预警让 agent 在预算内收尾，也没有“先提交核心实现再做自测”的检查点。
- **建议**：编译期限制单任务源文件/交付物上限并强制垂直切片；在 prompt/运行时给任务级墙钟预算，接近 80% 时注入“立即收尾/提交/输出 JSON”指令；把浏览器级视觉验收留给 `verify-*` 或专门的轻量任务；超时前先落盘可复用检查点（本轮部分文件只能留在 worktree 里，无法自动续跑）。
- **后续 SSE 深挖勘误（2026-12-25）**：事件数据行 `#11455`（0 基 `#11454`）已出现 `Test Files 3 passed / Tests 49 passed`，`#11480`（0 基 `#11479`）显示 `npm run build`（`tsc --noEmit && vite build`）成功；即全部 49 个测试与 `vite build` 在超时前已完成。超时主因不是功能未写完，而是 OpenCode 子任务未隔离宿主 `~/.config/opencode/AGENTS.md`（及个人 MCP/plugins），加上上游汇报触发了额外的无头 Edge 截图验证循环，直到 `18:00:43` 撞上 1800s 任务超时。

### 6.4 [P0·机制缺口] `failed` 任务阻断所有下游，`继续执行` 不会重试失败任务

- **现象**：Turn2 结束后 4 个 pending 任务均直接或间接依赖两个 failed 任务。发送允许的「继续执行」后，`explicit-intent` 正确路由到 `execute`，但 `handleExecutionU14` 的 `candidateReady` 只筛 `status='pending'` 且依赖全为 `completed` 的任务，两个 failed 任务不会重试，4 个 pending 任务全部被阻塞，16 秒即原样返回“等待上游任务完成”。
- **影响**：在禁止人工 redo 的零介入评测里，一次瞬时任务超时（6.2/6.3）就会把整场评测永久卡死在 3/8，且会话没有自动恢复选项；本轮因此无法进入 Accept 与全栈验证。
- **建议**：区分“契约/实现级失败”与“运行期瞬时失败（超时、无输出、进程崩溃）”，在显式 `继续执行`/execute 时允许按策略自动重试瞬时 failed 任务（保留原 worktree 做增量续跑）；或提供自动一次重试并在 UI/事件里说明；同时修复“继续执行对 failed 依赖无任何作用”的期望落差。

### 6.5 [P1] 观测性与评测取证缺口

- 生产 `next start` 下 `server.out.log` 仅 116 字节（只有启动横幅），`server.err.log` 只有 2 条，执行期 `console.info/warn` 未落盘，无法从服务日志核对依赖块预算、架构落盘等行为，只能靠 DB/SSE/文件反推。
- `AgentProcessEvent` 写满 500 条后丢弃最旧事件（`[event-log] 过程事件触顶(500)`），`a438e55b` 的全部过程事件与 `4f938ffb` 的前段事件已丢失，只能靠 3.8MB 原始 SSE 日志还原，事后根因分析成本高。
- 建议：评测/调试场景开放文件日志与可配置事件上限；至少记录每任务“最后 chunk 时间 + 阶段”；将任务级 token/耗时遥测补齐（属 TODO 中未完成的运行层项）。

### 6.6 未触发机制与遗留 P0 项（如实记录）

- 本轮未取得真实触发证据的 Phase 2.10 P0 机制：负向 `plan-satisfiability` 拦截/repair、`architecture.md`（失败）、依赖块 12k 骨架预算、增量纠偏、同因两连击止损、Gate 2 上限、soft schema 避免伪失败、`allowedScopes` 内额外文件放行、`explicit-intent` 覆盖 LLM 误路由、2B 定向回退。
- 尚未实现的 P0 项不变：规格小节需求自动派生（本轮 17 条 requirements 仍是架构师自写、自证覆盖）、结构化结果独立通道、完整路由确定化、模型/预算/遥测/不可变 Run-Attempt 层。

## 7. 客观边界与下一步

- **样本与公平性**：A 组为 12-24 的历史结果（未重跑），B 组为本次单样本；模型阵容与参数对齐，但两次运行的模型输出具有随机性，结论应视为“B 组在 Phase 2.10 后首次真实复验被运行期超时阻断”，而不是对 P0 机制有效性的全面否定或全面肯定。
- **能说的**：计划可满足性修复真实消除了上一轮最典型的“`pytest exit=5` 契约不可满足 → 4 次全量重写”路径（本轮前 3 个任务均 1 次启动 Proof PASS，计划一次编译通过）。
- **不能说的**：不能宣称“Phase 2.10 P0 已达标/可零人工干预完成全栈项目/启动次数目标已达成”；本轮未到 `done`，未写回，未跑起应用，2B 未触发，`architecture.md` 未落盘。
- **建议下一步（按顺序）**：
  1. 修 §6.1 的 `architectureMd` 兜底丢失；修 §6.2 空转/静默看门狗与瞬时失败恢复；补 §6.3 任务级预算/超时预警与粒度硬限制；补 §6.5 日志/事件观测。
  2. 设计并实测 §6.4 的瞬时失败自动重试/续跑（且不削弱 Proof 与审计）。
  3. 以同一份 `EVAL_SPEC.md`、同一模型阵容重跑 B 组（必要时先扩到 `AGENTHUB_ACP_IDLE_TIMEOUT_MS=600000`、任务超时 2400000ms 并提前记录为配置变量，而不是评测中途调整）。
  4. 继续完成剩余 P0（规格小节派生需求、结构化结果通道、路由确定化、预算/运行层），再设计自然触发 2B 的场景。

## 8. 证据文件

- [`final-state-summary.json`](final-state-summary.json) — 会话/任务/契约/Proof/时间线/机制检查/零污染与未执行项汇总（含 4 条 decisionTrace）
- [`proof-and-verification.md`](proof-and-verification.md) — 3 份 Proof 核验、失败/未派发任务、零污染与 Accept/冒烟未执行说明
- [`agents-config.json`](agents-config.json) — 实际生效的角色配置（无密钥）
- [`decision-trace.json`](decision-trace.json) — 4 次路由决策的 LLM 提议 / 纠正 / 实际转移
- [`failure-stats-b.txt`](failure-stats-b.txt)、[`failure-stats-a-1224.txt`](failure-stats-a-1224.txt) — 新库与 12-24 库的 `failure_stats.py` 输出
- [`proofs/`](proofs/) — 3 份原始 `proof.json`；[`contracts/`](contracts/) — 8 份原始 `TaskContract`
- 原始大日志（未入库，位于 `D:\agenthub-eval-phone-pick-20261225\`）：`logs\turn1-sse.log`、`turn1b-confirm-sse.log`、`turn2-exec-sse.log`（2.88MB）、`turn3-resume-sse.log`、`live-probe.log`、`server.out.log`、`server.err.log`、`agents-config.json`；`workspaces\` 含任务 worktree（`4f938ffb` 部分实现、`.verify-tmp` 被隔离的 10 张截图）与 `meta.json`
- 对照报告：[`2026-12-24 双平台预跑`](../2026-12-24-two-platform-prerun/README.md)、[`2026-12-25 任务失败根因调研`](../2026-12-25-why-tasks-fail-root-cause/README.md)
