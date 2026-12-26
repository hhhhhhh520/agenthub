# Proof 与验证记录（B 组，2026-12-25）

- 评测会话：`61d59a97-2180-4d83-afdd-3b4ebbff27bc`（`手机选购助手 · Phase 2.10 A/B 实测 2026-12-25`）
- 最终状态：`phase=execution`（未到 `done`）
- 代码基线：`e2f25af`（工作树 HEAD `ca11ef0` 仅多 10 个文档文件的同步提交，代码与 `e2f25af` 一致）
- 原始证据目录：`D:\agenthub-eval-phone-pick-20261225\`

## 1. 任务与 Proof 总览（3 个 completed / 2 个 failed / 4 个 pending，其中 1 个是 verify）

| 任务 | 角色 | 状态 | 启动次数 | Proof（`proofs/<session>/<task>.json`） |
|---|---|---|---:|---|
| `55f855d3` 契约文档 `docs/api-contract.md` | 后端工程师（OpenCode） | completed | 1 | `ok=true`，`changed`，1/1 交付物存在且有变更，`audit=pass`，`schema=ok`，无验收命令（合同原本 `commands=[]`） |
| `ea65735f` 后端骨架与数据层 | 后端工程师（OpenCode） | completed | 1 | `ok=true`，`changed`，10/10 交付物存在且变更，`pytest -q` **exitCode=0**（9 passed，2170ms） |
| `bf519042` 前端骨架与 API 客户端 | 前端工程师（OpenCode） | completed | 1 | `ok=true`，`changed`，12/12 交付物存在且变更，`npm test` **exitCode=0**（32 passed，2834ms）、`npm run build` **exitCode=0**（31 modules，2415ms） |
| `a438e55b` 纯规则引擎与查询/对比 API | 后端工程师（OpenCode） | failed | 1 | **无 Proof**；`error: ACP 无输出超过 180000ms`；worktree 无任何改动（`git status` 为空） |
| `4f938ffb` 前端聊天界面与流式渲染 | 前端工程师（OpenCode） | failed | 1 | **无 Proof**；`error: [withTimeout] 超时 1800s`；worktree 留有未提交的部分实现（`frontend/src/components/*`、`frontend/src/hooks/*`、`App.tsx`、`styles.css`） |
| `b152b6d7` 后端 `/api/chat` SSE 与 LLM 兜底 | 后端工程师（OpenCode） | pending | 0 | 依赖 `ea65735f`（completed）+ `a438e55b`（failed），未派发 |
| `ece8257d` 前端对比视图与 App 集成 | 前端工程师（OpenCode） | pending | 0 | 依赖 `4f938ffb`（failed），未派发 |
| `7f584421` 端到端验收与 README | 测试工程师（Claude Spark） | pending | 0 | 依赖上述代码任务，未派发 |
| `verify-5` 系统验证 | 测试工程师（Claude Spark） | pending | 0 | 未执行，无 `VERIFY_RESULT` |

- 3 份 `proof.json` 已原样复制到 [`proofs/`](proofs/)。
- 8 份 `TaskContract` 已原样复制到 [`contracts/`](contracts/)（`schemaMode` 全部为 `soft`；7/8 含 `allowedScopes`；`55f855d3` 只有单文件 `docs/api-contract.md`，未声明 `allowedScopes`）。

### 1.1 三个完成任务的 Proof 细节

- **`55f855d3`**（verifiedAt `2026-12-25T17:21:23.470Z`）
  - `diffState=changed`，`deliverables`: `docs/api-contract.md` exists=true changed=true。
  - `schema=ok`、`audit=pass`、`blockedReasons=[]`。
  - 任务没有验收命令（契约本身 `acceptance.commands=[]`），Proof 只验证交付物存在/变更、三态 diff、schema 与边界审计。
- **`ea65735f`**（verifiedAt `2026-12-25T17:30:34.142Z`）
  - `diffState=changed`，10/10 交付物存在且变更：`requirements.txt`、`pytest.ini`、`app/__init__.py`、`app/data/phones.json`、`app/database.py`、`app/models.py`、`app/repository.py`、`app/main.py`、`tests/conftest.py`、`tests/test_seed_db.py`。
  - 命令 `pytest -q`（cwd `.`）exitCode=0，输出 `9 passed in 0.12s`。
- **`bf519042`**（verifiedAt `2026-12-25T17:30:39.785Z`）
  - `diffState=changed`，12/12 交付物存在且变更：`frontend/package.json`、`vite.config.ts`、`tsconfig.json`、`index.html`、`src/main.tsx`、`src/App.tsx`、`src/types.ts`、`src/styles.css`、`src/vite-env.d.ts`、`src/api/client.ts`、`src/api/client.test.ts`、`src/test/setup.ts`。
  - `npm test`（cwd `frontend`）exitCode=0，Vitest `1 passed (1)` / `32 passed (32)`。
  - `npm run build`（cwd `frontend`）exitCode=0，`tsc --noEmit && vite build`，31 modules transformed。

## 2. 失败任务与未派发任务（无 Proof）

- `a438e55b`：17:30:40.899Z 启动，18:00:43.419Z 以 `ACP 无输出超过 180000ms` 标 failed。检查 worktree `workspaces/<sid>/tasks/a438e55b-...`：`git status --short` 输出 0 行（无代码写入）。SSE 事件显示它先读了 `EVAL_SPEC.md`、1067 行的 `docs/api-contract.md`、上游 `app/models.py`/`repository.py`/`database.py`/`main.py`/种子测试，随后大量 thinking 推演规则引擎设计，之后静默约 3 分钟，被 ACP 空闲看门狗（`AGENTHUB_ACP_IDLE_TIMEOUT_MS` 未设置，默认 180000ms）中止。**不是业务代码/测试失败**。
- `4f938ffb`：17:30:40.900Z 启动，18:00:43.424Z 以 `[withTimeout] 超时 1800s` 标 failed（`AGENTHUB_AGENT_TASK_TIMEOUT_MS=1800000`，即 30 分钟）。最后一批事件（18:00:34–18:00:41Z）显示它在写完部分组件后，自行搭建 headless Edge/CDP 截图验证脚本（`frontend/.verify-tmp/01-empty-desktop.png` … `10-tablet-800.png` 共 10 张截图，被审计隔离到 `workspaces/<sid>/backups/undeclared/4f938ffb-.../.verify-tmp/`），并调试 PowerShell 输出 BOM 问题；30 分钟超时到达时仍在工作中，改动尚未提交。**不是业务代码/测试失败**。
- `b152b6d7`、`ece8257d`、`7f584421`、`verify-5`：状态仍为 `pending`，`trace` 仅含合同事件（verify 无 trace），0 次启动。

## 3. 验证、Accept 与端到端冒烟

| 项 | 状态 | 说明 |
|---|---|---|
| Accept 前零污染检查 | ✅ 通过 | 运行结束后 `D:\agenthub-eval-phone-pick-20261225\project\` 仅有 `EVAL_SPEC.md`（3270 字节，SHA-256 `bb46f51dc248ed93639c9fba2664d5ae44ad00bb21760a2427def4c29e58c35a`，与源文件 `D:\agenthub-eval-phone-pick-20261126\project\EVAL_SPEC.md` 一致）；无任何其他文件 |
| 任务 Accept | ❌ 未执行 | 按约定“若全部核心任务完成”才执行 Accept；本轮 8 个代码/契约任务仅完成 3 个（另 2 个 failed、3 个 pending，verify 未运行），不满足条件。`POST .../accept` 调用次数 0；workspace `meta.json` 中 `acceptedOrder=[]`、`acceptedSha=baselineSha=06cafcd5fac45b8ff15550d09d2011e1800e4f20` |
| 写回项目上的独立测试 | ❌ 未执行 | 未 Accept，`project\` 中无测试/构建/依赖文件，未运行 `pytest -q` / `npm test` / `npm run build` |
| 后端 `uvicorn` / 前端服务启动 | ❌ 未执行 | 无写回代码；未使用 18000 / 15173 端口 |
| API / UI 端到端冒烟 | ❌ 未执行 | 无 `/api/phones`、`/api/chat`、`/api/compare` 实测，无浏览器渲染检查 |
| 临时服务清理 | ✅ 完成 | AgentHub `127.0.0.1:3100`（PID 13108）与 Spark `127.0.0.1:8012`（PID 31108）已停止；复查 3100 / 8012 / 18000 / 15173 均无监听；评测目录下无残留子进程 |

> 未执行 Accept / 自测 / 冒烟的原因只有一个：核心任务未全部完成，不具备可写回、可运行的全栈产物。按评测铁律，没有手工补代码、补声明、改契约或调用 redo 凑通过。

## 4. Phase 2.10 机制在本轮的真实观察

- **可满足性校验**：计划一次编译通过，未出现 `任务计划未通过校验`、`PLAN_INVALID` 或 repair 提示；8 份契约均含可满足的测试/构建命令（`pytest -q` 对应 `tests/*.py`，`npm test`/`npm run build` 对应 `frontend/package.json` 与 `frontend/index.html` 等）。前 3 个任务各 1 次启动即 Proof PASS，未复现 12-24 任务 A 的 `pytest exit=5` 循环。
- **`architecture.md` 落盘**：❌ 未落盘。`workspaces/<sid>/contracts/` 下只有 8 份 `<taskId>.json`，没有 `architecture.md`。原因见报告 §6。
- **依赖块 12k 骨架优先预算**：本轮未触发截断（Server 日志无“依赖块已截断”行；只完成了前 3 个任务，依赖块都很小）。
- **默认 `soft` schema**：8/8 契约 `acceptance.schemaMode="soft"`；完成的 3 个任务 `schema=ok`，0 次 schema 伪失败。
- **`allowedScopes`**：7/8 契约带 `allowedScopes`（后端 `app/**`、`tests/**`；前端 `frontend/src/**`），并行任务目录互斥。`4f938ffb` 在目录范围外创建 `.verify-tmp/*.png` 被审计隔离；已完成任务的所有变更都在声明/目录范围内，`audit=pass`。
- **增量纠偏 / 同因止损 / Gate 2 上限**：本轮 0 次 Proof 失败、0 次纠偏，未触发。
- **`explicit-intent`**：`确认执行` 与 `继续执行` 的 `decisionTrace` 均显示 LLM 提议已是 `execute`、`corrections=[]`；确定性覆盖表未被需要，但路由正确（`exec → exec`）。`继续执行` 16 秒结束，因没有“依赖全为 completed 的 pending 任务”而未推进任何任务。
- **2B 自然触发**：0 次（`verify-5` 未运行，无 `blocked_reason`）。
