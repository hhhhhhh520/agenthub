# Phase 2.10 P0 复验 B2 轮真实端到端实测报告（2026-12-26）

> **一句话诚实总评：B2 组没有到达 `done`，也没有完成全栈交付（0 人工修补、1 次允许的「继续执行」后停在 7 completed / 2 failed / 2 pending）；但 B2 的 4 项修复机制中有 3 项获得真实验证（`architecture.md` 落盘、OpenCode 宿主配置隔离、嵌套 `node_modules` 复用）＋瞬时超时增量续跑和 2B 定向回退均真实触发并恢复成功，最终阻断点从 B1 的「运行期超时/Failed 依赖死锁」前移到了新暴露的「多提交依赖分支 cherry-pick 冲突 + 批次连带失败」。**

- 评测代码基线：`feature/acp-agent-transport @ 5bbc272`（评测前已干净 `npm run build`；评测期间未改任何源码）
- 独立沙盘：`D:\agenthub-eval-phone-pick-20261225-b2\`（独立 DB / `project\` / `workspaces\` / `logs\` / `scripts\`；未触碰主库 `dev.db` 与历史沙盘 `20261126` / `20261224` / `20261225`）
- 会话：`ce8150bf-35a4-47fb-9a6c-28b09d62a14d`（`permissionMode=auto`，成员：产品经理、架构师、前端工程师、后端工程师、测试工程师）
- 规格：`project\EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51dc248ed93639c9fba2664d5ae44ad00bb21760a2427def4c29e58c35a`，与 `20261126` 源规格一致）
- 对照组：A 组数据来自 [`2026-12-24 双平台预跑`](../2026-12-24-two-platform-prerun/README.md)（`@ 8d5873a`），B1 组数据来自 [`2026-12-25 B1 评测`](../2026-12-25-phase210-ab-eval/README.md)（`@ e2f25af`）；两组均未重跑。

## 1. 三组硬指标对比（A 组 12-24 vs B1 组 12-25 vs B2 组 12-26）

| 指标 | A 组（12-24 @ `8d5873a`） | B1 组（12-25 @ `e2f25af`） | B2 组（12-26 @ `5bbc272`） | 根因报告目标 |
|---|---|---|---|---|
| 0 人工介入到达 `done` | 否（1 次人工补声明/契约后 `done`） | 否（0 修补，停在 `execution`） | **否**（0 修补，1 次允许的「继续执行」后停在 `execution`） | 是 |
| 人工介入次数 | 1（补声明、改契约、重算 hash、重启） | 0 | **0** | 0 |
| 任务数 | 5（4 业务 + 1 verify） | 9（8 业务 + 1 verify） | 11（10 业务/契约 + 1 verify） | — |
| 任务最终分布 | 5 completed / 0 failed / 0 pending，`phase=done` | 3 completed / 2 failed / 4 pending，`phase=execution` | **7 completed / 2 failed / 2 pending**，`phase=execution` | — |
| 启动次数合计 | 11 | 5 | **11**（完成率更高但同时有 4 个任务 2 次启动） | — |
| 每任务平均启动次数 | 2.2（11/5） | 0.56（5/9；按已启动任务 1.0） | **1.0（11/11）；按已启动 7 任务 1.57** | < 1.5 |
| Proof 通过 / 失败 | 5 份 proof / 5 次 Proof 失败 | 3 份 proof PASS / 0 次 Proof 失败 | **7 份 proof PASS / 2 次 Proof 失败**（`20b98253` npm exit=1；`06e79c8c` blocked_reason + npm exit=1） | — |
| 非代码原因 Proof 失败占比 | 5/5 = 100%（4 次 `pytest exit=5` 缺测试声明 + 1 次 schema hard 缺 JSON） | 无 Proof 失败（0/0）；另有 2 次非代码运行期失败（ACP 180s 无输出、1800s 超时），占已启动 40% | **2/2 = 100%**（均为平台 `NODE_ENV=production` 继承导致 React/RTL 失败）；另有 3 次非代码运行期失败（1 次 1800s 超时已增量恢复，2 次 worktree cherry-pick 冲突未解决） | < 20% |
| schema 伪失败数 | 1 | 0 | **0**（10/10 契约 `schemaMode=soft`；7/7 proof `schema=ok`） | 0 |
| 纠偏分布 | 5 次自动纠偏全为清空重置（另 1 次人工补丁后重做） | incremental 0 / reset 0 | **incremental 2**（`ab4d04bd` 瞬时超时、`20b98253` Proof 失败）+ **2B 上游定向回退 1**（`06e79c8c`→`ad3e8014`；correction trace 共 4，reset 0） | — |
| 同因止损命中 | 0（无该机制；任务 A 同因 exit=5 连续 4 次） | 0（未触发） | **0**（未触发） | — |
| 2B 自然触发次数 | 0 | 0 | **1**（`strategy=structured_targets`，根因 `ad3e8014`，级联 0，保留 1） | ≥ 1 |
| 依赖块截断日志 | 3 条 | 0（未触发） | **0**（未触发；server 日志无截断行） | — |
| 总墙钟耗时 | 148.9 分钟到 `done`（人工补丁后有效 53.6 分钟） | 60.5 分钟到 Turn2 停止（到 Turn3 结束 64.6 分钟） | **92.78 分钟**（计划 16.85 分钟 + 执行 74.35 分钟；Turn2 57.13 分钟 + 继续执行 17.22 分钟） | < 60 分钟且完成 |
| Accept + 独立测试 + 全栈冒烟 | 未记录 | 未执行 | **未执行**（未全部完成/未达 `done`；按 §4.5 跳过） | — |

### 口径说明
- B2 的 4 个 2 次启动任务分别是：`ad3e8014`（2B 上游修复重跑）、`ab4d04bd`（1800s 超时增量续跑）、`20b98253`（Proof 失败增量修复）、`06e79c8c`（2B 阻塞路由后重跑）；`486cac64`、`013fa1c4`、`4b21521f` 各 1 次启动；`21cc1197`、`dec561f4`、`6aa10e04`、`verify-*` 均 0 次启动。
- B2 的 2 次 Proof 失败均为**平台环境问题**（AgentHub 服务以 `NODE_ENV=production` 启动，OpenCode 子进程继承该环境；`npm install` 会漏装 devDependencies、`vitest` 在 React 生产构建下 `act()` 报错），不是业务代码 bug。`ad3e8014` 自己先以 `NODE_ENV=空 + npm install --include=dev` 修复，随后 `06e79c8c` 触发 2B 让上游在 `frontend/vite.config.ts` 写入 `test.env.NODE_ENV='test'` 修复；后续前端任务均通过。
- B1 的「非代码 Proof 失败 0/0」与 B2 的「2/2=100%」分母都是 Proof 失败次数；若按“所有任务失败中非业务代码占比”看，B2 全部 5 次失败（2 Proof + 1 超时已恢复 + 2 worktree 冲突）均为非业务代码原因（5/5），真实业务代码失败 0 次。

## 2. 时间线（UTC，2026-12-26）

| 时间 | 事件 |
|---|---|
| 03:12:55.860 | Turn1 POST：发送“请阅读 EVAL_SPEC.md…先给出架构方案和任务计划等待我确认”（流于 03:13:24 结束，28s） |
| 03:13:24 | 产品经理输出需求理解，停在 `alignment / pm_confirm` |
| 03:13:30.248 | 发送“确认需求，请由架构师拆解架构方案与可执行任务计划” |
| 03:29:46.702 | 架构师完成（976s = 16.27 分钟）：一次编译通过 **11 个任务（10 个带契约 + `verify-84558732-…`）**，10 份契约落盘，**`architecture.md` 落盘 14,126 字节 / 9,852 字符 / 133 行**；无 repair / `PLAN_INVALID` |
| 03:30:13.030 | Turn2 POST“确认执行”；03:30:23 决策 `execute`（LLM 直接提议，`corrections=[]`） |
| 03:30:24 → 03:33:00 | 批次 1：`486cac64` 契约文档 → Proof PASS（1 次启动，验收命令 exit 0） |
| 03:33:01 → 03:39:12 | 批次 2：`013fa1c4` 后端骨架 ∥ `ad3e8014` 前端骨架；均 Proof PASS（`pytest -q` 111 passed；`npm test`/`npm run build` exit 0） |
| 03:39:24 → 04:09:49 | 批次 3：`ab4d04bd` 规则引擎 ∥ `20b98253` 聊天 SSE ∥ `06e79c8c` 手机卡片/选择条 |
| 04:09:27.562 | `ab4d04bd` 触发 `[withTimeout] 超时 1800s` → 瞬时失败分类 `task_timeout` → **`mode=incremental` 保留 worktree 续跑**（04:10:03 第二次启动） |
| 04:09:38.716 | `20b98253` Proof FAIL：`npm test` exit=1（指纹 `cmd:npm:exit=1`，NODE_ENV=production 下 RTL `act()` 失败）→ **增量纠偏**（保留 worktree，04:29:00 第二次启动） |
| 04:09:49.738 | `06e79c8c` Proof FAIL：`blocked_reason` 非空（同一 NODE_ENV 根因）+ `blocked_targets` 指向 `ad3e8014` |
| 04:09:57.170 | **2B 首次自然触发**：`跨任务阻塞已路由至上游修复（strategy=structured_targets，根因=ad3e8014…，级联=无，保留=1）`；`ad3e8014` 被定向重置，04:10:03 第二次启动 |
| 04:27:11 / 04:27:21 | `ad3e8014` Proof PASS（补 `test.env.NODE_ENV='test'`）；`ab4d04bd` Proof PASS（增量续跑 17.2 分钟完成） |
| 04:27:21.042 | Turn2 结束：到达 50 分钟 deadline 检查（03:30:13 + 50m = 04:20:13，批次结束后才检查），输出 `执行阶段超时，部分任务未完成` + 等待验证提示；此时 4 completed / 4 pending（含已纠偏的 2 个、1 个新 ready、2 个未就绪） |
| 04:28:29.580 | 第 1 次允许的「继续执行」POST（纯口令）；04:28:48 决策 `execute`（`corrections=[]`） |
| 04:29:00 → 04:45:41 | 批次 4：`20b98253`、`06e79c8c`、`4b21521f` 并行；`4b21521f` 于 04:45:41 Proof PASS，`20b98253` 于 04:45:09 PASS，`06e79c8c` 于 04:45:23 PASS（均 2 次启动） |
| 04:45:42.609 / .611 | 批次 5：`21cc1197` 创建 worktree 时 `git cherry-pick d88e308…` 冲突（`20b98253` 的增量修复留下两个提交 `27c440a→d88e308`，下游只拿到最终 commit）；同一 `try/catch` 把 `dec561f4` 也标 `failed`（连带） |
| 04:45:42.619 | Turn3 结束：7 completed / 2 failed / 2 pending（`6aa10e04`、`verify-*`），`phase=execution`；无恢复路径，未再发第 2 次「继续执行」 |

- 计划阶段（Turn1 + 确认 + 架构师）16.85 分钟；执行阶段共 74.35 分钟；总墙钟 **92.78 分钟**（03:12:55→04:45:42）。
- 会话消息：4 条 user（Turn1、确认需求、确认执行、继续执行）+ PM/架构师/纠偏等，共 11 条；`decisionTrace` 4 条（见 [`decision-trace.json`](decision-trace.json)）；**全程 0 次人工改源码/DB/契约/`declaredFiles`/`correctionCount`，0 次 redo**。

## 3. B2 五项新机制逐项实测结果

| # | 机制 | 结果 | 实测证据 |
|---|---|---|---|
| 1 | `architecture.md` 共享事实源 | ✅ **真实生效** | `workspaces/contracts/<sid>/architecture.md` 存在：**14,126 字节 / 9,852 字符 / 133 行**；11 个章节标题（技术栈、目录与模块边界、数据模型、REST 契约、SSE 契约、规则引擎、前端架构、测试策略、任务拆分与依赖图等）；含 `docs/api-contract.md`、`POST /api/chat`、`SSE`、`CompareResponse`、`budget_max`、`camera_score`、`antutu_score`；**不含** plan JSON 键（`"techStack"`/`"requirements"`/`"tasks"`）；正文所有实质行在架构师原始 SSE text 中逐行可找到（0 缺失），4 个代码围栏完整；`server.out.log` 有落盘日志。副本见 [`architecture.md`](architecture.md) |
| 2 | OpenCode 宿主机规则隔离 | ✅ **真实生效** | `workspaces/.opencode-isolated-config/opencode` 自动生成；SSE 全量事件中 `browse`/`exa`/`mcp__` 工具调用 **0 次**，`msedge`/CDP/DevTools/screenshot/截图/headless 关键词 **0 次**，`npm run dev`/`vite --host` 实际启动证据 **0 次**（命中仅为读取 `EVAL_SPEC.md` 中的验收命令文本）；全部 `tool_use` 仅 `read/write/edit/shell/glob/grep`；`playwright` 仅在 `06e79c8c` 的 1 条 thinking 中作为 E2E 设想被提到，无执行；对比 B1 `4f938ffb` 自起无头 Edge/CDP 截 10 张图的行为已消失 |
| 3 | 嵌套 `node_modules` 跨依赖复用 | ✅ **真实生效** | 只有 `ad3e8014` 产生 `npm install` 输出（2 轮各 `added 5 packages`；且发现 `NODE_ENV=production` 会漏装 devDeps，清空后 `--include=dev` 重装）；`20b98253`、`06e79c8c` 均无 `npm install` 输出，其 `frontend/node_modules` 均 **132 项、含 `vitest`**：`20b98253` 的 `vitest/package.json` mtime `03:37:33Z` vs birth `03:39:18Z`（复制自 `ad3e8014` 首轮安装），`06e79c8c` 的 mtime `04:13:34Z` vs birth `04:28:58Z`（2B 回滚后重建 worktree 仍从 `ad3e8014` 二轮安装复制）；全 SSE 中 `'vitest' 不是内部或外部命令` / `vitest not recognized` **0 次** |
| 4 | ACP 断流/瞬时失败增量续跑 + `meta.taskBaseShas` 清理 | ◐ **部分验证** | ① **1800s 单任务超时 → 增量续跑成功**：`ab4d04bd` 04:09:27 触发 `[withTimeout] 超时 1800s`，trace 记录 `event=correction, mode=incremental, transientKind=task_timeout`，保留 worktree 与已有改动并注入“[增量修复]…只补完剩余项…不要推倒重写”，04:10:03 第二次启动（同 worktree/分支）→ 04:27:21 Proof PASS（9/9 交付物，`pytest -q` exit 0）；`maxCorrections` 上限未触及（该任务 correctionCount 1 < 3），同因止损 0 次。② **`taskBaseShas`**：Turn2 结束时 `meta.json` 中为 3 个未完成任务（`20b98253`、`06e79c8c`、`4b21521f`）持久化 40 位 `baseSha`；最终 `{}`（`20b98253`/`06e79c8c`/`4b21521f` 完成后已清空）。③ **ACP 空闲断流重试未触发**：`ACP 无输出超过` 0 次、`idle timeout before side effects` 0 次（本轮未出现 6 分钟无输出）；该子路径仅单测覆盖。④ 观察：最终 batch 异常后 `meta.activeBatch` 残留（见 §6） |
| 5 | Phase 2.10 原机制 / 6 项硬指标 | ◐ **部分验证** | 计划一次编译通过（10 契约 + 1 verify，无 repair、无 `PLAN_INVALID`）；10/10 契约 `schemaMode=soft`，7/7 proof `schema=ok`，schema 伪失败 0；7 份 proof 全部 `audit=pass`、`blockedReasons=[]`；**2B 自然触发 1 次并成功完成上游修复闭环**；增量纠偏 2 次 + 上游定向回退 1 次，未触及 `maxCorrections`，同因止损 0；`explicit-intent` 两次（确认执行/继续执行）LLM 均直接提议 `execute`（`corrections=[]`），覆盖表未触发；依赖块 12k 截断 0 次（未触发）；**人工介入 0，未达 `done`，未做 Accept/独立测试/全栈冒烟** |

## 4. Accept、写回、独立测试与全栈冒烟（按 §4.5 未执行）

- 未满足触发条件：10 个业务/契约任务中 7 个 completed、2 个 failed（`21cc1197`、`dec561f4`）、1 个 pending（`6aa10e04`）；`verify-84558732-…` 未运行；`phase=execution`。
- **零污染检查（✅）**：`D:\agenthub-eval-phone-pick-20261225-b2\project\` 仍仅含 `EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51d…c35a`，与源规格一致），无业务文件写入。
- **Accept**：0 次调用；`meta.json` 中 `acceptedOrder=[]`、`acceptedSha=baselineSha=1f4d27943824cd929a8372c28a99b94bb5c0542d`。
- **独立测试/构建**：未在 `project\` 上运行 `pytest -q`、`npm install`、`npm test`、`npm run build`（未 Accept，无代码写回）。
- **真实服务与冒烟**：未启动 `uvicorn 18000` 或前端预览 `15173`，未做 `GET /api/phones`、`POST /api/compare`、`POST /api/chat` SSE（预算 3000 推荐、`推荐手机` 澄清、`对比` 场景）或浏览器 UI 冒烟。
- **清理**：AgentHub `3100`（PID 11004）与 Spark `8012`（PID 22960）已停止；3100 / 8012 / 18000 / 15173 均无监听，无 `llama-server`、无评测目录残留进程。

## 5. 与 B1 相比的真实进步

1. **`architecture.md` 从缺失到真实落盘**：B1 为 0 字节（解析 fallback 丢失正文）；B2 落盘 14,126 字节、全部实质正文行与原始架构师回复一致、plan JSON 被干净切除。
2. **OpenCode 宿主配置隔离生效**：B1 前端任务读取宿主规则后自起无头 Edge/CDP 截图耗到 1800s；B2 全 SSE 无 browse/exa/MCP 调用、无 headless 截图、无 dev server 启动（仅 1 条 thinking 提到 Playwright 设想）。
3. **嵌套 `node_modules` 复用生效**：B1 下游前端任务需要各自安装依赖/无复用证据；B2 仅首任务 `npm install`，`20b98253` 与 `06e79c8c` 的 worktree `frontend/node_modules` 均从 `ad3e8014` 复制（mtime 保留 + birth 为复制时刻），且 0 次 `vitest not found`。
4. **瞬时超时不再直接毙掉任务**：B1 `4f938ffb` 1800s 超时后 `failed` 且工作区丢弃；B2 `ab4d04bd` 1800s 超时后保留 worktree 增量续跑并 Proof PASS。
5. **2B 首次自然触发并闭环**：`06e79c8c` 的 `blocked_reason + blocked_targets` 触发 `structured_targets` 定向回退上游 `ad3e8014`，上游修复 `vite.config.ts` 后先恢复，下游再重跑通过。

## 6. 新暴露的问题与根因（按优先级，不粉饰）

### 6.1 [P0·新阻断] 增量修复产生“多提交依赖分支”后，下游 worktree 只 cherry-pick 最终提交导致冲突

- **现象**：`21cc1197` 创建 worktree 时失败：`git cherry-pick d88e308… error: could not apply d88e308…`；残留状态显示 `frontend/src/chat/__tests__/ChatPanel.test.tsx`、`useChat.test.tsx` 为 `DU`（deleted by us），`harness.ts` 为 `A`。
- **根因链**：
  - `20b98253` 首次 attempt 的 Proof 失败前已经由 `commitTaskChanges` 提交了一次（`27c440a`，基于 `3f751fd`）；增量纠偏保留 worktree，第二 attempt 再提交 `d88e308`（`d88e308` 的父提交是 `27c440a`）；其 `review` 事件记录 `baseSha=3f751fd…`、`commitSha=d88e308…`。
  - `dependencyCommits()`（`src/lib/execution/u14/graph-helpers.ts`）只返回最终 `commitSha=d88e308`；`createTaskWorktree` 只对该单提交执行 `git cherry-pick`。新 worktree 的基线没有 `27c440a`，`d88e308` 的 diff 是在已存在的测试文件上做修改，于是出现 `DU` 冲突。
  - 同一批次 `for (const task of ready)` 放在一个 `try/catch` 中：`21cc1197` 抛错后，`dec561f4`（依赖 `4b21521f` 已完成，本可正常创建）被同一个错误一起标记 `failed`，且 `meta.activeBatch` 未清理、branch/worktree 残留冲突状态。
- **建议修复**：
  1. 下游依赖应携带任务分支的**提交范围**（`baseSha..commitSha`）并按序 cherry-pick（或在上游任务完成时 squash/固定为单个相对 `baseSha` 的提交；或改为从 `commitSha` 直接 merge/cherry-pick 上游分支链），不能只拿最终 `commitSha`。
  2. `createTaskWorktree` 的异常处理应按任务粒度隔离，避免连带把同批其他 ready 任务标 `failed`；失败后清理冲突 worktree 并清空 `activeBatch`（或记录可重试状态）。
  3. 对该类 worktree 创建冲突应有明确的非瞬时失败分类与人工可重试入口（不要归入瞬时自动续跑）。

### 6.2 [P0·新暴露环境缺陷] 服务端 `NODE_ENV=production` 泄漏到 OpenCode 子任务

- **现象**：`ad3e8014` 运行 `npm install` 时因 `NODE_ENV=production` 只安装 5 个包、漏装 devDependencies；`20b98253`/`06e79c8c` 执行契约验收命令 `npm test` 时 React 以生产构建加载，`@testing-library/react` 的 `act()` 直接抛错，导致 2 次 Proof 失败与 1 次 2B 回退（`ad3e8014` 补 `test.env.NODE_ENV='test'` 后恢复）。
- **根因**：AgentHub 用 `next start`（生产模式）运行时环境自带 `NODE_ENV=production`，`AcpAdapter` 以 `{...process.env, ...launch.env}` 启动 OpenCode/Claude ACP 子进程，该变量被继承进 agent shell，进而影响 `npm install` 与 `vitest`。
- **影响与评价**：本轮所有前端任务均因此付出额外纠偏/重跑成本；不过它也意外提供了 2B 自然触发的真实场景。即使没有该缺陷，后续业务代码/跨端缺陷仍可能触发 2B，但本轮 2B 证据的触发原因应如实记为平台环境问题。
- **建议修复**：启动 ACP 子进程前清理/重置 `NODE_ENV`（或在任务 prompt/验收命令环境里显式设置 `NODE_ENV=test` 用于 `npm test`、空值/`development` 用于 `npm install`）；不要依赖模型在任务内自行发现并绕过。

### 6.3 [P1] `meta.activeBatch` 残留与 `[acp] 设置模式 agenthub 失败` 观察

- 最终 `meta.json` 的 `activeBatch` 仍为 `{"acceptedSha":"1f4d2794…","taskIds":["21cc1197…","dec561f4…"]}`（`taskBaseShas` 已清空为 `{}`）；因 worktree 创建抛错提前 `break`，未走到批量清理逻辑。若后续重入，可能触发操作锁/恢复分支。
- `server.err.log` 出现 3 次 `[acp] 设置模式 agenthub 失败：Invalid params: mode not found: agenthub`（OpenCode 隔离配置下 `set_mode('agenthub')` 未找到模式）；本轮 7 个完成任务仍全部通过 Proof，但可能意味着部分 OpenCode 会话未真正切换到 `agenthub` primary agent，需在后续核验 `OPENCODE_CONFIG_CONTENT` 与隔离 `XDG_CONFIG_HOME` 的交互。
- `server.err.log` 另有既有的 `spark2_5 不在 claude-code 可用模型列表` 与 `[event-log] 过程事件触顶(500)`，不影响本轮执行。

### 6.4 [P1] 计划耗时与 50 分钟 deadline 行为

- 架构师阶段单轮耗时 **976s（16.27 分钟）**（B1 为 7.5 分钟），使计划总耗时 16.85 分钟；B2 总墙钟 92.78 分钟，未满足 <60 分钟目标。
- `50 分钟` deadline 只在批次开始前检查：Turn2 的批次 3 从 03:39:24 运行到 04:27:21（已超过 04:20:13 deadline），批次结束后才输出 `执行阶段超时` 并停止；这是重启「继续执行」的触发点，但也使单轮实际墙钟达 57.13 分钟。

### 6.5 未触发或未复验的机制

- ACP 空闲无输出重试（6 分钟阈值/只读工具重试）本轮未触发（无 `ACP 无输出超过`）；依赖块 12k 骨架优先预算未触发截断；同因止损未触发；显式意图覆盖表未触发（LLM 两次都直接提议 `execute`）；`allowedScopes` 额外文件放行/敏感路径拦截未获新样本；`verify-*` 系统验证未运行；Accept / 写回 / 独立测试 / 冒烟全部未执行。
- 2B 证据虽为真实自然触发，但由 `NODE_ENV=production` 环境缺陷引起而非业务字段/SSE 契约漂移；2B 机制本身（`structured_targets` 定向回退 → 上游修复 → 下游重跑）已真实闭环，但不能等同于“跨端接口不一致场景已复验”。

## 7. 结论与下一步

- **B2 仍未完成全栈交付**：7/10 业务/契约任务完成，终止于多提交依赖 cherry-pick 冲突（2 failed + 2 pending），0 人工修补、1 次允许的「继续执行」后无更进一步的合法恢复动作。
- **已实证的收益**：`architecture.md` 落盘、OpenCode 宿主配置隔离、嵌套 `node_modules` 复用、1800s 超时增量续跑、2B 自然触发与定向修复、`taskBaseShas` 完成后清空、软 schema 零伪失败。
- **建议下一步（按顺序）**：
  1. 修 §6.1：依赖提交范围/cherry-pick 链、按任务隔离 worktree 创建异常、清理残留 `activeBatch` 与冲突 worktree；修 §6.2：隔离/重置 ACP 子进程 `NODE_ENV`；核验 §6.3 `set_mode agenthub`。
  2. 以相同沙盘重置流程、相同模型阵容与 `EVAL_SPEC.md` 再跑 B3 轮（仍严格 0 人工修补、最多 2 次纯口令「继续执行」），验证到达 `done` 后再执行 §4 Accept → 独立测试 → 全栈冒烟。
  3. 若需专门证明 2B 对“业务接口/SSE 字段不一致”的覆盖，应再设计独立场景；不要用本轮 NODE_ENV 触发替代业务 2B 证明。

## 8. 证据文件

- [`final-state-summary.json`](final-state-summary.json) — 环境/模型/时间线/任务聚合/5 项机制检查/最终阻断点/任务、契约、Proof 摘要
- [`proof-and-verification.md`](proof-and-verification.md) — 11 个任务结果表、失败/未派发任务、零污染与 Accept/独立测试/冒烟未执行说明、专项取证
- [`failure-stats-b2.txt`](failure-stats-b2.txt) — `failure_stats.py` UTF-8 输出（4565 字节 / 23 行）
- [`decision-trace.json`](decision-trace.json) — 4 次路由决策（align_confirm → align_decompose → execute → execute）
- [`agents-config.json`](agents-config.json) — 实际生效角色配置（脱敏）
- [`architecture.md`](architecture.md) — 落盘的共享架构事实源副本（14,126 字节）
- [`contracts/`](contracts/) — 10 份原始 TaskContract；[`proofs/`](proofs/) — 7 份原始 `proof.json`
- 原始大日志（未入库，位于 `D:\agenthub-eval-phone-pick-20261225-b2\`）：`logs\turn1-sse.log`、`turn1b-confirm-sse.log`、`turn2-exec-sse.log`（4.25MB）、`turn3-resume1-sse.log`（1.12MB）、`live-probe.log`、`server.out.log`、`server.err.log`；`workspaces\`（任务 worktree、`meta.json`、`backups` 等）
- 对照报告：[`A 组 2026-12-24`](../2026-12-24-two-platform-prerun/README.md)、[`B1 组 2026-12-25`](../2026-12-25-phase210-ab-eval/README.md)、[`2026-12-25 根因调研`](../2026-12-25-why-tasks-fail-root-cause/README.md)
