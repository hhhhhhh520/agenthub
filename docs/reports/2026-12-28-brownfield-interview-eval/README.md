# 存量老库硬改造压力评测报告（面试助手 · 跨层功能迭代，2026-12-28）

> **一句话诚实总评：这是 AgentHub 首次针对真实存量全栈项目（非全新空白仓库）开展的“压力摸底档”硬改造实测。在 `master @ 73df37c` 基线、全 OpenCode Go 单模型阵容（7 角色统一 `opencode-go/deepseek-v4.1-flash`）、0 人工代码修补、0 历史开发文档剧透的条件下，AgentHub 用时约 40 分钟（PM 确认 27s + 架构师冷读与一次编译 6.75m + 执行 32.68m）直达 `phase=done`：6/6 任务全部通过 Proof of Done 且 100% 走 MCP `submit_task_result` 通道（5/6 一次通过，Task 3 经 1 次增量自愈在 107s 内修复），一键拓扑 `Accept All` 零冲突合入 26 个文件，16 份原始测试文件 0 字节改动；独立验收 `pytest` 207 passed / 4 skipped（+39 新测）、前端 `npm test` 26/26（+15 新测）、`npm run build` ✓、手工构造无 `application_id` 列真实旧版 SQLite 自动无损迁移 + 活服务 E2E 14/14 全绿、Playwright 桌面 1440×900 与移动 390×844 真点击全绿。更重要的是，本轮成功暴露出 5 项存量仓库/交互真缺口，并已于 2026-12-28 全部完成代码根治、回归单测锁死与抽屉真浏览器复验。仍声明边界：本次为百文件级真实老库、单模型阵容，不据此宣称可零介入改造超大型多团队单体库。**

- **评测代码基线**：`master @ 73df37c`（23 项跨层接缝清零与 Windows 启动器实测之后）
- **独立沙盘**：`D:\agenthub-eval-brownfield-interview-20261228\`（独立 `eval.db`、`workspaces/`、`logs/` 与脱敏 `project/` 副本；未触碰原项目目录与主库 `dev.db`）
- **目标存量仓库**：真实全栈项目「面试助手」（FastAPI + SQLite + React/TypeScript/Vite），克隆自基线 commit `d13df65`（102 个受控文件）；评测前已彻底剥离所有历史文档/开发记录（`CLAUDE.md`、`PROGRESS.md`、`CONTINUE.md`、`PLAN.md`、`DEPLOYMENT.md`、`issues/`、`legacy/`、`docs/`）、个人 `cv_assistant.db` 与 `.env` 密钥；基线改动前已独立复核 100% 全绿（`pytest` 168 passed / 4 skipped，前端 `npm test` 11/11，`npm run build` ✓）
- **需求规格**：[`FEATURE_RFC.md`](FEATURE_RFC.md)（零剧透 6 小节跨层变更 RFC，SHA-256 `882149E6805F13EBCD138B395A6255CA7A4E6752E91F0A637E7F6BD0887EA42F`）
- **会话与阵容**：会话 `452c0d1b-328a-421f-8565-929a95f802a5`（`permissionMode=auto`，端口 `3108`）；全部 7 个预设角色统一 `platform=opencode`、`model=opencode-go/deepseek-v4.1-flash`
- **对照**：全新全栈绿地评测 [B4-Go（2026-12-26 @ `33881c3`）](../2026-12-26-phase210-ab-eval-b4-go/README.md)

---

## 1. 为什么选这题（与绿地评测的关键差异）

此前 B1–B4-Go 均为从零创建的全新全栈应用（绿地场景）。真实开发更常见也更容易翻车的是**存量老库硬改造（Brownfield）**：

1. **冷读既有架构与红线约束**：仓库已包含 102 个受控文件与 16 份既有测试（含 `port-consistency.test.mjs` 唯一 `API_BASE` 守卫与「降级/评分失败禁止假分」红线），改坏任何一条既有测试即判回归失败。
2. **跨 4 层同步改动**：需同时扩展 SQLite 旧表无损 `ALTER TABLE` 迁移、FastAPI 路由与服务状态机、投递与面试双向聚合、以及 React 跨标签联动与断点续面（含待答追问恢复）。
3. **U14 隔离与 Plan Compiler 的老库盲区**：老库中已有 `.env.example`、`frontend/package.json`、`frontend/index.html` 与既有测试套件，直接检验隔离复制与契约静态检查是否仅针对绿地项目假设编写。

---

## 2. 核心指标总览

| 指标 | 实测结果 |
|---|---|
| 到达 `phase=done` | **是**（0 人工代码修补，0 次「继续执行」） |
| 总墙钟耗时 | **约 40 分钟**（PM 确认 27s + 架构师冷读拆解 6.75m + 执行 32.68m） |
| 计划编译结果 | **一次通过**（0 replan / 0 `PLAN_INVALID`，拆出 5 个业务切片 + 1 个 `verify-*`） |
| 任务完成分布 | **6/6 completed**（5/6 一次启动 Proof PASS；Task 3 经 1 次增量纠偏 106.8s 自愈） |
| MCP `submit_task_result` 命中率 | **6/6（100%）**（全部任务通过独立结构化通道落盘 `.result.json`） |
| Accept 前工作区污染 | **0 污染**（`HEAD=d13df65`，`dirty=[]`） |
| 一键拓扑 `Accept All` | **5/5 业务任务 0 冲突合入**（18 个已有文件 `+1,963/-105` 行 + 8 个新增文件 = 26 文件） |
| 既有测试零篡改核查 | **16/16 原始测试文件 0 字节改动**（`LEGACY_TESTS_DIFF=[]`），0 无关文件改动 |
| 独立后端测试 `pytest` | **✅ 207 passed / 4 skipped**（原 168 全部保留 + 新增 39 条全绿） |
| 独立前端测试与构建 | **✅ `npm test` 26/26 passed**（原 11 + 新增 15），`npm run build` ✓（148ms） |
| 真实旧库迁移 + 活服务后端 E2E | **✅ 14/14 断言全 `true`**（手工构造缺 `application_id` 旧表 + 历史 `8.5` 分行无损迁移） |
| Playwright 桌面 & 移动真浏览器 E2E | **✅ `1440×900` 与 `390×844` 全绿**（跨标签联动、追问断点恢复、`null` 分「评分失败」、0 报错、0 溢出） |
| ACP 运行账本用量（7 attempts） | 非缓存输入 **541,111** / 输出 **123,791** / 缓存读取 **16,297,984** / 总计 **17,068,432** tokens |

---

## 3. 完整时间线与任务明细（UTC，2026-12-28）

| 时间 / 阶段 | 任务 / 事件 | 耗时 | 结果与观察 |
|---|---|---:|---|
| 14:10:33 → 14:11:00 | Turn 1（产品经理）冷读 `FEATURE_RFC.md` 确认需求边界 | 27s | `alignment / pm_confirm` |
| 14:11:00 → 14:17:45 | Turn 1b（架构师）通读存量仓库并输出架构说明与 `plan.json` | 405s | **0 replan 一次编译通过**（6 任务）→ `alignment / architect_plan` |
| 14:17:45 → 14:17:55 | Turn 2 发送 UI 按钮文案「批准并开始执行」 | 10s | **弹回 `architect_plan`**（暴露 Bug #3：`PLAN_APPROVAL_TEXTS` 漏收该短语） |
| 14:18 → 14:25 | Task 1 `21d6c149`（后端工程师）：历史列表、详情恢复、断点续面/放弃与旧库 `ALTER TABLE` 迁移 | 391.7s | 1 次启动 Proof PASS（MCP，5 文件，`pytest` 0） |
| 14:25 → 14:29 | Task 2 `8e4462c5`（后端工程师）：投递↔面试双向关联、`interview_summary` 与删投递降级 | 245.9s | 1 次启动 Proof PASS（MCP，6 文件，`pytest` 0） |
| 14:29 → 14:35 | Task 3 `90da871c`（前端工程师）Attempt #1：前端类型/API/流式接口与 `InterviewHistoryList` | 296.8s | **Proof FAIL**：`frontend/index.html` 未发生 diff（Bug #2）+ `npm test` 缺 `.env.example`（Bug #1） |
| 14:35 → 14:37 | Task 3 `90da871c` Attempt #2（保留 worktree 增量纠偏） | 106.8s | **Proof PASS**（MCP，7 文件，`npm test` + `npm run build` 均 0；为过 `mustChange` 给 `frontend/index.html` 末尾多加 1 空行） |
| 14:37 → 14:41 | Task 4 `2ce32c8a`（前端工程师）：`InterviewPage`/`InterviewPanel`/`InterviewReportView` 续面与无假分渲染 | 282.9s | 1 次启动 Proof PASS（MCP，8 文件，`npm test` + `build` 0） |
| 14:41 → 14:43 | Task 5 `e7b3838e`（前端工程师）：`TrackingPage` 跨标签联动与 `ApplicationInterviewSummary` | 100.0s | 1 次启动 Proof PASS（MCP，6 文件，`npm test` + `build` 0） |
| 14:43 → 14:51 | Task 6 `verify-9b2b9f1c`（测试工程师）：只读全栈系统验证 | 457.8s | 1 次启动 Proof PASS（MCP），输出 `VERIFY_RESULT: PASS` → **`phase=done`** |

---

## 4. 独立验证明细（不信任 Agent 自报）

Accept 写回后，全部验证均由独立脚本在沙盘外部环境执行：

1. **后端独立回归 + 新增测试**：`pytest -q`（重定向 `TEMP/TMP` 绕开宿主机 `AppData\Local\Temp\pytest-of-18387` 权限错误）→ **207 passed, 4 skipped**（原 168 passed 零删改，新增 `test_interview_history_resume.py`、`test_interview_migration.py`、`test_interview_tracking_link.py` 共 39 条全绿）。
2. **前端独立测试与生产构建**：`npm test` → **26/26 passed**（原 11 含 `port-consistency.test.mjs` 与降级守卫全部保留 + 新增 3 份共 15 条全绿）；`npm run build` → `tsc -b && vite build` 零错误通过（148ms）。
3. **真实旧版 SQLite 无损迁移 + 活服务 E2E（14/14 `true`）**：
   - 手工用原生 SQLite 构造不含 `application_id` 列的旧版 `interview_sessions` 与 `interview_answers` 表，插入 1 条历史已完成会话（`final_score = 8.5`）及回答；
   - 启动真实 `uvicorn`（端口 `18008`，注入离线哑 `DEEPSEEK_API_KEY` + 不可达 `DEEPSEEK_BASE_URL` 强制触发确定性降级路径），实测确认：
     - 服务自动 `ALTER TABLE` 补齐 `application_id` 列且零报错；
     - 历史列表与详情接口完整读出原历史会话（`application_id = null`、`final_score = 8.5`）；
     - 非法 `application_id` 开面返回 `404`；合法 `application_id` 开面自动绑定并沿用投递 `jd_text`；
     - 主问题作答 + 追问生成后重读详情准确返回 `pending_follow_up` 与 `next_question` 并支持续答；
     - 放弃会话（`in_progress -> abandoned`）及终态重复提交/放弃均返回 `4xx`；
     - 全部评分失败时投递 `interview_summary.latest_score === null` 且 `has_degraded_latest === true`；
     - 删除关联投递后历史面试列表与详情仍返回 `200`（`company`/`position` 降级为 `null`）。
4. **Playwright / Edge 双视口真浏览器 E2E**：
   - **桌面 `1440×900` & 移动 `390×844`**：投递页正确展示关联面试摘要与「评分失败」提示（无 `0` 或假分）；点击「开始针对性面试」自动切至面试模拟页并预填投递上下文；「进行中与历史面试」列表点击「继续面试」成功恢复待答追问面板；全程 **0 console error / 0 page error / 0 横向溢出**。

---

## 5. 暴露的 5 项存量仓库与交互缺陷（及修复追踪）

本次硬改造压测的核心价值在于暴露了绿地评测无法触发的 5 项真实缺口：

| # | 级别 | 位置与根因 | 影响 | 状态 |
|---|---|---|---|---|
| **1** | **P0** | `src/lib/u14/workspace.ts`（`writeGitExclude`）写入裸 `.env*` 未排除安全模板文件（`.git/info/exclude` 优先级高于仓库 `.gitignore`） | 既有 `frontend/.env.example` 未进入 `base`/`accepted` 提交，在任务与 `verify-*` worktree 中神秘消失，直接导致 `port-consistency.test.mjs` 失败 | **已根治**（拆出 `src/lib/u14/exclusions.ts`，补齐 `!.env.{example,sample,template}` 与 `!.env.*.{example,sample,template}` + 真实 git 回归测试） |
| **2** | **P0** | `src/lib/services/plan-compiler.ts` / `plan-satisfiability.ts` 仅查 `closureDeclaredFiles`，不感知存量仓库硬盘已有文件 | 迫使架构师把无需改动的既有 `frontend/index.html` 写入 `declared_files`，进而被 `task-proof.ts`（`mustChange: true`）判失败，逼迫工程师多加无意义空行 | **已根治**（`project-spec.ts` 新增 BFS `listExistingProjectFiles()` 传入 `compilePlan({ existingFiles })`，同步更新架构师提示与回归测试） |
| **3** | **P1** | `src/lib/services/alignment/plan-protocol.ts`（`PLAN_APPROVAL_TEXTS`）与 `src/lib/services/explicit-intent.ts` 均漏收 UI 按钮字面文案「批准并开始执行」（及「断点继续执行」） | 手工输入界面按钮上的精确文案会弹回 `architect_plan` 无法开跑 | **已根治**（对齐 `plan-protocol.ts` 与 `explicit-intent.ts`，导出按钮文案常量并加防漂移单测） |
| **4** | **P1** | `executeTaskBatch` 多依赖上下文配额截断在 `deps=5`（`verify-*`）时落为 `skeleton=0 chars, summary=0 chars`（2-dep 任务 `summary=0`） | 下游/验证任务被迫多花工具调用自行通读磁盘补上下文 | **已根治**（`agent-executor.ts` 为多依赖/`verify-*` 抬升 12k 上限与最低依赖保底；`dependency-budget.ts` 压缩超长 XML `name`、水桶公平分配并在骨架溢出时预留摘要保底 + 回归测试） |
| **5** | **P2** | 老库既有大文件防膨胀与账本缓存 token 展示：`backend/app/services/interview.py` 从 1,407 行增至 1,835 行；`runs.summary.totalTokens`（17.07M）将 `cachedReadTokens`（16.30M）与非缓存 token（0.66M）混显 | 超大老文件持续膨胀；用户易误读真实计费消耗 | **已根治**（`project-spec.ts` 新增 `detectLargeSourceFiles()` 自动向架构师提示 ≥600 行大文件并引导拆模块；`run-ledger.ts` 补齐 `totalCachedReadTokens`/`totalUncachedTokens` 聚合，`SessionRunsDrawer` 独立分显并通过真实账本无头 Edge 实点验收） |

---

## 6. 诚实边界声明

1. 本次为百文件级单仓库（102 受控文件）+ 单模型（`opencode-go/deepseek-v4.1-flash`）存量迭代实测，未覆盖多包 TS Monorepo（跨包编译与 `node_modules` 联动）或三平台混编。
2. `backend/app/services/interview.py` 在本次迭代中增长 428 行（1,407 → 1,835 行），说明面向已有超大单文件时，平台尚未强制约束架构师优先拆分独立子模块。
3. 评测沙盘产物保留在本地 `D:\agenthub-eval-brownfield-interview-20261228\`，本报告已剥离一切个人数据与密钥，仅归档脱敏需求规格 [`FEATURE_RFC.md`](FEATURE_RFC.md) 与核实指标。
