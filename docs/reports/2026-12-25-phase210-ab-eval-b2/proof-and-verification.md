# B2 组 Proof 与验证记录（2026-12-26）

- 评测沙盘：`D:\agenthub-eval-phone-pick-20261225-b2\`
- 评测会话：`ce8150bf-35a4-47fb-9a6c-28b09d62a14d`（`手机选购助手 · Phase 2.10 B2 实测 2026-12-25`）
- 代码基线：`5bbc272`（评测前已干净 `npm run build`）
- 最终状态：`phase=execution`（未到 `done`）；**7 completed / 2 failed / 2 pending**（其中 1 个为 `verify-84558732-…`）
- 规格文件：`project\EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51dc248ed93639c9fba2664d5ae44ad00bb21760a2427def4c29e58c35a`，与 `D:\agenthub-eval-phone-pick-20261126\project\EVAL_SPEC.md` 一致）

## 1. 任务最终结果一览

| 任务 | 角色 | 状态 | 启动次数 | 纠正/纠偏 | 最终 Proof（`proofs/<task>.json`）或失败原因 |
|---|---|---|---:|---|---|
| `486cac64` 共享契约 `docs/api-contract.md` | 后端工程师（OpenCode） | completed | 1 | 0 | `ok=true`，1/1 交付物，契约验收命令 `python -c …size>800` exit 0（594ms），`changed`，`audit=pass`，`schema=ok` |
| `013fa1c4` FastAPI + SQLite 骨架与样例数据 | 后端工程师（OpenCode） | completed | 1 | 0 | `ok=true`，11/11 交付物，`pytest -q` exit 0（4169ms，输出 `111 passed`），`changed`，`audit=pass`，`schema=ok` |
| `ad3e8014` 前端工程骨架、类型与 API/SSE 客户端 | 前端工程师（OpenCode） | completed | 2 | 1（2B 上游定向回滚） | 首轮 Proof PASS（03:39:12Z）；04:09:57Z 被 2B 定向重置修复 `frontend/vite.config.ts` 的 `test.env.NODE_ENV=test`；二轮 04:27:11Z Proof PASS，12/12 交付物，`npm test` 5453ms / `npm run build` 4556ms 均 exit 0 |
| `ab4d04bd` 纯规则推荐引擎与可选 LLM 兜底 | 后端工程师（OpenCode） | completed | 2 | 1（瞬时超时增量续跑） | 首轮 03:39:24Z 启动，04:09:27Z `[withTimeout] 超时 1800s` → `mode=incremental / transientKind=task_timeout`，保留 worktree 续跑；二轮 04:10:03Z 启动，04:27:21Z Proof PASS，9/9 交付物，`pytest -q` exit 0（9226ms） |
| `20b98253` 聊天面板与 SSE 流式渲染 | 前端工程师（OpenCode） | completed | 2 | 1（Proof 失败增量修复） | 首轮 Proof FAIL 04:09:38Z：`npm test` exit=1（指纹 `cmd:npm:exit=1`，NODE_ENV=production 下 React `act()` 失败）；`mode=incremental` 保留 worktree；二轮 04:29:00Z 启动，04:45:09Z Proof PASS，6/6 交付物，`npm test` 5892ms / `npm run build` 4930ms 均 exit 0 |
| `06e79c8c` 手机卡片/网格/状态组件/对比选择条 | 前端工程师（OpenCode） | completed | 2 | 1（2B 阻塞路由 + 上游定向修复） | 首轮 Proof FAIL 04:09:49Z：`blocked_reason` 非空（平台 `NODE_ENV=production` 导致 RTL `act()` 失败）+ `blocked_targets` 指向 `ad3e8014` 的 `frontend/vite.config.ts`；04:09:57Z 2B 定向回退上游 `ad3e8014`（`strategy=structured_targets`，级联 0，保留 1）；二轮 04:29:00Z 启动，04:45:23Z Proof PASS，8/8 交付物，`npm test` 6931ms / `npm run build` 5741ms 均 exit 0 |
| `4b21521f` `POST /api/chat` SSE 接口 | 后端工程师（OpenCode） | completed | 1 | 0 | 04:29:00Z 启动，04:45:41Z Proof PASS，6/6 交付物，`pytest -q` exit 0（16988ms），`changed`，`audit=pass`，`schema=ok` |
| `21cc1197` 对比视图、筛选栏、App 集成 | 前端工程师（OpenCode） | **failed** | 0 | 0 | 04:45:42Z `隔离工作区创建失败：git … cherry-pick d88e308…`（依赖 `20b98253` 的最终提交是增量修复后的第二次提交，其父提交 `27c440a` 不在新 worktree 中；`frontend/src/chat/__tests__/ChatPanel.test.tsx`、`useChat.test.tsx` 冲突 `DU`） |
| `dec561f4` 查询与对比 REST 接口 | 后端工程师（OpenCode） | **failed** | 0 | 0 | 04:45:42Z 与 `21cc1197` 同一批次错误：worktree 创建批次 `try/catch` 将同一错误写给全部 ready 任务（其自身依赖 `4b21521f` 已完成，属连带失败，未单独尝试创建 worktree） |
| `6aa10e04` E2E 验收测试与 README | 测试工程师（Claude Spark） | pending | 0 | 0 | 依赖 `dec561f4`、`21cc1197`（failed） |
| `verify-84558732` 系统验证 | 测试工程师（Claude Spark） | pending | 0 | 0 | 依赖 9 个上游任务，未运行，无 `VERIFY_RESULT` |

- 7 份 `proof.json` 已原样复制到 [`proofs/`](proofs/)：全部 `ok=true`、`schema=ok`、`audit=pass`、`blockedReasons=[]`。
- 10 份 `TaskContract` 已原样复制到 [`contracts/`](contracts/)：10/10 `acceptance.schemaMode="soft"`；`allowedScopes` 见 [`final-state-summary.json`](final-state-summary.json)。
- 计划阶段 SSE 无 `任务计划未通过校验` / `PLAN_INVALID` / `TASK_TOO_LARGE` / `UNSATISFIABLE_ACCEPTANCE_COMMAND` 修复轮次，一次编译通过（10 个带契约任务 + `verify-*` 自动任务）。

## 2. 失败任务与未派发任务

- `21cc1197`、`dec561f4`：0 次启动、无 Proof；失败均发生在 `createTaskWorktree` 的依赖 cherry-pick 阶段（时间 04:45:42.609Z / 04:45:42.611Z），属于运行期/编排机制错误，不是业务代码或测试失败。`21cc1197` 的 worktree 残留冲突状态（`git status --short`：`DU frontend/src/chat/__tests__/ChatPanel.test.tsx`、`DU frontend/src/chat/__tests__/useChat.test.tsx`、`A frontend/src/chat/__tests__/harness.ts`）。
- `6aa10e04`、`verify-84558732`：`pending`，0 次启动（trace 仅合同事件；`verify-84558732` 无 trace）。
- 未发送第 2 次「继续执行」：允许的 1 次「继续执行」已用于恢复 50 分钟 deadline 停止；最终两个 failed 任务的最后错误为 `隔离工作区创建失败`（非瞬时运行失败，分类器拒绝自动恢复），且无其他 `pending` 就绪任务，继续发送纯口令不会产生任何可恢复进展，故按约定如实终止。

## 3. Accept、独立测试与端到端冒烟（未执行）

按任务书 §4 条件“仅当全部核心任务完成并到达 `done` 时执行”；本轮 10 个业务/契约任务只有 7 个 completed、2 个 failed、1 个 pending，`verify-*` 未运行，`phase=execution`，不满足条件。

| 项 | 状态 | 说明 |
|---|---|---|
| Accept 前零污染检查 | ✅ 通过 | 结束时 `project\` 仅含 `EVAL_SPEC.md`（3270 字节，SHA-256 与源规格一致）；无其他文件 |
| 任务 Accept | ❌ 未执行 | `POST .../accept` 调用 0 次；`meta.json`: `acceptedOrder=[]`，`acceptedSha=baselineSha=1f4d27943824cd929a8372c28a99b94bb5c0542d` |
| `project\` 上独立 `pytest -q` / `npm install` / `npm test` / `npm run build` | ❌ 未执行 | 未写回代码，`project\` 无业务文件 |
| `uvicorn`（18000）/ 前端预览（15173）启动与 API/UI 冒烟 | ❌ 未执行 | 18000 / 15173 全程从未启动，无 `/api/phones`、`/api/compare`、`/api/chat` SSE 或浏览器冒烟数据 |
| 端口与进程清理 | ✅ 完成 | AgentHub `3100`（PID 11004）与 Spark `8012`（PID 22960）已停止；复查 3100 / 8012 / 18000 / 15173 均无监听；无 `llama-server`，无评测目录残留进程 |

## 4. B2 专项取证摘要

- **`architecture.md`**：已落盘 `workspaces/contracts/<sid>/architecture.md`，**14,126 字节 / 9,852 字符 / 133 行**，11 个标题（技术栈、目录模块边界、数据模型、REST 契约、SSE 契约、规则引擎、前端架构、测试策略、任务拆分与依赖图等）；不含 plan JSON 键（`"techStack"`/`"requirements"`/`"tasks"` 均无），正文全部实质行都能在架构师原始 SSE text 中逐行找到（0 条缺失）；4 个代码围栏完整；`server.out.log` 记有 `[alignment] 架构方案已落盘共享事实源：…architecture.md (9851 chars)`。副本见 [`architecture.md`](architecture.md)。
- **OpenCode 隔离**：`workspaces/.opencode-isolated-config/opencode` 自动生成；SSE 中 `browse`/`exa`/`mcp__` 0 次、`msedge`/CDP/screenshot/无头 0 次、`npm run dev`/`vite --host` 实际启动证据 0 次；`playwright` 只在 `06e79c8c` 的 1 条 thinking 中作为 E2E 设想被提到，无任何工具调用或结果；全部 `tool_use` 标题只有 `read/write/edit/shell/glob/grep`。
- **嵌套 `node_modules` 复用**：只有 `ad3e8014` 有 `npm install` 输出（2 轮各 `added 5 packages`；且在 `NODE_ENV=production` 下首次漏装 devDeps，后清空 `NODE_ENV` + `--include=dev` 重装）；`20b98253`、`06e79c8c` 无 `npm install` 输出，其 worktree 的 `frontend/node_modules` 均为 132 项且含 `vitest`：`20b98253` 的 `vitest/package.json` mtime `03:37:33Z` vs birth `03:39:18Z`（来自 `ad3e8014` 首轮安装），`06e79c8c` mtime `04:13:34Z` vs birth `04:28:58Z`（回滚重跑后仍从 `ad3e8014` 二轮安装目录复制）；全 SSE `vitest 不是内部或外部命令` 0 次。
- **瞬时超时增量续跑**：`ab4d04bd` 触发 1 次 `[withTimeout] 超时 1800s`，trace 记录 `event=correction, mode=incremental, transientKind=task_timeout`，保留 worktree + 续跑提示，第二次启动即 Proof PASS；`ACP 无输出超过` 0 次、空闲重试 0 次（该分支本轮未触发）；未触及 `maxCorrections`（各任务纠正 ≤1 次）；同因止损 0 次。
- **`meta.taskBaseShas`**：Turn2 结束时为 3 个未完成任务（`20b98253`、`06e79c8c`、`4b21521f`）各存 40 位 sha；最终 `{}`（已清空）。`activeBatch` 在最终失败 batch 后残留 `{"taskIds":["21cc1197…","dec561f4…"]}`（worktree 创建异常提前 break，未走到清理）。
- **2B 自然触发（1 次）**：`06e79c8c` 首轮 Proof 因 `blocked_reason` 非空 + `blocked_targets` 命中上游 `ad3e8014`，系统 04:09:57Z 记 `跨任务阻塞已路由至上游修复（定向重置 1 个上游/级联任务（strategy=structured_targets，根因=ad3e8014…，级联=无，保留=1））`；上游 `ad3e8014` 修复 `vite.config.ts` 的 `test.env` 后二轮 PASS，下游 `06e79c8c` 二轮也 PASS。
- **报告与编码**：`failure-stats-b2.txt` 由 `failure_stats.py` 以 UTF-8 重新捕获（4565 字节 / 23 行 / 0 个替换字符），数据与 DB 一致。
