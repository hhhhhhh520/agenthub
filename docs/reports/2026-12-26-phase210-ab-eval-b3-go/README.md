# Phase 2.10 P0 B3 正式复验（B3-Go 轮，OpenCode Go 阵容）真实端到端实测报告（2026-12-26）

> **一句话诚实总评：在 A 方案（OpenCode 角色改用同系列 `opencode-go/deepseek-v4.1-flash`，Spark 不变）下，B3 以 0 人工修补、1 次允许的「继续执行」走通 `phase=done`（10/10 任务 completed、10/10 Proof PASS、0 纠偏/0 失败），9/9 有文件任务按拓扑 Accept 写回成功；独立 `pytest -q` 320 passed、`npm test` 120 passed、`npm run build` 成功，真实 uvicorn 18000 + 静态代理 15173 的 API/SSE 冒烟全部通过。但 Playwright/无头 Edge 的 UI 冒烟发现生成应用存在真实前端缺陷：多选对比托盘 `.compare-tray` 缺少基态 `transform: translateX(-50%)`，动画结束后托盘右移半宽，桌面 1440px 下「开始对比」按钮完全在视口外（真实点击失败），移动端托盘右溢 179px；另有 `/favicon.ico` 404 一条控制台错误。因此 B3 的 AgentHub 机制终验（done/Accept/独立测试/API）通过，但 UI 全栈冒烟未全绿，仍不宣称“零人工介入全自动交付复杂项目”。**

- 评测代码基线：`feature/acp-agent-transport @ 2c85563`（代码基线 `c5303cf`；`2c85563` 仅文档同步；`.next` 为 `c5303cf` 后构建产物）
- 独立沙盘：`D:\agenthub-eval-phone-pick-20261226-b3-go\`（独立 `agenthub.db` / `project\` / `workspaces\` / `logs\` / `scripts\`；未触碰主库 `dev.db` 与任何历史沙盘）
- 会话：`7428993e-0ecf-4d37-a387-c1c77a4b7535`（`permissionMode=auto`；成员：产品经理、架构师、前端工程师、后端工程师、测试工程师；计划编号 `plan-4c67e8cbd2e8ab01`）
- 规格：`project\EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51dc248ed93639c9fba2664d5ae44ad00bb21760a2427def4c29e58c35a`，与源规格一致）
- 模型阵容（相对 A/B1/B2 的唯一变化）：Orchestrator / 产品经理 / 前端工程师 / 后端工程师 → `opencode` + `opencode-go/deepseek-v4.1-flash`（评测前探针 `opencode run` 4s 返回 OK）；架构师 / 测试工程师 / UI 设计师 → `claude-code` + 本地 Spark `spark2_5` @ `http://127.0.0.1:8012`（`POST /v1/messages` 200）；Codex 仍因额度耗尽跳过
- 对照：A 组 [2026-12-24 双平台预跑](../2026-12-24-two-platform-prerun/README.md)、[B1](../2026-12-25-phase210-ab-eval/README.md)、[B2](../2026-12-25-phase210-ab-eval-b2/README.md)、[B3 首次尝试（免费额度外部阻断）](../2026-12-25-phase210-ab-eval-b3/README.md)

## 1. 硬指标对比（A vs B1 vs B2 vs B3 免费阻断尝试 vs B3-Go）

| 指标 | A（12-24 @ `8d5873a`） | B1（12-25 @ `e2f25af`） | B2（12-26 @ `5bbc272`） | B3 首次（12-26 @ `c5303cf`，外部阻断） | B3-Go（12-26 @ `2c85563`/`c5303cf`） |
|---|---|---|---|---|---|
| 到达 `phase=done` | 是（1 次人工补声明） | 否 | 否 | 否（免费额度耗尽） | **是（0 人工修补；1 次允许的「继续执行」）** |
| 人工介入次数 | 1 | 0 | 0 | 0（外部阻断） | **0** |
| 「继续执行」口令次数 | — | 0 | 1 | 0（探针确认继续无意义） | **1**（Turn2 50 分钟 deadline 到期时 verify 未跑；resume 后 5.9 分钟收尾） |
| 任务数（代码/契约 + verify） | 5（4 + 1） | 9（8 + 1） | 11（10 + 1） | 12（11 + 1） | **10（9 + 1）** |
| 任务最终分布 | 5 completed | 3 / 2 failed / 4 pending | 7 / 2 failed / 2 pending | 0 / 1 failed（外部额度）/ 11 pending | **10 completed / 0 failed / 0 pending** |
| 启动次数合计 / 平均 | 11 / 2.2 | 5 / 0.56 | 11 / 1.0 | 1 / 0.08 | **10 / 1.0（每任务恰好 1 次）** |
| Proof 通过 / 失败 | 5 / 5 失败 | 3 PASS / 0 失败 | 7 PASS / 2 失败（非代码） | 0 / 0 | **10 PASS / 0 失败**（9 changed + 1 verify `no_change`；schema ok/skipped；audit 全 pass） |
| 非代码原因 Proof 失败占比 | 5/5 = 100% | — | 2/2 = 100% | — | **0/0** |
| schema 伪失败数 | 1 | 0 | 0 | 0 | **0**（9/9 契约 `schemaMode=soft`） |
| 计划首次编译通过 | — | 一次通过 | 一次通过 | 否：首次 plan JSON 非法 → 修复 1/2 通过 | **一次通过**（0 repair、0 `PLAN_INVALID`） |
| `architecture.md` 落盘 | 无（未落盘机制） | 0 字节（解析丢失） | 14,126 字节 / 9,852 字符 | 51,096 字节（含首次非法 plan JSON 围栏） | **20,931 字节 / 14,178 字符（文件 14,179 含换行）/ 308 行 / 24 标题；不含 plan JSON 键** |
| 嵌套 `node_modules` 跨依赖复用 | 无（未实现） | 未验证 | ✅ 生效（`ad3e8014` 安装，下游复制） | 未触达 | **✅ 旁证生效**（仅 `33bba021` 有 `npm install`，下游 4 个前端任务无安装输出但测试/构建通过） |
| OpenCode 宿主规则/MCP 隔离 | 未实现 | ❌ 宿主 `AGENTS.md` 泄漏 | ✅ 0 违规 | ✅ 0 违规（未进入编码） | **✅ 0 违规**（browse/exa/msedge/headless/CDP 命中 0；无真实 dev server 启动） |
| 纠偏 / 瞬时续跑 / 2B 自然触发 | 5 清空重置 / 0 / 0 | 0 / 0 / 0 | 2 增量 + 1 回退（2B 由 `NODE_ENV` 诱发） | 0 / 0 / 0 | **0 / 0 / 0（均未触发）** |
| 总墙钟耗时 | 148.9 分钟 | 60.5 分钟停止 | 92.78 分钟 | 17.41 分钟阻断 | **70.44 分钟**（规划 5.30 + Turn2 51.85 + 等待 7.08 + resume 5.93） |
| Accept 写回 | 未记录 | 未执行 | 未执行 | 未执行 | **✅ 9/9 有文件任务 200 OK（拓扑序），0 冲突** |
| 独立测试/构建 | 未记录 | 未执行 | 未执行 | 未执行 | **✅ pytest 320 passed；vitest 120 passed（9 files）；`npm run build` 成功** |
| API/SSE 真实服务冒烟 | 未记录 | 未执行 | 未执行 | 未执行 | **✅ health/phones/compare/chat SSE（4 场景 + 会话续接）全通过** |
| Playwright/Edge UI 冒烟 | 未记录 | 未执行 | 未执行 | 未执行 | **❌ 未全绿**：首屏/流式卡片/澄清/CompareView/窄屏无横向溢出通过；**多选托盘定位缺陷**（桌面「开始对比」按钮在视口外）+ favicon 404 |

## 2. 时间线（UTC，2026-12-26）

| 时间 | 事件 |
|---|---|
| 07:12:53.488 | Turn1 POST（`请阅读项目目录中的 EVAL_SPEC.md…先给出架构方案和任务计划等待我确认`）→ 07:13:20.802 流结束（27s）→ `alignment / pm_confirm`（产品经理 1 次 read） |
| 07:13:26.478 | 「确认需求，请由架构师拆解架构方案与可执行任务计划」→ 07:18:11.298 流结束（285s） |
| 07:13:26 → 07:18:11 | 架构师（Spark）一次编译通过（0 repair、0 `PLAN_INVALID`）：**10 任务（9 代码/契约 + `verify-aeed418b-…`）**、**9 份契约**全部 `schemaMode=soft`；`architecture.md` 落盘 14,178 字符 / 20,931 字节（`server.out.log`：`(14178 chars)`） |
| 07:18:28.581 | Turn2 POST「确认执行」；07:18:43.960 决策 `execute`（LLM 直接提议，`corrections=[]`）→ `phase=execution` |
| 07:18:44 → 07:29:39 | 批次 1：`0bfe4c43`（契约 + 后端数据层）1 次启动 Proof PASS（10 deliverables，`pytest -q tests/test_data_layer.py` exit 0） |
| 07:29:40 → 07:50:25 / 07:50:31 | 批次 2：`2a8e1990`（规则引擎）∥ `33bba021`（前端脚手架 + 类型 + SSE/HTTP 客户端）均 1 次启动 Proof PASS |
| 07:28:37 | 评测侧 Turn2 SSE 客户端进程提前退出（约 POST 后 10 分钟，沙盘脚本 `send.js` 被回收；**AgentHub 服务与 SessionRunner 正常**，之后事件由 `/events?live=1` 探针捕获 16,207 条去重事件） |
| 07:50:44 → 07:58:52 / 07:58:58 / 07:59:02 | 批次 3：`2d905a74`（chat SSE + LLM 兜底 + 装配）∥ `e8fcba94`（聊天流式 UI）∥ `d2f835aa`（手机卡片 + 多选托盘 + 对比视图 + 状态组件）均 1 次启动 Proof PASS |
| 07:59:10 → 08:03:53 / 08:04:04 | 批次 4：`deae3620`（查询与对比 REST API）∥ `de64f889`（App 集成 + 响应式布局 + 集成测试）均 1 次启动 Proof PASS |
| 08:04:12 → 08:10:19 | 批次 5：`2e0b72a7`（端到端验收测试 + README）1 次启动 Proof PASS（`pytest -q`、`npm test`、`npm run build` 全 exit 0）。此时已越过 50 分钟 deadline（07:18:43.960 + 50m = **08:08:43**），主循环在下一轮 ready 检查前按设计发「执行阶段超时，部分任务未完成」并结束 Turn2；`verify-a` 仍 `pending`（9 completed / 1 pending） |
| 08:17:23.985 | 第 1 次（也是唯一 1 次）允许的「继续执行」POST（纯口令，无提示）；08:17:42.185 决策 `execute` |
| 08:17:57 → 08:23:19 | `verify-aeed418b-7e9e-4b77-858d-ade924089bde`（测试工程师 Spark）启动并完成：Proof PASS（`no_change`，`VERIFY_RESULT: PASS`）；10/10 completed → **08:23:19.612 `phase=done`**，08:23:19.617 流结束（356s） |
| 08:23:58 → 08:24:0x | 零污染检查（`project\` 仅 `EVAL_SPEC.md`）→ 按拓扑 POST Accept 9 个有文件任务，全部 200 OK、`recoveryPending=false`；`verify-a`（review=not_applicable、0 文件）跳过 |
| 08:25 → 08:40 | 写回后的 `project\` 独立验证：`pytest -q` 320 passed → `npm install` 185 packages → `npm test` 120 passed → `npm run build` 成功 → 启动 uvicorn 18000 + 静态/代理 15173 → API/SSE 冒烟通过 → Playwright/Edge UI 冒烟暴露 `CompareTray` 定位缺陷与 favicon 404 |

- 规划阶段（Turn1 + 确认 + 架构师）= 5.30 分钟；Turn2 = 51.85 分钟（51 分 51 秒，超过 50 分钟 deadline 仅因最后批次在 deadline 后完成）；等待 7.08 分钟；resume = 5.93 分钟；总墙钟 **70.44 分钟**（07:12:53.488 → 08:23:19.617）。
- 决策链 5 条（[`decision-trace.json`](decision-trace.json)）：`align_confirm` → `align_decompose` → `execute`（Turn2）→ `execute`（继续执行）→ `done`（verify PASS 后），全部 `corrections=[]`。
- 全程 0 人工修补：未改 AgentHub 源码、未手改 DB/契约/`declaredFiles`/`correctionCount`、未调用 redo、未发送除「确认需求…」「确认执行」「继续执行」之外的任何消息。

## 3. 机制逐项实测

| # | 机制 | 结果 | 实测证据 |
|---|---|---|---|
| 1 | 计划可满足性 + 首次编译 | ✅ 生效 | 架构师一次编译通过 10 任务（9 契约 + verify），无 `PLAN_INVALID`/repair；9/9 契约 `schemaMode=soft`，含 `requirementIds`、`deliverables` 与验收命令（`pytest -q <files>`、`npm test -- <paths>`、`npm run build`）；任务图 2 条并行链（后端/前端）+ 集成 + 系统验证 |
| 2 | `architecture.md` 共享事实源 | ✅ 生效 | 落盘 14,178 字符 / 20,931 字节 / 308 行 / 24 标题；含技术栈、目录/模块边界、数据模型、REST/SSE 契约、规则引擎、前端状态、测试矩阵、任务拆解；**不含** `techStack`/`requirements`/`tasks` plan JSON 键；副本见 [`architecture.md`](architecture.md) |
| 3 | OpenCode 宿主规则/MCP 隔离 | ✅ 生效 | `workspaces/.opencode-isolated-config/opencode` 生成；全部捕获事件（去重 27,018 条）中 `browse` 0、`exa` 0、`msedge/Edge.exe` 0、`headless/无头` 0、`CDP/DevTools` 0；`mcp__`/`playwright`/`screenshot` 各 1 次均为 thinking 文本提及，无对应 `tool_use`；实际工具仅 `read/write/edit/shell/glob/grep/agenthub list_files/read_artifact/Terminal/Read File/Edit`；无真实 dev server 启动输出 |
| 4 | 嵌套 `node_modules` 跨依赖复用 | ✅ 旁证生效 | 仅前端脚手架任务 `33bba021` 执行 `npm install`（`added 185 packages`）；下游前端任务 `e8fcba94`、`d2f835aa`、`de64f889`、`2e0b72a7` 无任何 `added N packages`/`npm install` 输出，却全部通过 `npm test` / `npm run build`；`vitest not recognized` 0 次 |
| 5 | Proof of Done / 软 schema / 审计 | ✅ 生效 | 10 份 `proof.json` 全 `ok=true`、`audit=pass`、`blockedReasons=[]`；9 个代码任务 `diffState=changed`、`schema=ok`，命令退出码全 0；`verify-a` `diffState=no_change`、`schema=skipped`。0 次 Proof 失败、0 schema 伪失败 |
| 6 | 单提交不变量 + 拓扑 Accept | ✅ 生效 | 9 个有文件任务按依赖拓扑顺序 Accept 全部 200 OK、`recoveryPending=false`、`operation=null`；`acceptedOrder` 9 项；`acceptedSha=6251a5f269b2121d0f70d1c57c8c4a7170c503bf`；`taskBaseShas={}`、`activeBatch=null`；写回后 `project\` 根目录出现 `app/docs/frontend/tests/README.md/pytest.ini/requirements.txt`（见 [`accept.log`](accept.log)） |
| 7 | 增量纠偏 / 同因止损 / 瞬时续跑 / `taskBaseShas` / 2B | — 未触达 | 本轮 0 失败、0 纠偏、0 超时续跑、0 2B 触发，因此这些路径仅有既有单测/ B2 证据，本轮无新增真实样本；`taskBaseShas` 完成前后均为 `{}`（未产生失败任务） |
| 8 | 50 分钟 deadline + 允许的「继续执行」 | ✅ 符合协议 | Turn2 在批次 5 完成后（08:10:19 > deadline 08:08:43）按设计停止，`verify-a` pending；1 次纯口令「继续执行」后 verify 完成并进入 `done`（未超过 2 次上限） |
| 9 | OpenCode Go 模型阵容（A 方案） | ✅ 可用 | `opencode-go/deepseek-v4.1-flash` 承担 Orchestrator/PM/FE/BE 全部 7 次 OpenCode 会话（编排 4 次决策 + PM 1 次 + 5 个编码任务），未出现额度/限流错误；全程 0 次免费模型额度错误 |

## 4. Accept、独立验证与全栈冒烟

### 4.1 零污染检查（Accept 前 ✅）
- `project\` 仅 `EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51d…c35a`），无任何业务文件写入。
- **Accept**：9 次 POST `/api/sessions/<sid>/tasks/<taskId>/accept`（`{}`）全部 `200 {"ok":true,"recoveryPending":false}`；`verify-a` 无文件跳过；`phase` 保持 `done`。详见 [`accept.log`](accept.log)、[`final-state-summary.json`](final-state-summary.json)。

### 4.2 写回后的独立测试与构建（全部在 `project\` 上执行）
| 步骤 | 结果 | 证据 |
|---|---|---|
| 后端 `python -m pytest -q`（cwd=`project\`） | ✅ `exit 0`，**320 passed in 2.69s** | [`verify-pytest.txt`](verify-pytest.txt) |
| 前端 `npm install --registry=https://registry.npmmirror.com`（cwd=`project\frontend`） | ✅ `exit 0`，added 185 packages in 10s | [`verify-npm-install.txt`](verify-npm-install.txt) |
| 前端 `npm test` | ✅ `exit 0`，**Test Files 9 passed (9) / Tests 120 passed (120)** | [`verify-npm-test.txt`](verify-npm-test.txt) |
| 前端 `npm run build`（`tsc --noEmit && vite build`） | ✅ `exit 0`，49 modules，`dist/assets/index-*.js 166.19 kB (gzip 54.15 kB)` | [`verify-npm-build.txt`](verify-npm-build.txt) |

### 4.3 真实服务 API/SSE 冒烟（✅ 全通过）
- 服务：`uvicorn app.main:app --host 127.0.0.1 --port 18000`（`PHONEPICK_DB_PATH` 指向沙盘日志目录，不污染 `project\`）+ `scripts/smoke-proxy.js` 在 `127.0.0.1:15173` 提供 `frontend/dist` 静态文件并流式反代 `/api` → 18000。全部请求经 **15173 代理**发起。
- 结果（详见 [`smoke-api-summary.json`](smoke-api-summary.json)）：
  - `GET /api/health` → 200 `{"status":"ok","phone_count":24,"llm_enabled":false}`（未配置 LLM Key，无 503）。
  - `GET /api/phones` → 200 `total=24`；`budget=3000&scenario=拍照` → 11 款全部 ≤3000。`budget=3000&brand=小米&scenario=拍照` → 0 款（种子数据中小米品牌机型为 3699/4299，红米为独立品牌 999–3499；品牌为硬过滤，行为一致）。
  - `POST /api/compare`（2 个真实 id）→ 200，`rows=8`（价格/芯片/安兔兔跑分/影像评分/电池容量/充电功率/屏幕尺寸/重量），`differences=7`；不存在 id → **404** `{"detail":"未找到手机: nope-1, nope-2"}`。
  - `POST /api/chat` SSE（`content-type: text/event-stream`，全部 HTTP 200，无 503）：
    - 「预算 3000，喜欢拍照和续航，推荐 3 款」→ 事件 `session,intent,phones,content×17,done`；3 款 `[2499, 1999, 2199]` 全部 ≤3000，含推荐理由；
    - 「只考虑小米或红米，预算 2500」→ 3 款品牌仅 `红米`（2499/1999/1499），无其他品牌；
    - 「预算 1000，想要旗舰影像」→ `question` 事件（`reason=no_match`，含“预算提高到 3499 元 / 取消旗舰要求 / 随便看看热门机型”建议）+ 规则 `content` + `done`；
    - 「推荐手机」→ 返回 3 款默认推荐（价格 4699/4499/4299，无约束时正常推荐）；
    - 「对比 vivo X200 Pro mini 和 荣耀 Magic 7」→ `session,intent,compare,content×19,done`（`compare` 事件含 8 行表）；
    - 会话续接：携带上次 `session_id` 再发「预算 2500」→ `session` 事件 `created=false`，会话复用正常。

### 4.4 Playwright / 无头 Edge UI 冒烟（❌ 未全绿——发现真实前端缺陷）
脚本：`scripts/ui-smoke-extended.js`（Playwright + Edge headless，桌面 1440×900 与窄屏 390×844）；结果 [`smoke-ui-extended-summary.json`](smoke-ui-extended-summary.json) 与 [`screenshots/`](screenshots/)。

| 检查项 | 结果 | 实测数据 |
|---|---|---|
| 首屏加载（标题/空状态/4 个示例按钮） | ✅ | `PhonePick 手机选购助手`，`empty-state` 1 个，示例按钮 4 个；桌面 `scrollWidth=1440=innerWidth` |
| 发消息 → 流式回答 → 3 张手机卡片（名称/价格/4 条理由/勾选按钮） | ✅ | 红米 K80 ¥2499、红米 Turbo 4 ¥1999、iQOO Z9 Turbo+ ¥2199，各 4 条推荐理由；见 [`screenshots/ui-desktop-02-recommend.png`](screenshots/ui-desktop-02-recommend.png) |
| 无匹配澄清（「预算 1000，想要旗舰影像」） | ✅ | 显示“没有找到完全符合条件的手机…”+ 3 个可点击放宽建议 |
| 多选 2 款后点击「开始对比」（桌面真实点击） | ❌ **失败** | 托盘 `.compare-tray` 动画结束后 `transform:none`，`left:50%`（720px）+ 宽 920 → 托盘横跨 **x=720..1640**（1440 视口右溢 200px）；「开始对比」按钮 **x=1513..1621**（完全在视口外），Playwright 3.5s 点击超时。截图 [`screenshots/ui-desktop-03-tray.png`](screenshots/ui-desktop-03-tray.png) |
| CompareView 模态本身（8 行对比表/最优高亮/关闭） | ✅（诊断路径） | 用 `element.click()` 程序化触发后，模态在视口内（x=246..1194），`rows=8`，行标签=价格/芯片/安兔兔跑分/影像评分/电池容量/充电功率/屏幕尺寸/重量，无报错；见 [`screenshots/ui-desktop-05-compare-programmatic.png`](screenshots/ui-desktop-05-compare-programmatic.png) |
| 窄屏 390×844 聊天/卡片 | ✅ | 3 张卡片各宽 366px，页面 `scrollWidth=390=innerWidth`，无横向溢出 |
| 窄屏多选托盘 | ❌ **缺陷** | 托盘 **x=195..569**（右溢 179px），按钮 x=280..554；Playwright 点在可见左半部可触发（真实点击成功并打开 8 行对比表），但布局仍半截出屏；见 [`screenshots/ui-mobile-03-tray.png`](screenshots/ui-mobile-03-tray.png) |
| 控制台 0 Error / 页面异常 0 | ❌ / ✅ | `pageErrors=0`；`consoleErrors=1`：`Failed to load resource: 404 http://127.0.0.1:15173/favicon.ico`（应用未提供 favicon） |

## 5. 剩余问题与根因（按优先级）

### 5.1 [P1·生成应用缺陷，非 AgentHub 运行时] `CompareTray` 横向定位丢失导致「开始对比」不可点
- **现象**：桌面 1440 视口下多选 2 款后托盘从屏幕正中开始向右伸出屏外，「开始对比」按钮完全不可见/不可点；移动端托盘右溢 179px。CompareView 模态与 API/聊天对比功能本身正常。
- **根因**：`project/frontend/src/components/CompareTray.css` 基规则 `.compare-tray` 只有 `left: 50%`，没有常驻 `transform: translateX(-50%)`；仅入场动画 `@keyframes compare-tray-in` 使用 `translate(-50%, …)`，0.22s 动画结束后 `transform` 回落到 `none`，元素左边缘停在视口中心。前端任务 `d2f835aa` 的思考中曾写出 `transform: translateX(-50%)` 的意图，但最终落盘 CSS 缺失该行。
- **为何评测链未拦住**：该任务的 Proof 验收命令是 `npm test -- src/components`（Vitest + jsdom，无布局/几何断言）与 `tsc/vite build`（不检查运行时位置）；`verify-a` 跑了全量 pytest/vitest/build 与真实 uvicorn API 探测，但没有真实浏览器布局断言；`App.test.tsx` 等单测只验证点击回调，jsdom 下任意位置都能触发。
- **处理**：按评测协议未手改生成应用、未追加人工反馈/redo；作为 B3 终验暴露的剩余问题记录。后续若要修复，可（a）在 AgentHub 后续轮次中以正常用户反馈要求修复并复验，或（b）把“前端视觉/布局由真实浏览器冒烟或 verify-* 验证”补进任务契约/验证流程（属于 Phase 2.10 之后的验证左移项）。

### 5.2 [P3·外观] 缺少 favicon
- 浏览器自动请求 `/favicon.ico` 得到 404，产生 1 条控制台 network error；`pageErrors=0`。不满足“控制台 0 Error”的严格口径。

### 5.3 [P2·验证盲区] 真实浏览器布局未纳入自动验收
- 本轮 10/10 Proof + verify-* 全绿、独立 320 pytest/120 vitest/build 全过，但一个真实浏览器下必然复现的定位缺陷未被任何环节捕获。建议后续将 UI 冒烟（Playwright/Edge 几何断言：关键按钮在视口内、`scrollWidth<=innerWidth`、控制台 0 业务错误）加入系统验证或可选的任务契约验收命令。

### 5.4 观察（非阻断）
- `verify-a` 报告 4 处非阻断文档口径差异：`docs/api-contract.md` 的 `phones.total`（契约写硬过滤后候选总数，实现发送 `len(phones)`，规则文案另用候选总数 11）、`GET /api/phones` 默认 limit（契约 10 / 实现 20）、budget 下界（契约 ≥0 / 实现 ≥1）、对比行 `label/unit` 与 `differences` 文案（契约版与任务 2 早期描述不同）。各层自洽、验收命令与真实服务均通过。
- 评测环境观察：Turn2 的 `send.js` SSE 客户端进程在 POST 后约 10 分钟被回收（07:28:37），导致 Turn2 原始 SSE 日志只保留前 2,050 条事件；**AgentHub 服务未中断**，SessionRunner 继续完成全部批次，07:29–08:09 的持久化过程事件由 `/events?live=1` 探针捕获（去重 16,207 条）；Turn2 总线帧（task_status/text/error/done）不落 `AgentProcessEvent`，故 Turn2 截止行为由任务 trace 时间（末批 08:10:19 > deadline 08:08:43）与 resume 后状态交叉确认。下轮评测脚本应把 SSE 客户端作为前台长任务运行以免丢失同轮原始流。
- 未触达机制：常规 Proof 失败后的增量纠偏、同因两连击止损、瞬时超时增量续跑/`taskBaseShas` 持久化、ACP 空闲重试、2A 契约违规、业务型 2B 上游回退（本轮 0 触发；B2 的 2B 触发为 `NODE_ENV` 环境诱发，业务字段漂移型 2B 仍需独立场景实证）。

## 6. 结论与下一步

1. **B3 机制终验结论**：在 A 方案模型阵容下，`c5303cf` 的 Phase 2.10 机制链在真实项目中走通：零人工修补 → `phase=done`（1 次允许的「继续执行」用于 deadline 后的 verify 收尾）→ 10/10 Proof PASS → 9/9 拓扑 Accept → 独立 pytest/vitest/build 全过 → 真实 uvicorn+代理 API/SSE 冒烟通过。**这是首个到达 `done` + Accept + 独立测试 + API 冒烟全通过的 B3 实证。**
2. **不宣称的部分**：UI 冒烟未全绿（CompareTray 定位缺陷使桌面多选对比不可用；favicon 404），且仍有 1 次「继续执行」介入；不宣称“零人工介入自主完成大型复杂项目”，不宣称“三家工具限制完全等价”；Codex 仍因额度耗尽未参与（三模型正式验收待恢复后补）。
3. **下一步建议**：
   - 先决定是否要在 AgentHub 里通过**新的正常交互轮次**（用户把 UI 缺陷反馈给该会话）验证“反馈 → 修复 → 复验 UI 冒烟”闭环，或把浏览器布局检查纳入 verify-* 验证左移；
   - 继续剩余 Phase 2.10 P0 项：规格小节需求派生、结构化结果独立通道、完整路由确定化、模型/预算/运行层；
   - 设计独立的**业务型 2B** 场景（上游 API/SSE 字段漂移 → 下游 `blocked_reason`/`blocked_targets` → 定向回退上游修复并验证），不以本轮未触发为由宣称 2B 已复验。

## 7. 证据文件

- [`final-state-summary.json`](final-state-summary.json) — 环境/模型/时间线/任务聚合/机制逐项/验收/UI 缺陷/残留问题（结构化）
- [`proof-and-verification.md`](proof-and-verification.md) — 10 任务表、10 份 Proof 命令、Accept 记录、独立测试、API/SSE 与 UI 冒烟明细
- [`failure-stats-b3-go.txt`](failure-stats-b3-go.txt) — `failure_stats.py` UTF-8 输出（2558 字节）
- [`decision-trace.json`](decision-trace.json) — 5 条路由决策
- [`agents-config.json`](agents-config.json) — 生效角色配置（OpenCode Go 阵容）
- [`accept.log`](accept.log) — 9 次 Accept 请求与响应、meta 变化
- [`verify-pytest.txt`](verify-pytest.txt) / [`verify-npm-install.txt`](verify-npm-install.txt) / [`verify-npm-test.txt`](verify-npm-test.txt) / [`verify-npm-build.txt`](verify-npm-build.txt) — 独立测试/构建原始输出
- [`smoke-api-summary.json`](smoke-api-summary.json) — API/SSE 冒烟结果
- [`smoke-ui-extended-summary.json`](smoke-ui-extended-summary.json) — Playwright/Edge UI 冒烟结果
- [`screenshots/`](screenshots/) — 桌面推荐、桌面托盘缺陷、桌面 CompareView（程序化触发）、移动端托盘缺陷 4 张截图
- [`architecture.md`](architecture.md) — 共享架构事实源副本（14,178 字符 / 20,931 字节）
- [`contracts/`](contracts/) — 9 份 TaskContract；[`proofs/`](proofs/) — 10 份 `proof.json`
- 原始大日志（未入库，位于 `D:\agenthub-eval-phone-pick-20261226-b3-go\logs\`）：`turn1-sse.log`、`turn1b-confirm-sse.log`（682KB）、`turn2-exec-sse.log`（333KB 部分）、`turn3-resume1-sse.log`（731KB）、`live-probe.log`（1MB+ 多次探针累积）、`server.out.log`、`server.err.log`、`analysis-b3go.txt`、`smoke-uvicorn.*.log`；`workspaces\` 与 `agenthub.db` 保留在独立沙盘
- 对照报告：[`A 组 2026-12-24`](../2026-12-24-two-platform-prerun/README.md)、[`B1`](../2026-12-25-phase210-ab-eval/README.md)、[`B2`](../2026-12-25-phase210-ab-eval-b2/README.md)、[`B3 首次尝试（外部额度阻断）`](../2026-12-25-phase210-ab-eval-b3/README.md)
