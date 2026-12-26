# Phase 2.10 + 交付质量三件套 + 运行时/个人体验升级（B4-Go，全 OpenCode Go 阵容）真实端到端实测报告（2026-12-26）

> **一句话诚实总评：在全 OpenCode Go 单一模型阵容（全部 7 角色含 Orchestrator 均配 `opencode-go/deepseek-v4.1-flash`，0 本地模型依赖）下，AgentHub `@ 33881c3` 在全新独立沙盘中以 0 人工修补、0 次「继续执行」、1 轮直冲到达 `phase=done`（总墙钟 73.8 分钟；规划 7.9 分钟 + 执行 65.9 分钟）；10/10 任务 1 次启动 Proof PASS（0 失败 / 0 纠偏），9/10 主动命中 MCP `submit_task_result` 权威通道，`spec-1..spec-6` 规格需求派生 6/6 全覆盖，`verify-*` 实跑 `scripts/browser-smoke.mjs`；随后通过新接口一键拓扑 `Accept All` 自动将 9 个有文件任务合入独立交付分支 `agenthub/b4-go-delivery`（53 文件单次干净提交，`master` 原封未动）；写回后的独立 `pytest` 480 passed、`vitest` 73 passed、`npm run build` 成功，真实 uvicorn 18000 + 代理 15173 的 API/SSE 冒烟及 Playwright 桌面 1440×900 & 移动 390×844 真点击 UI 冒烟（含悬浮托盘「开始对比」、8 行对比模态、无匹配放宽建议点击、0 控制台错误与 0 `/favicon.ico` 404）首次实现 100% 全绿。仍声明边界：本轮为单模型（OpenCode Go）同题实证，未涵盖 Codex/Claude 三平台混合、故障纠偏/2B 回退或跨仓库超大型工程。**

- 评测代码基线：`feature/acp-agent-transport @ 33881c3`（含全仓 30 项底盘审查清零 `76a38fe..b4d15e1`、交付质量三件套 `44326c4`、阶段 B 运行时账本/90m 上限/记忆 `49f3c0c`、UI 抽屉 `dce8149` 及一键拓扑 `Accept All` + 无锁 `Mid-flight Steer` `33881c3`）
- 独立沙盘：`D:\agenthub-eval-phone-pick-20261226-b4-go\`（独立 `agenthub.db`、干净 Git 基线 `project\`、独立 `workspaces\` / `logs\` / `screenshots\`；未触碰主库 `dev.db`）
- 会话：`d34daf07-0284-4340-914a-7c15930f4c85`（`permissionMode=auto`；成员：产品经理、架构师、前端工程师、后端工程师、测试工程师）
- 规格：[`EVAL_SPEC.md`](EVAL_SPEC.md)（PhonePick 手机选购助手同题全栈规格，含 6 个 `###` 功能小节，SHA-256 `841DB83645387F76CF54882D81273FC37707C5C043F088B735804E45BDB01F98`）
- 模型阵容：全部 7 角色（含 Orchestrator）统一 `platform=opencode`、`model=opencode-go/deepseek-v4.1-flash`（0 本地 Spark 依赖，不设 `AGENTHUB_DECISION_MODEL`）
- 对照：[A 组（12-24）](../2026-12-24-two-platform-prerun/README.md)、[B1](../2026-12-25-phase210-ab-eval/README.md)、[B2](../2026-12-25-phase210-ab-eval-b2/README.md)、[B3-Go（12-26 @ `c5303cf`）](../2026-12-26-phase210-ab-eval-b3-go/README.md)

## 1. 核心指标横向对比（A vs B2 vs B3-Go vs B4-Go）

| 指标 | A（12-24 @ `8d5873a`） | B2（12-26 @ `5bbc272`） | B3-Go（12-26 @ `c5303cf`） | **B4-Go（12-26 @ `33881c3`）** |
|---|---|---|---|---|
| 模型阵容 | OpenCode Free + Spark | OpenCode Free + Spark | OpenCode Go + Spark | **全 OpenCode Go（0 本地模型）** |
| 到达 `phase=done` | 是（1 次人工补声明） | 否（worktree/NODE_ENV 阻断） | 是（0 人工修补，1 次「继续执行」） | **是（0 人工修补，0 次「继续执行」）** |
| 人工介入 / 「继续执行」次数 | 1 / — | 0 / 1 | 0 / 1（50m deadline 截断） | **0 / 0（90m 默认上限一轮跑完）** |
| 计划首次编译通过 | — | 一次通过 | 一次通过 | **一次通过**（0 repair、0 `PLAN_INVALID`） |
| 规格 `###` 需求自动派生 | 无 | 无 | 无 | **✅ 6/6 全覆盖**（`spec-1..spec-6`） |
| 任务最终分布 | 5 completed | 7 / 2 failed / 2 pending | 10 completed / 0 failed | **10 completed / 0 failed / 0 pending** |
| 每任务平均启动次数 / 首次通过 | 2.2 / — | 1.0 / — | 1.0 / 10/10 | **1.0 / 10/10（0 纠偏 / 0 失败）** |
| MCP `submit_task_result` 通道 | 无 | 无 | 无 | **✅ 9/10 命中 MCP**（1/10 平滑回退 `text`） |
| `verify-*` 实跑 `browser-smoke.mjs` | 无 | 无 | 无 | **✅ 实跑静态 + 实服点击交互全绿** |
| 运行账本 & ACP 用量采集 | 无 | 无 | 无 | **✅ 10 attempts 全入账**（输入 1.11M / 输出 291K / 含缓存总计 29.82M） |
| Accept 交付方式 | 未记录 | 未执行 | 手工逐个 POST Accept 9 次 | **✅ 一键拓扑 `Accept All` 建分支 `agenthub/b4-go-delivery` 单次提交 53 文件（`master` 未动）** |
| 独立后端测试 `pytest` | 未记录 | 未执行 | 320 passed | **✅ 480 passed in 13.09s** |
| 独立前端测试 / 构建 | 未记录 | 未执行 | 120 passed / build ✓ | **✅ 73 passed（5 files）/ `tsc && vite build` 41 modules ✓** |
| 真实服务 API/SSE 冒烟 | 未记录 | 未执行 | 全通过（24 机型） | **✅ 全通过（36 机型、8 行对比、404、5 SSE 场景+续接）** |
| Playwright 桌面 + 移动 UI 冒烟 | 未记录 | 未执行 | ❌ 托盘右溢不可点 + favicon 404 | **✅ 双视口 100% 全绿（真点击对比托盘/模态/放宽建议，0 console/page/HTTP 错误，0 favicon 404）** |
| 总墙钟耗时 | 148.9 分钟 | 92.78 分钟 | 70.44 分钟 | **73.8 分钟**（规划 7.9 + 执行 65.9） |

## 2. 完整时间线（UTC，2026-12-26）

| 时间 | 事件 |
|---|---|
| 16:34:09 → 16:34:38 | Turn 1（产品经理，28.8s）读取 `EVAL_SPEC.md` 复述需求 → `alignment / pm_confirm` |
| 16:34:38 → 16:42:02 | Turn 1b（架构师，443.6s / 7.4m）一次编译通过 10 任务（9 份契约全 `schemaMode=soft`、强制覆盖 `spec-1..spec-6` + `verify-71c54485` 含 `browser-smoke.mjs` 指引）；`architecture.md` 落盘 25,937 字节 → `alignment / architect_plan` |
| 16:42:18 → 16:53:27 | Turn 2「确认执行」→ 批次 1：`c6673319`（Schema-First `docs/api-contract.md`）1 次启动 Proof PASS（MCP 通道） |
| 16:53:27 → 17:04:51 | 批次 2：`07ba4a88`（后端骨架/SQLite/36 款种子/health）∥ `295b8d8f`（前端脚手架/契约客户端）均 1 次启动 Proof PASS（MCP） |
| 17:04:51 → 17:15:57 | 批次 3：`e08c231f`（意图解析与推荐引擎）∥ `a7db7a0f`（流式聊天 UI/手机卡片/内联对比）均 1 次启动 Proof PASS（MCP） |
| 17:15:57 → 17:27:40 | 批次 4：`8b643faa`（8 维对比与 REST API）∥ `51b9b9a4`（底部悬浮对比托盘/CompareView/响应式）均 1 次启动 Proof PASS |
| 17:27:40 → 17:37:48 | 批次 5：`dfe65a79`（可选 LLM 兜底与 SSE 流式聊天/会话续接）1 次启动 Proof PASS（MCP） |
| 17:37:48 → 17:43:34 | 批次 6：`83afb347`（README 与全栈验收测试：`pytest` 480 passed、`npm test` 73 passed、`npm run build` ✓）1 次启动 Proof PASS（MCP） |
| 17:43:34 → 17:48:11 | 批次 7：`verify-71c54485`（系统验证：实跑 480 pytest + 73 vitest + build + `browser-smoke.mjs` 静态与实服点击交互全绿 + 契约/LLM 降级抽检）输出 `VERIFY_RESULT: PASS` → **`phase=done`**（总执行 3952.8s / 65.9m，21,931 条 SSE 事件 0 断连） |
| 17:48:45 → 17:49:19 | Accept 前零污染确认（仅 `EVAL_SPEC.md`）→ `POST /api/sessions/<id>/tasks/accept-all`（`branchMode: "new_branch"`）返回 200，按拓扑合入 9 个任务并自动提交独立分支 `agenthub/b4-go-delivery`（`9a7079b91b`，53 文件，`master` 停留在 `03eae9ef`） |
| 17:49:45 → 17:52:15 | 独立 `pytest` 480 passed → `npm install` 179 pkg → `npm test` 73 passed → `npm run build` ✓ → 实启 uvicorn 18000 + 代理 15173 完成全量 API/SSE 与桌面+移动端真浏览器冒烟全绿；所有服务与端口已清理 |

## 3. 新机制实证核销

| 机制（提交） | 本轮实证结果 | 证据 |
|---|---|---|
| 规格 `###` 需求自动派生（`44326c4`） | ✅ 自动提取 `spec-1..spec-6`，9 份契约强制覆盖 6/6，0 漏项 | 规划阶段契约检查与 [`architecture.md`](architecture.md) |
| MCP `submit_task_result` 独立通道（`44326c4`） | ✅ **9/10 任务走 MCP 通道**，1/10（`8b643faa`）平滑回退 `text` 通道并正常通过 | [`proofs/`](proofs/)（10 份 `proof.json` + 9 份 `.result.json`） |
| `scripts/browser-smoke.mjs` 布局验证左移（`44326c4`） | ✅ 自动注入 `verify-*`，验证阶段真实执行 `--dist` 与 `--url --click` 全流程均 `ok: true, findings: []` | [`smoke-ui-summary.json`](smoke-ui-summary.json) 与 `verify-*` 结论 |
| 不可变账本 + ACP 用量 + 90m 上限（`49f3c0c` + `33881c3`） | ✅ `runs-final.json` 完整记录 10 attempts、耗时、输入/输出/总 token；65.9m 一轮跑完，彻底告别 B3-Go 50m 截断 | [`runs-final.json`](runs-final.json) |
| 一键拓扑 `Accept All` + 独立 Git 分支（`33881c3`） | ✅ 单次 POST 按依赖拓扑合入 9 任务、自动建出 `agenthub/b4-go-delivery` 并提交 53 文件、`master` 零改动 | [`accept-all-result.json`](accept-all-result.json) |
| OpenCode 宿主规则/MCP 隔离（`a8b29c5`） | ✅ 全量 25,131 条 SSE 事件中 `browse`=0、`exa`=0、`mcp__`=0；仅用标准工具与 AgentHub 内置 MCP | [`tool-audit.json`](tool-audit.json) |
| 失败纠偏 / 同因止损 / 2B 上游回退 / 运行中 Steer | — 未触发（本轮 10/10 一次过，保持既有确定性集成测试覆盖） | `tests/structured-result-channel.test.ts`、`tests/mid-flight-steer.test.ts` |

## 4. 独立验证与真浏览器 UI 冒烟明细

- **后端独立测试**：`python -m pytest -q` → **480 passed in 13.09s**（[`verify-pytest.txt`](verify-pytest.txt)）。
- **前端独立测试与构建**：`npm test` → **5 files / 73 passed**（[`verify-npm-test.txt`](verify-npm-test.txt)）；`npm run build` → `tsc --noEmit && vite build` 41 modules，JS 162.49 kB（[`verify-npm-build.txt`](verify-npm-build.txt)）。
- **API / SSE 真实服务冒烟**（经 `127.0.0.1:15173` 反代至 `uvicorn 18000`，[`smoke-api-summary.json`](smoke-api-summary.json)）：
  - `GET /api/health` → `200 {"status":"ok","phone_count":36,"llm_enabled":false}`；
  - `GET /api/phones` → 36 款，`budget=3000&scenario=拍照` 返回 18 款；
  - `POST /api/compare` → 200 返回 8 维对比行；不存在 ID 返回 **404** `"未找到以下机型：nope-1、nope-2"`；
  - `POST /api/chat` SSE 全 5 场景 HTTP 200（推荐 3 款全 ≤3000；小米/红米限定 2500；预算 1000 旗舰影像返回 `question` + 3 条建议；对比两款机型返回 8 行对比；带 `session_id` 续接返回 `created: false`）。
- **Playwright / Edge 真点击 UI 冒烟**（[`smoke-ui-summary.json`](smoke-ui-summary.json)）：
  - **桌面 1440×900**：`scrollWidth=1440`、3 张手机卡片、勾选 2 款后 `.compare-tray` 居中（`x=340..1100, w=760`），「开始对比」按钮 `x=995..1085` 完整在视口内；**真实点击打开 8 数据行（含表头 9 行）对比模态**（绿底高亮最优项，见 [`ui-desktop-03-tray.png`](screenshots/ui-desktop-03-tray.png) 与 [`ui-desktop-04-compare-modal.png`](screenshots/ui-desktop-04-compare-modal.png)）；无匹配澄清展示 3 个放宽建议按钮且真实点击后成功触发新一轮卡片推荐；`consoleErrors=[]`、`pageErrors=[]`、`httpErrors=[]`、`hasFaviconLink=true`。
  - **移动 390×844**：`scrollWidth=390`、`.compare-tray` `x=12..378 (w=366)`，「开始对比」按钮 `x=95..365` 完整在视口内且真实点击弹出对比模态；`consoleErrors=[]`、`pageErrors=[]`、`httpErrors=[]`。
  - **独立复跑 `scripts/browser-smoke.mjs`**：`ok: true`, `findings: []`（双视口 0 越界、0 溢出、0 控制台/404 错误）。

## 5. 诚实边界声明

1. 本轮为 **全 OpenCode Go 单模型阵容** 同题验证，未覆盖 Codex / Claude Code 三平台混编（Codex 工具限制仍按方案 C 保持策略提示差异）。
2. 本轮 10/10 一次通过，未在真实 LLM 链路自然触发增量纠偏、同因止损、业务型 2B 上游回退或运行中 `Mid-flight Steer`（以上机制均有独立确定性集成测试锁死）。
3. 本评测项目为中等复杂度全栈应用（53 个文件、553 个自动化测试），仍不据此宣称可零人工介入一次性交付超大型存量代码库。

## 6. 归档证据

- [`EVAL_SPEC.md`](EVAL_SPEC.md) · [`architecture.md`](architecture.md) · [`agents-config.json`](agents-config.json) · [`decision-trace.json`](decision-trace.json)
- [`runs-final.json`](runs-final.json) · [`tool-audit.json`](tool-audit.json) · [`accept-all-result.json`](accept-all-result.json) · [`proofs/`](proofs/)
- [`verify-pytest.txt`](verify-pytest.txt) · [`verify-npm-test.txt`](verify-npm-test.txt) · [`verify-npm-build.txt`](verify-npm-build.txt)
- [`smoke-api-summary.json`](smoke-api-summary.json) · [`smoke-ui-summary.json`](smoke-ui-summary.json) · [`screenshots/`](screenshots/)
