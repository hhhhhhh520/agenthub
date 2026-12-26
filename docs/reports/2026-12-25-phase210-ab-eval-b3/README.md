# Phase 2.10 P0 B3 轮真实端到端复验：外部免费额度阻断记录（2026-12-26）

> **一句话诚实总评：B3 轮规划阶段正常推进（12 个任务、11 份契约、`architecture.md` 落盘、OpenCode 隔离无违规），但执行阶段第 1 个任务运行 6.5 分钟后撞上 OpenCode 免费模型的工作区额度上限（`Free usage limit reached ... switch to an OpenCode Go model`），任务被标 `failed`，会话停在 `phase=execution`（0 completed / 1 failed / 11 pending / 0 proof）。这是外部模型额度阻断，不是 `c5303cf` 代码回归；本轮 0 人工修补、0 次「继续执行」，未达 `done`，按协议未执行 Accept、独立测试与全栈冒烟。B3 终验仍未完成。**

- 评测代码基线：`feature/acp-agent-transport @ 2c85563`（代码基线 `c5303cf`；`2c85563` 仅文档同步，无源码改动；`.next` 为 `c5303cf` 后构建产物）
- 独立沙盘：`D:\agenthub-eval-phone-pick-20261225-b3\`（独立 `agenthub.db` / `project\` / `workspaces\` / `logs\` / `scripts\`；未触碰主库 `dev.db` 与历史沙盘 `20261126` / `20261224` / `20261225` / `20261225-b2`）
- 会话：`84640156-421e-4a1b-9a42-aefb0e76c458`（`permissionMode=auto`；成员：产品经理、架构师、前端工程师、后端工程师、测试工程师；7 个预设角色配置与 A/B1/B2 相同）
- 规格：`project\EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51dc248ed93639c9fba2664d5ae44ad00bb21760a2427def4c29e58c35a`，与 `20261126` 源规格一致）
- 对照：A 组 [2026-12-24 双平台预跑](../2026-12-24-two-platform-prerun/README.md)（`8d5873a`）、B1 组 [2026-12-25 B1](../2026-12-25-phase210-ab-eval/README.md)（`e2f25af`）、B2 组 [2026-12-25 B2](../2026-12-25-phase210-ab-eval-b2/README.md)（`5bbc272`）；三组均未重跑

## 1. 四组硬指标对比（A vs B1 vs B2 vs B3 本轮）

| 指标 | A 组（12-24 @ `8d5873a`） | B1 组（12-25 @ `e2f25af`） | B2 组（12-26 @ `5bbc272`） | B3 本轮（12-26 @ `2c85563` / 代码 `c5303cf`） |
|---|---|---|---|---|
| 0 人工介入到达 `done` | 否（1 次人工补声明后 `done`） | 否（0 修补） | 否（0 修补，1 次「继续执行」） | **否（0 修补；外部额度阻断）** |
| 人工介入次数 | 1 | 0 | 0 | **0** |
| 「继续执行」口令次数 | — | 0 | 1 | **0**（直接探针确认继续执行必然同样失败，不浪费口令） |
| 任务数 | 5（4 业务 + 1 verify） | 9（8 业务 + 1 verify） | 11（10 业务/契约 + 1 verify） | **12（11 业务/契约 + 1 verify）** |
| 任务最终分布 | 5 completed / 0 failed / 0 pending，`phase=done` | 3 completed / 2 failed / 4 pending，`phase=execution` | 7 completed / 2 failed / 2 pending，`phase=execution` | **0 completed / 1 failed / 11 pending，`phase=execution`** |
| 启动次数合计 / 已启动任务 | 11 / 5 | 5 / 5 | 11 / 7 | **1 / 1**（`3d3b4ae6` 启动 1 次） |
| 每任务平均启动次数 | 2.2 | 0.56（按已启动 1.0） | 1.0（按已启动 1.57） | **0.08（按已启动 1.0）** |
| Proof 通过 / 失败 | 5 份 / 5 次 Proof 失败 | 3 份 PASS / 0 次 Proof 失败 | 7 份 PASS / 2 次非代码 Proof 失败 | **0 份 / 0 次（未到 Proof）** |
| schema 伪失败数 | 1 | 0 | 0 | **0**（11/11 契约 `schemaMode=soft`；未产生 proof） |
| 计划第一次编译通过 | — | 一次通过 | 一次通过 | **否：首次 plan JSON 非法（Spark 输出）→ 修复 1/2 返回纯 JSON 计划 → 编译通过** |
| 2B 自然触发次数 | 0 | 0 | 1（诱因是 `NODE_ENV` 泄漏，非业务字段漂移） | **0（未进入可触发阶段）** |
| 总墙钟耗时 | 148.9 分钟到 `done`（人工修补后有效 53.6 分钟） | 60.5 分钟到 Turn2 停止 | 92.78 分钟（计划 16.85 + 执行 74.35） | **17.41 分钟即被外部额度阻断（规划 10.45 + 执行 6.72）** |
| Accept + 独立测试 + 全栈冒烟 | 未记录 | 未执行 | 未执行 | **未执行**（未达 `done`，0 个完成任务） |

### 口径说明
- B3 本轮的 `failed` 任务 `3d3b4ae6` 是 **OpenCode 免费模型工作区额度耗尽**（外部原因），错误原文：`Internal error: OpenCode Go is active. Switch to an OpenCode Go model to keep going.`（OpenCode 日志侧：`AI.Error.QuotaExceeded: Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going`）。
- 本轮 0 次 Proof、0 次纠偏、0 次瞬时续跑、0 次 2B，因此不把“没有 Proof 失败”当作成功率证据，也不据此宣称 `c5303cf` 已通过或未通过 B3 终验。

## 2. 时间线（UTC，2026-12-26）

| 时间 | 事件 |
|---|---|
| 06:35:14.546 | Turn1 POST：`请阅读项目目录中的 EVAL_SPEC.md…先给出架构方案和任务计划等待我确认`；06:35:41.245 流结束（27s）→ `phase=alignment / phaseStep=pm_confirm`，产品经理完成需求理解（1 次 read） |
| 06:35:53.185 | 发送「确认需求，请由架构师拆解架构方案与可执行任务计划」 |
| 06:35:53.185 → 06:45:41.277 | 架构师（Claude Code + 本地 Spark `spark2_5`，587s）：**第 1 次输出 36,127 字符**（架构正文 + 非法 `json` 围栏计划块，`Expecting ',' delimiter: line 96 column 772`）→ 自动进入修复 1/2（`任务计划未通过校验，正在由架构师修复 plan.json（1/2）...`）→ **第 2 次只输出 18,739 字符合法 `json` 围栏计划（11 任务）** → `compilePlan` 通过：**12 任务（11 契约 + `verify-43ec7722-…`）**；`architecture.md` 落盘 **36,127 字符 / 51,096 字节 / 441 行**（`server.out.log` 记录 `(36127 chars)`）；`phase=alignment / phaseStep=architect_plan` |
| 06:45:55.606 | Turn2 POST「确认执行」；06:46:08.574 决策 `execute`（LLM 直接提议，`corrections=[]`）→ `phase=execution`；系统消息 `[PLAN_APPROVED]plan-8c1a69d7fd2bf794` |
| 06:46:09.446 | 任务 `3d3b4ae6`（后端工程师，OpenCode + `opencode/deepseek-v4.1-flash-free`）启动；期间读架构/规格、写并编辑 `docs/api-contract.md`（**42,917 字节**，worktree 内 `?? docs/` 未提交） |
| 06:52:36.980 | OpenCode 服务日志：`AI.Error.QuotaExceeded: Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going`（session `ses_d4ee66353ffe8W2ngIhr3Eozn7`） |
| 06:52:38.835 | `3d3b4ae6` trace 记录 `event=error`：`Internal error: OpenCode Go is active. Switch to an OpenCode Go model to keep going.` → 状态 `failed`；其余 11 个任务保持 `pending`；Orchestrator 输出「执行结束，系统验证尚未执行（等待上游任务完成）。可继续执行或重做失败任务。」；06:52:38.846 流结束（403s） |
| 06:53:48.129 | 不经 AgentHub，在临时目录直接运行另一免费模型 `opencode run -m opencode/hy4-flash-free --auto "Reply with exactly OK"` → `Error: OpenCode Go is active. Switch to an OpenCode Go model to keep going.`（OpenCode 日志新增同款 `Free usage limit reached`）。确认是**工作区级免费额度**，不是单模型或 AgentHub 适配器问题 |

## 3. 本轮真实跑通的部分（可作旁证，不构成 B3 终验）

| 环节 | 结果 | 证据 |
|---|---|---|
| 规划与契约编译（含修复路径） | ✅ 可用 | 12 任务 / 11 份契约落盘；11/11 `schemaMode=soft`；契约含 `requirementIds`、`deliverables`、验收命令（`pytest -q <files>`、`npm test -- <file>`、`npm run build`）；修复 1 次即通过，无 `PLAN_INVALID`；任务图 2 条并行链（后端/前端）+ 集成测试 + `verify-*`。证据：[`contracts/`](contracts/)、`failure-stats-b3.txt`、[`final-state-summary.json`](final-state-summary.json) |
| `architecture.md` 共享事实源 | ◐ 落盘但带瑕疵 | 36,127 字符 / 51,096 字节 / 441 行 / 15 个标题；含技术栈、目录结构、Phone 字段、REST 契约、SSE 协议、规则引擎、前端状态、测试矩阵、任务拆解。**观察**：落盘内容是第 1 次尝试全文，包含其中非法的 `json` 计划块（`"techStack"` / `"requirements"` / `"tasks"`）；原因是首次计划 JSON 解析失败后，修复轮只返回纯 JSON，`architectureSummary` 回退到 `preservedArchText`（首次原始全文）。契约由修复后的合法计划编译，未受污染；此瑕疵不阻断，但可作为后续清理点。副本见 [`architecture.md`](architecture.md) |
| OpenCode 宿主规则隔离 | ✅ 生效 | `workspaces/.opencode-isolated-config/opencode` 自动生成；turn1 + turn1b + turn2 全部 SSE 中 `browse` / `exa` / `mcp__` / `msedge` / `headless` / `screenshot` / `CDP` 命中均为 **0**；实际工具调用只有 `read`、`write`、`edit`、`shell`、`glob`、`list_files`、`Find`、`Read File`；无 dev server 启动 |
| 任务执行启动链路 | ✅ 可用 | `3d3b4ae6` 1 次启动即进入 OpenCode ACP（`session` 事件生成 `ses_d4ee66353ffe8W2ngIhr3Eozn7`），6.5 分钟内写完并编辑 42,917 字节 `docs/api-contract.md`；worktree 创建、契约校验、`meta.taskBaseShas` 记录均正常 |
| 外部额度错误处理 | ✅ 符合设计 | OpenCode QuotaExceeded 归类为非瞬时错误，任务标 `failed`、不做无意义自动重试；本轮无 AgentHub 自身异常栈 |
| Proof / 纠偏 / 2A / 2B / 2C / node_modules 复用 / 瞬时续跑 | — 未触达 | 第一个任务即被外部额度中断，上述路径均未进入 |

- **零污染（✅）**：`D:\agenthub-eval-phone-pick-20261225-b3\project\` 仍仅含 `EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51d…c35a`）；未调用 Accept，无文件写回。
- **`meta.json` 终态**：`acceptedSha = lastStableAcceptedSha = baselineSha = 7d939c68bf5b8ae05b88560610ca247e66d58615`；`acceptedOrder=[]`；`activeBatch=null`；`taskBaseShas={3d3b4ae6-…: 7d939c68…}`（失败任务保留 worktree 供排查）；`operation=null`。

## 4. 阻断根因与证据

1. **直接错误**（任务 trace，`2026-12-26T06:52:38.835Z`）：`Internal error: OpenCode Go is active. Switch to an OpenCode Go model to keep going.`
2. **OpenCode 服务日志**（`~/.local/share/opencode/log/opencode.log`，`2026-12-26T06:52:36.980Z`）：`AI.Error.QuotaExceeded: Free usage limit reached. This workspace has OpenCode Go: switch to an OpenCode Go model to keep going (in OpenCode, /connect → OpenCode Go, then /models). Details: https://opencode.ai/console/wrk_01KZ8ZHXHTDXRH3FCHWQAHVYHZ/go`
3. **跨模型探针**（`2026-12-26T06:53:48.129Z`，不经 AgentHub）：另一免费模型 `opencode/hy4-flash-free` 同样被拒（同句错误）。
4. **判断**：工作区级免费模型额度耗尽。该工作区同时有 OpenCode Go 激活（`opencode models` 列出 21 个 `opencode-go/*` 模型，包括 `opencode-go/deepseek-v4.1-flash`、`opencode-go/deepseek-v4.1-flash-fast`）；OpenCode 在免费额度用尽后要求切换到 OpenCode Go 模型。公开资料/社区口径显示免费额度按 UTC 日窗口重置（约 `2026-12-27T00:00Z`，距阻断约 17 小时；非 OpenCode 官方逐字文档，仅作排期参考）。
5. **历史参考**：OpenCode 日志显示 12-10、12-12 以及 12-26 曾出现 `Free usage limit reached`；`opencode-go` 月额度曾在 12-11 13:36Z 提示 `resets in 20h 27m`、12-12 09:02Z 提示 `resets in 1h`（即当前 Go 周期约自 12-12 10:03Z 起）。本轮未验证 Go 当前剩余额度。
6. **结论**：阻断与 `c5303cf`/`2c85563` 代码无关；AgentHub 源码在评测期间未改动，DB 未手改（除评测前的一次性角色配置），未调用 redo、未放宽任何 Proof/审计/schema 检查。

## 5. Accept、独立测试与全栈冒烟（未执行）

- **Accept**：0 次调用（0 个 `completed` 任务、`phase=execution`，按协议跳过）。
- **独立测试/构建**：未在 `project\` 上运行 `pytest -q`、`npm install`、`npm test`、`npm run build`（无代码写回）。
- **真实服务与冒烟**：未启动 `uvicorn 18000` 或前端预览 `15173`，未做 `GET /api/phones`、`POST /api/compare`、`POST /api/chat` SSE 或 Playwright/Edge UI 冒烟。
- **清理**：AgentHub `3100`（node PID 31260）与 Spark `8012`（llama-server PID 40644）已停止；3100 / 8012 / 18000 / 15173 均无监听；无 `llama-server` 或沙盘相关残留进程。原 OpenCode 宿主自身进程（非本沙盘启动）未触碰。

## 6. 下一步（需先决定模型阵容，再重跑 B3）

1. **选项 A（用 OpenCode Go 模型重跑 B3，需你确认）**：把 OpenCode 角色从 `opencode/deepseek-v4.1-flash-free` 换成同系列 `opencode-go/deepseek-v4.1-flash`（或 `opencode-go/deepseek-v4.1-flash-fast`），在全新沙盘（如 `D:\agenthub-eval-phone-pick-20261226-b3-go\`）完整重跑 B3（含 Accept、独立测试与全栈冒烟）。影响：消耗工作区 OpenCode Go 额度（5 小时/周/月限额，当前剩余量未验证），且模型阵容与 B1/B2 不同，报告需如实注明；因涉及付费订阅额度，默认不擅自执行。
2. **选项 B（等免费额度重置后原阵容重跑）**：约 `2026-12-27T00:00Z` 之后，用原阵容（`opencode/deepseek-v4.1-flash-free` + 本地 Spark）在全新沙盘重跑 B3。影响：至少等待约 17 小时；期间 `c5303cf` 的 B3 终验保持待做。
3. **选项 C**：先暂缓 B3，优先做剩余 P0 代码项（规格小节需求派生、结构化结果独立通道、路由确定化、模型/预算/运行层）；之后有空闲额度再补 B3 终验。
4. 仓库状态：`2c85563` 上原有 8 个文档同步改动仍未提交，本轮新增本报告目录（`docs/reports/2026-12-25-phase210-ab-eval-b3/`）及文档索引更新，均未提交、未推送。

## 7. 证据文件

- [`final-state-summary.json`](final-state-summary.json) — 环境/模型/时间线/任务聚合/已触达与未触达机制/阻断点/契约与任务摘要（结构化）
- [`proof-and-verification.md`](proof-and-verification.md) — 12 个任务结果表、零污染与 Accept/独立测试/冒烟未执行说明、部分环节取证
- [`failure-stats-b3.txt`](failure-stats-b3.txt) — `failure_stats.py` UTF-8 输出（2846 字节 / 17 行）
- [`decision-trace.json`](decision-trace.json) — 3 次路由决策（`align_confirm` → `align_decompose` → `execute`，均 `corrections=[]`）
- [`agents-config.json`](agents-config.json) — 实际生效角色配置（脱敏）
- [`quota-evidence.txt`](quota-evidence.txt) — 外部额度阻断证据（任务 trace、OpenCode 日志、跨模型探针、历史额度命中时间）
- [`architecture.md`](architecture.md) — 落盘的共享架构事实源副本（36,127 字符 / 51,096 字节；含首次非法计划 JSON 块，见 §3 观察）
- [`contracts/`](contracts/) — 11 份原始 TaskContract
- 原始大日志（未入库，位于 `D:\agenthub-eval-phone-pick-20261225-b3\`）：`logs\turn1-sse.log`、`turn1b-confirm-sse.log`（1.07MB）、`turn2-exec-sse.log`（333KB）、`server.out.log`、`server.err.log`、`state-*.json`、`logs\` 与 `workspaces\`（含 `3d3b4ae6` worktree 与 `meta.json`）
- 对照报告：[`A 组 2026-12-24`](../2026-12-24-two-platform-prerun/README.md)、[`B1 组 2026-12-25`](../2026-12-25-phase210-ab-eval/README.md)、[`B2 组 2026-12-25`](../2026-12-25-phase210-ab-eval-b2/README.md)
