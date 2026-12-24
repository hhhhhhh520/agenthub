# 双平台预跑评测报告（2026-12-24）

> 结论：**用同一份 `EVAL_SPEC.md` 跑通 `VERIFY_RESULT: PASS → phase=done`；2A 与 2C 在真实链路生效；2B 未在本轮自然触发。** 全程 **有 1 次人工介入**：Spark X2.6 架构师生成的计划缺少测试/构建文件声明，导致任务 A 无限纠偏；人工补全声明后才继续。**不宣称三模型验收通过，也不宣称可零人工介入自主完成复杂项目。**

- 日期：2026-12-24
- 分支：`feature/acp-agent-transport` @ `8d5873a`（评测期间未改动 AgentHub 源码）
- 评测规格：`D:\agenthub-eval-phone-pick-20261126\project\EVAL_SPEC.md`（与前两次评测同一份）
- 隔离环境：`D:\agenthub-eval-phone-pick-20261224\`（独立 DB `agenthub.db`、仅含 `EVAL_SPEC.md` 的 `project\`、独立 `workspaces\`、`logs\`）
- 评测会话：`f3ce0f29-b62e-43e4-8417-bd6897ef3101`（`permissionMode=auto`，U14 默认开启）
- 原始证据目录：`D:\agenthub-eval-phone-pick-20261224\logs\`、`D:\agenthub-eval-phone-pick-20261224\workspaces\`（完整 SSE 日志 6.2MB 未入库）

## 1. 模型与权限配置

| 角色 | 平台 | 模型 | `tools` |
|---|---|---|---|
| Orchestrator | OpenCode | `opencode/deepseek-v4.1-flash-free` | `[]` |
| 产品经理 | OpenCode | `opencode/deepseek-v4.1-flash-free` | `["Read","Glob","Grep"]`（只读） |
| 架构师 | Claude Code | 本地 Spark X2.6（`spark2_5`，`http://127.0.0.1:8012`） | `["Read","Glob","Grep"]`（只读） |
| 前端工程师 | OpenCode | `opencode/deepseek-v4.1-flash-free` | 读写 + Bash |
| 后端工程师 | OpenCode | `opencode/deepseek-v4.1-flash-free` | 读写 + Bash |
| 测试工程师 | Claude Code | 本地 Spark X2.6（`spark2_5`，`http://127.0.0.1:8012`） | 读写 + Bash |

- **与三模型评测的差异**：Codex 额度耗尽，按用户要求本轮跳过，后端工程师由 OpenCode 代任；因此本报告只称「双平台预跑」。
- 原 `opencode-go/hungerg-free` 已不在 `opencode models` 列表；实测可用免费模型为 `opencode/{deepseek-v4.1-flash-free,mimo-v2.6-flash-free,hy4-flash-free,flint-v1.1-free,nemotron-3.5-lightning-free,nemotron-3.5-super-vl-free}`（`iceman-free` 过载重试，`muse-ember-1.1-free` 地区不可用）。
- 本地 Spark：`llama-server.exe` build 10908 加载 `Spark-X2.6-4B-Q4_K_M.gguf`，参数 `-c 98304 -cram 1024 -fa on -ctk q8_0 -ctv q8_0 -ngl 99 --jinja --port 8012 -a spark2_5`（本机 16GB 内存，按 README 加 `-cram 1024`）；Claude Code 通过其 `/v1/messages`（Anthropic 兼容端点）接入，实测 9s 走通。
- 运行参数：`AGENTHUB_MAX_PARALLEL_TASKS=3`；U14 默认 on；服务 `next dev` 绑定 `127.0.0.1:3100`。
- **已披露的配置调整**：首次任务 900s 超时后，重启服务并把 `AGENTHUB_AGENT_TASK_TIMEOUT_MS` 调到 `1800000`（30 分钟），以适配免费/4B 本地模型较慢的单次执行；未放宽任何 Proof/审计/测试断言。

## 2. 执行结果

计划阶段（13:28:51 → 13:32:26，3.6 分钟）一次编译出 **5 个任务 + 4 份 TaskContract**（系统验证任务不落契约）：

| 任务 | 负责角色 | 依赖 | 状态 | Proof（`proofs/<session>/<task>.json`） |
|---|---|---|---|---|
| `9bfd26f6` 后端数据与接口契约层 | 后端工程师（OpenCode） | — | completed | `ok=true`，8/8 交付物 `changed`，`pytest -q` **exitCode=0**（34 passed in 0.80s） |
| `f588f877` 后端 API 实现与测试 | 后端工程师（OpenCode） | `9bfd26f6` | completed | `ok=true`，7/7 `changed`，`pytest -q` **exitCode=0**（60 passed in 1.39s） |
| `b8fb4c8b` 前端交互与视图 | 前端工程师（OpenCode） | `f588f877` | completed | `ok=true`，19/19 `changed`，`npm test` **exitCode=0**（19 passed / 4 files）、`npm run build` **exitCode=0**（36 modules） |
| `bd6b588e` 端到端验收 | 测试工程师（Claude Spark） | `f588f877`, `b8fb4c8b` | completed（首轮 schema 硬校验失败，纠偏 1 次通过） | `ok=true`，`no_change`，`pytest -q` **0**（60 passed in 3.08s）、`npm test` **0**、`npm run build` **0** |
| `verify-ca933012` 系统验证 | 测试工程师（Claude Spark） | `9bfd26f6`, `f588f877`, `b8fb4c8b` | completed | `ok=true`，`no_change`，输出 **`VERIFY_RESULT: PASS`**，trace `verification.status=pass` |

- 最终 `Session.phase = done`，5/5 任务 `completed`，5/5 任务都有 `proof.json`（含 verify 任务）；未出现无文件 `completed`。
- 只读角色（产品经理、架构师）**0 个写任务**；5 个任务全部由具备 `Write/Bash` 能力的后端/前端/测试角色承担。
- 执行完成时共享 `projectDir` 仍是 **仅 `EVAL_SPEC.md`**（零污染，未执行 Accept）。
- 纠偏/重做触发的 6 次工作树清理均成功，**0 次 `EPERM` / `cleanup_pending`**（含被隔离到 `backups/undeclared/` 的测试文件）。
- 单元测试补证（本轮实跑）：`tests/u14-blocked-upstream-rollback.test.ts`、`tests/cross-stack-contract-and-skeleton.test.ts`、`tests/runner-bus-semaphore.test.ts` 共 **3 files / 19 passed**。

### 时间线（2026-12-24，UTC）

| 时间 | 事件 |
|---|---|
| 13:28:51 | 发送评测首条需求 |
| 13:32:26 | 架构师输出 17KB 方案，计划编译通过，5 任务 + 4 契约落盘 |
| 13:35:35 | 发送「确认执行」 |
| 13:35:49 | 任务 A 首次启动 |
| 13:48:49 | 任务 A Proof 失败：`pytest -q` exit=5（`no tests ran`）→ 纠偏 |
| 13:48:51 → 14:03:52 | 任务 A 第 2 次尝试：**900s 超时**（`[withTimeout] 超时 900s`） |
| 14:08:12 → 15:00:23 | redo 启动后又连续 3 次 Proof 同样 exit=5，每次约 14–18 分钟；50 分钟批次 deadline 到期后任务停在 pending |
| 15:04 左右 | **人工介入**：给任务 A、C 补全声明文件与契约（见 §4），重算 hash，`correctionCount=0`；重启后任务超时调到 30 分钟 |
| 15:04:14 → 15:25:51 | 发送「继续执行」；任务 A 第 6 次尝试 **Proof PASS** |
| 15:25:52 → 15:31:30 | 任务 B 一次 **Proof PASS** |
| 15:31:31 → 15:47:36 | 任务 C **Proof PASS** |
| 15:47:38 | 任务 D 与 `verify-*` **同一秒启动（并行）** |
| 15:52:52 / 15:52:59 | D 首轮 Proof 失败（`schema hard`：产出末尾缺 JSON 块）→ 纠偏；`verify-*` Proof PASS |
| 15:53:01 → 15:57:47 | D 第 2 次尝试 Proof PASS（3 条验收命令退出码全 0）；`verification` trace PASS；`phase=done` |
| — | 人工介入后有效执行 53.6 分钟；整场墙钟 2 小时 29 分钟（其中约 1 小时 24 分消耗在任务 A 的不可满足契约循环） |

## 3. 2A / 2B / 2C 验证结论

### 2A 跨栈契约守卫 + 上游骨架注入 —— ✅ 计划与结果层通过，注入有截断

- **计划层**：任务 A 定义为共享契约任务，交付 `docs/api-contract.md`（511 行）与 `openapi.json`（3 paths / 19 schemas）；依赖关系 `A → B(后端 API) → C(前端)`，串行 `后端 → 前端` 合法性满足 `MISSING_CROSS_STACK_CONTRACT` 守卫；`task_id` 级契约 4 份落盘。
- **执行层**：任务 B 启动后先读 `docs/api-contract.md` 与 `openapi.json`；任务 C 按契约实现 6 类 SSE 事件、推荐字段、8 维对比与错误码；任务 D 校验 `app.openapi()` 与仓库 `openapi.json` 一致（`openapi matches repo file: True`），`pytest` 60 passed、`vitest` 19 passed、`vite build` 成功；系统验证 `VERIFY_RESULT: PASS`，未出现 12-06 那类前后端字段漂移。
- **骨架注入**：`server.err.log` 出现 3 条 `[executeTaskBatch] 依赖块已截断: 9113 -> 6199 / 13782 -> 4360 / 9113 -> 6093 字符`，说明下游任务的依赖块确实携带上游内容并触发了 `codeSkeleton` 分支；**但大依赖块被截断**，可能丢失接口签名。prompt 原文未落日志，注入内容以单测与截断日志为证。

### 2B 跨任务 `blocked_reason` 定向回退 —— ⚠️ 未在本轮自然触发

- 5 个任务均未产生非空 `blocked_reason`：唯一的失败是任务 D 的 **schema 硬校验**（缺 JSON 块），走的是单任务纠偏后一次通过；系统验证直接 PASS。
- 因此 2B 真实链路本轮**无实测证据**；仅 `tests/u14-blocked-upstream-rollback.test.ts` 等单测通过（含在 19 passed 内）。需要在会自然出现跨任务阻塞的场景（例如 E2E 发现上游前端/后端缺陷）单独验证。

### 2C 并发闸门 + 后台执行 / SSE 接管 —— ✅ 通过

- **并发**：任务 D 与 `verify-*` 于 `15:47:38.136` / `15:47:38.137` 同时启动（SSE 同时出现两个 `in_progress`），并发峰值 2（DAG 当时只有 2 个就绪任务，未超 `AGENTHUB_MAX_PARALLEL_TASKS=3`）。
- **后台 / 接管**：任务 A 执行期间用 `GET /api/sessions/<id>/events?live=1` 另开连接 8 秒，收到 **500 条 replay + 48 条 live 事件**（`live-probe1.log`）；redo 的 HTTP 请求 2.4s 即返回，任务在后台继续推进约 50 分钟并落盘 proof；「继续执行」的 POST SSE 持续 53.8 分钟后收到 `done`，最终 `phase=done` 且锁释放。
- **未覆盖**：本轮没有在任务执行中途强制断开原始 POST SSE 再重连的实测（只验证了第二连接实时接管与 redo 的后台执行）。

## 4. 人工介入说明（必须如实计入结论）

任务 A 的 TaskContract 由 Spark X2.6 架构师给出：验收命令 `pytest -q`，但 `deliverables` / `allowedPaths` 只有 7 个实现/文档文件，**没有测试文件**。OpenCode 后端工程师实际写了完整的 `tests/test_backend_contract.py`（24,403 字节），但 U14 文件边界审计按契约把未声明文件移入 `backups/undeclared/9bfd26f6.../tests/`，Proof 的 `pytest -q` 收集不到测试（exit=5），纠偏不断清空 worktree 重写、又再次被移走，循环 4 次耗尽时间。

同类问题也会出现在前端任务：声明文件缺少 `frontend/index.html`、`frontend/src/vite-env.d.ts`、`frontend/src/test/setup.ts` 与全部测试文件，`npm test`/`npm run build` 必然失败。

**人工修补（仅限隔离评测环境，未改 AgentHub 源码）**：
1. 任务 A 契约/声明补入 `tests/test_backend_contract.py`；
2. 任务 C 契约/声明补入 `frontend/index.html`、`frontend/src/vite-env.d.ts`、`frontend/src/test/setup.ts`、`frontend/src/App.test.tsx`、`frontend/src/components/{PhoneCard,CompareView,StatusViews}.test.tsx`；
3. 重算契约 sha256 并同步 `Task.trace` 的 contract 事件、`Task.declaredFiles`、描述说明与 `correctionCount=0`；
4. 发送「继续执行」。

> 若不做这一步，该计划永远无法通过 Proof；这不是模型能力问题，而是计划编译/契约可满足性缺口。

## 5. 发现的问题

1. **[P0] 计划编译缺少“验收命令 ↔ 声明交付物”可满足性校验**：`pytest -q`/`npm test` 任务不要求声明测试文件；Vite 构建任务不要求 `index.html`。后果是模型写了测试也被审计隔离，Proof 必然失败并触发无意义纠偏循环。建议在 `plan-compiler.ts` 增加硬校验：出现 `pytest`/`vitest`/`npm test` 验收命令时，必须有匹配的 `*.test.*`/`test_*.py` 交付物；前端 `npm run build` 需包含入口文件，否则 `PLAN_INVALID`。
2. **[P1] 不可满足契约没有快速失败**：任务 A 在 1 小时 24 分钟内从零重写 4 次，每次约 14–18 分钟；第 2 次还触发 900s 超时；达到最大纠偏次数时 `applyCorrection` 只发提示并提前返回（代码阅读见 `task-review-stage.ts:156-164`，疑会停留在 `reviewing`）。应识别“同一失败原因重复且契约无法满足”并在前置校验拦截，或把任务标 `failed` 给出明确原因。
3. **[P1] `redo` 更新 `declaredFiles` 会丢失验收命令**：`redo/route.ts` 在传入 `declaredFiles` 时调用 `deriveTaskContractFromTask` 重新落契约，而该函数生成 `acceptance.commands: []`；等于人工补声明后 Proof 不再跑验收命令。本次评测靠直接修补契约文件规避，属于潜在检查降级风险，需修复。
4. **[P2] 依赖块/骨架注入被截断**：`[executeTaskBatch] 依赖块已截断` 三条（最大 `13782 -> 4360` 字符）。骨架注入路径生效，但大上游契约会被裁掉；建议按文件配额截断或对骨架做摘要，避免下游拿不到关键签名。
5. **[P2] 截止时间到期后的误导 error 事件**：`u14-pipeline.ts:150-152` 在 deadline 到期先发「执行阶段超时，部分任务未完成」，随后 `allDone` 成立又转 `done` 并发送「所有任务已完成」（本次 SSE 倒数第二条为 error、最后一条为 done，最终 `phase=done`）。应在超时前先判断 `allDone`，或在任务全部完成时抑制该 error。
6. **模型/环境边界**：Spark X2.6（4B）作为架构师会产出结构完整但声明不完整的计划；作为测试工程师首轮漏输出 schema JSON 块（纠偏 1 次通过）。OpenCode 免费 `deepseek-v4.1-flash-free` 思考内容很长、单任务 16–22 分钟，默认 15 分钟任务超时不够用；本轮调到 30 分钟。Claude Code 对 `spark2_5` 仍按 200k 上下文估算（服务端实际 98k）。

## 6. 客观边界与后续

- 本轮是 **双平台预跑**（OpenCode 免费模型 + 本地 Spark X2.6），不含 Codex；不能替代三模型验收。
- 2A/2C 有实测证据；**2B 未自然触发**，仍只有单测覆盖。
- 计划缺陷导致必须人工介入一次；即使最终 `phase=done`，也**不能宣称“零人工介入自主完成复杂项目”**。
- 建议下一步：先修上述 P0/P1（计划可满足性校验、纠偏快速失败、redo 契约保留验收命令），再设计一个会自然触发跨任务 `blocked_reason` 的受控场景验证 2B；Codex 额度恢复后按原三模型配置补跑正式验收。

## 7. 证据文件

- [`final-state-summary.json`](final-state-summary.json) — 会话最终状态、任务/依赖/契约/Proof 摘要
- [`agents-config.json`](agents-config.json)、[`session.json`](session.json) — 模型配置与会话
- [`proof-and-verification.md`](proof-and-verification.md) — 5 份 proof 核验与系统验证结果
- [`proofs/`](proofs/) — 5 份原始 `proof.json`；[`contracts/`](contracts/) — 4 份 TaskContract（含人工补声明后的 hash）
- [`task-traces-and-messages.md`](task-traces-and-messages.md) — 任务 trace 与消息记录
- [`server-warnings.txt`](server-warnings.txt) — 依赖块截断日志
- 原始大日志（未入库）：`D:\agenthub-eval-phone-pick-20261224\logs\`（`turn1-sse.log`、`turn2-exec-sse.log`、`turn3-resume-sse.log`、`live-probe1.log`、`state-*.json`）与 `workspaces\`（含被隔离的 `backups/undeclared/9bfd26f6.../tests/test_backend_contract.py`）
