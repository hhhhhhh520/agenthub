# Phase 2.9 三模型复跑评测报告（手机选购助手）

- 日期：2026-12-06
- 分支：`feature/acp-agent-transport`（Phase 2.9 实现后）
- 评测规格：`D:\agenthub-eval-phone-pick-20261126\project\EVAL_SPEC.md`（与 [2026-11-26 失败基线](../2026-11-26-three-model-autonomous-eval/README.md) 同一份）
- 评测 DB：`D:\agenthub-eval-phone-pick-20261126\agenthub.db`
- 评测会话：`c03156ee-9351-443d-9bde-64053b682432`（`permissionMode=auto`，U14 默认开启）
- 原始证据目录：`D:\agenthub-eval-phone-pick-20261126\logs-phase29\`、`D:\agenthub-eval-phone-pick-20261126\workspaces\contracts\c03156ee-9351-443d-9bde-64053b682432\`、`D:\agenthub-eval-phone-pick-20261126\workspaces\proofs\c03156ee-9351-443d-9bde-64053b682432\`

## 1. 一句话结论

**Phase 2.9 六项验收标准全部达成；5/5 个实现任务均通过 `pending → in_progress → reviewing → completed` 落盘 `proof.json` 且真实验收命令退出码全为 `0`（合计 56 个项目文件、31 项后端/E2E `pytest` 全过、7 个前端 `vitest` 文件全过、Vite 生产构建通过）。** 系统验证任务（`verify-*`）随后进一步抓出并行开发的前后端 `CompareResponse` 字段命名偏差，诚实返回 `VERIFY_RESULT: FAIL` 并无 `EPERM` 回收全部 6 个工作树进入跨栈纠偏，未谎报会话 `done`。

## 2. 三家模型与权限配置

| 角色 | 平台 | 模型 | `tools` |
|---|---|---|---|
| Orchestrator | OpenCode | `opencode-go/hungerg-free` | `[]` |
| 产品经理 | OpenCode | `opencode-go/hungerg-free` | `["Read","Glob","Grep"]`（只读） |
| 架构师 | Claude Code | CC-Switch `OpenCode Go`（`deepseek-v4.1-flash[1M]`） | `["Read","Glob","Grep"]`（只读） |
| 前端工程师 | OpenCode | `opencode-go/hungerg-free` | `["Read","Write","Edit","Bash","Glob","Grep"]` |
| 后端工程师 | Codex | `gpt-6-luna` | `["Read","Write","Edit","Bash","Glob","Grep"]` |
| 测试工程师 | Claude Code | CC-Switch `OpenCode Go`（`deepseek-v4.1-flash[1M]`） | `["Read","Write","Edit","Bash","Glob","Grep"]` |

> 注：Codex 的 `Agent.tools` 仍按既有方案 C 为策略级提示，不宣称三家工具白名单等价。

## 3. 与 2026-11-26 基线逐项对比

| 指标 | 2026-11-26 基线 | 2026-12-06 Phase 2.9 复跑 |
|---|---|---|
| 首轮含“创建可运行代码 + 手机选购助手”路由 | 误命中 `isCreateAgentIntent`，误建 Agent | **正常进入编排决策**（DB Agent 数保持 7） |
| 架构拆解异常时行为 | 静默回退 `decomposeTasks`，丢失后端与 Codex | 首轮探针遇全局 402 时直接报 `PLAN_INVALID` 拒绝建半套计划；绑定 CC-Switch 后一次编译通过 |
| 计划全栈与 Codex 覆盖 | 纯前端计划，Codex 0 任务 | **5 个实现任务 + 1 个系统验证任务**：Codex 后端 ×2、OpenCode 前端 ×2、Claude 端到端验收 ×1 |
| 只读角色被派写任务 | 产品经理、架构师均被派 `.md` 落盘任务 | **0 个**（产品经理/架构师未获写任务；`README.md` 分配给具 `Write` 权限的测试工程师） |
| 无文件任务标 `completed` | 产品经理缺 `docs/requirements.md` 仍 `completed` | **0 个**；所有实现任务 `mustChange` 文件均经磁盘存在性 + Git diff `changed` 双重校验 |
| 纠偏 / 重做 worktree 清理 `EPERM` | 架构师首次纠偏即因 `mempalace` 句柄 `EPERM` 标 `failed` | **10+ 次真实工作树回收 0 次阻塞失败**（含 Codex 沙箱缓存隔离、Claude `mempalace` 回收与 6 工作树批量重置） |
| 生成业务与测试文件 | 0 | **56 个已提交文件**（集成提交 `0ac8193e5337ad590e34ca25ac3f65d3c1e9c879`） |
| 真实测试与构建退出码 | 未运行 | 后端/E2E `pytest -q` **31 passed** (`exitCode=0`)；前端 `npm test` **7 test files passed** (`exitCode=0`)；`npm run build` **40 modules built** (`exitCode=0`) |
| 共享 `projectDir` 隔离性 | 仅 `EVAL_SPEC.md` | 仅 `EVAL_SPEC.md`（未 Accept 前零污染） |

## 4. 各任务 `TaskContract` 与 `Proof of Done` 核验明细

| 任务 ID | 负责角色（平台） | 交付文件数 | `diffState` | 验收命令与真实退出码 | `proof.json` 结果 |
|---|---|---:|---|---|---|
| `6d174964` | 后端工程师（Codex） | 14/14 | `changed` | `python -m pytest -q tests/test_intent.py tests/test_recommender.py tests/test_llm_fallback.py` → `exitCode=0`（12 passed） | `ok=true`（提交 `3df44d4`） |
| `442fd4d8` | 前端工程师（OpenCode） | 19/19 | `changed` | `npm test` (`frontend`) → `exitCode=0`；`npm run build` (`frontend`) → `exitCode=0` | `ok=true`（提交 `9affa98`） |
| `89896be4` | 后端工程师（Codex） | 10/10 | `changed` | `python -m pytest -q tests/test_api_chat.py tests/test_api_phones.py tests/test_api_compare.py` → `exitCode=0`（首轮缺末尾 schema JSON 触发 1 次纠偏后通过） | `ok=true`（提交 `1d8f040`） |
| `17e53182` | 前端工程师（OpenCode） | 11/11 | `changed` | `npm test` (`frontend`) → `exitCode=0`；`npm run build` (`frontend`) → `exitCode=0` | `ok=true`（提交 `df40360`） |
| `1696d6c1` | 测试工程师（Claude） | 3/3 | `changed` | `python -m pytest -q` → `exitCode=0`（31 passed）；`npm test` (`frontend`) → `exitCode=0`；`npm run build` (`frontend`) → `exitCode=0`（首轮缺末尾 schema 字段触发 1 次纠偏后通过） | `ok=true`（提交 `0ac8193`） |
| `verify-218c0711` | 测试工程师（Claude） | 0（`allowNoChange=true`） | `no_change` | 只读跨栈契约审查 → 检出前后端 `CompareResponse` (`rows/best_index`) 字段口径不一致，输出 `VERIFY_RESULT: FAIL` | `ok=true`，诚实阻止会话伪 `done` |

## 5. 评测中暴露并当场根治的 Windows 平台隐患

1. **Codex Windows 沙箱 `0o700` 缓存目录跨 SID 锁死**：Codex 在 Windows 沙箱用户（`CodexSandboxUsers`）下跑 `pytest` 时，Python 3.12 的 `os.mkdir('.pytest_cache', 0o700)` 会生成受保护 DACL，导致宿主用户无权读取/删除 `.pytest_cache` 且与 `%TEMP%\pytest-of-*` 发生 `[WinError 5]` 冲突。
   - 修复：`task-proof.ts` 为每次验收命令分配独立临时目录（`TMP/TEMP/TMPDIR` + `--basetemp` + `-p no:cacheprovider`）；`acp-agents.ts` 为 Windows Codex 注入 `PYTEST_ADDOPTS=-p no:cacheprovider`；`u14/workspace.ts` 将 `__pycache__/`、`.pytest_cache/`、`.pytest-tmp/` 纳入 Git 排除规则；`u14/lifecycle.ts` 在受限子目录无法递归删除时支持同卷原子腾退至 `cleanup-pending/`，释放 worktree 槽位且保持 `cleanup_pending` 诚实记录。

## 6. 仍存在的客观边界（不夸大声明）

- **跨栈接口契约重跑粒度**：当 `verify-*` 检出并行前后端的 JSON 字段不一致（如 `CompareResponse`）时，`resetUpstreamForVerificationFailure` 目前会将全部 5 个上游代码任务整体重置重跑，单次 HTTP `/chat` 60 分钟窗口内未能跑完第二轮全量重编。因此当前可宣称**单任务完成语义可验证、纠偏与资源清理可恢复**，但**仍不宣称复杂全栈项目可零人工介入一次性自主交付**（后续应将验证回退收敛到失配任务子集）。
