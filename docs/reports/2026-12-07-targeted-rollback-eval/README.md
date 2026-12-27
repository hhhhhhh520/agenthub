# 定向跨栈回退与任务级 Accept 闭环复验报告（手机选购助手）

- 日期：2026-12-07
- 分支：`feature/acp-agent-transport`
- 评测规格：`D:\agenthub-eval-phone-pick-20261126\project-eval-v2\EVAL_SPEC.md`（与 [2026-11-26 基线](../2026-11-26-three-model-autonomous-eval/README.md)、[2026-12-06 Phase 2.9 复跑](../2026-12-06-phase29-three-model-eval/README.md) 同一份）
- 评测 DB：`D:\agenthub-eval-phone-pick-20261126\agenthub.db`
- 评测会话：`a401dc85-3b69-411a-b2f1-4155fa20c707`（`permissionMode=auto`，U14 默认开启）
- 原始证据目录：`D:\agenthub-eval-phone-pick-20261126\logs-targeted-eval\`、`D:\agenthub-eval-phone-pick-20261126\workspaces\proofs\a401dc85-3b69-411a-b2f1-4155fa20c707\`

## 1. 一句话结论

**定向跨栈验证回退（`VERIFY_TARGETS` + 下游依赖闭包）、长上下文多块 `parseJSON`、以及任务级 U14 Diff / Accept 写回全流程在三模型真实环境中全部验证通过；且在真跑过程中额外揪出并当场根治了 4 项隐蔽工程隐患（Windows `@opencode/browse` 孤儿进程 CWD 锁目录、回退循环 `cleanup_pending` 半套重置、Codex 沙箱腾退 `slotFreed` 卡死 Accept、以及 `execution` 态「继续执行」误路由 `delegate`）。** 同时诚实记录客观边界：第二轮 E2E 联调又查出 3 处较细的前端展示字段差异，因 `Proof of Done` 严格拦截非空 `blocked_reason`，会话未谎报 `done`，仍不宣称复杂全栈项目可零人工介入一次性自主交付。

## 2. 核心验证证据

### 2.1 定向跨栈回退命中（`strategy=structured_targets`）

- 架构师一次编译出 5 个实现任务（Codex 后端 ×2：`074f5ffa`、`8df37740`；OpenCode 前端 ×2：`437522bc`、`7303e848`；Claude E2E/README ×1：`2a0ead4d`）+ 1 个带 `[taskId]` 和 `VERIFY_TARGETS:` 协议的系统验证任务 `verify-a4ad6eca`。
- 5/5 实现任务全部经 `reviewing → completed` 落盘 `proof.json` 后，`verify-a4ad6eca` 实跑跨栈检查抓出前端 SSE `event:` 解析与 `CompareResponse` 字段偏差，准确输出单行 `VERIFY_TARGETS` JSON 与 `VERIFY_RESULT: FAIL`。
- `u14-pipeline.ts` 在 **12 秒内零 `EPERM`** 回收 4 个工作树并执行定向子集回退：
  - **日志原话**：`系统验证未通过，定向重置 3/5 个上游任务（strategy=structured_targets，根因=437522bc-3bf7-492b-a186-02a93ab8a25d,7303e848-e963-4c68-85b3-cfe0c6ed5ed7，级联=2a0ead4d-7be8-40a1-9d63-097b1aaae17a，保留=2）`
  - **2 个健康的 Codex 后端任务（`074f5ffa`、`8df37740`）全程保持 `completed`，0 重置、0 重跑**。
- 定向修复 `437522bc`（12 分钟一次通过 Proof of Done）与 `7303e848`（6 分钟通过 Proof of Done）后，此前致命的 SSE `event:` 解析失败、`/api/phones` 422、`CompareResponse` 全 `—` 全部修通，前端测试从 23 项提升至 32 项全绿。

### 2.2 任务级 U14 Diff / Accept 写回与实跑验证

- Accept 前 `D:\agenthub-eval-phone-pick-20261126\project-eval-v2` 仅含基准文件 `EVAL_SPEC.md`（零污染）。
- 乱序 Accept 护栏实测：先 Accept `8df37740`（依赖 `074f5ffa` 未合入）→ 严格返回 `HTTP 400 ACCEPT_PRECONDITION`。
- 按依赖顺序依次 Accept 全部 4 个核心实现任务（`074f5ffa` → `8df37740` → `437522bc` → `7303e848`）：全部成功写回 `project-eval-v2`（后续 3 个均 `HTTP 200 recoveryPending: false`）。
- 直接在写回后的 `D:\agenthub-eval-phone-pick-20261126\project-eval-v2` 目录实跑全栈构建与测试：
  - 后端 `python -m pytest -q`：**23 passed in 0.95s（`exitCode=0`）**
  - 前端 `npm test`（Vitest）：**5 test files / 32 passed（`exitCode=0`）**
  - 前端 `npm run build`（`tsc --noEmit && vite build`）：**36 modules built in 367ms（`exitCode=0`）**

## 3. 复验中现场挖出并根治的 4 项真 Bug

1. **OpenCode `@opencode/browse` 孤儿进程 CWD 锁死 worktree（`EPERM`）**
   - 现象：`437522bc` 清理时删空了全部文件却在最外层目录报 `EPERM`，且所有进程 `CommandLine` 均不含路径或 `taskId`。
   - 根因：用 Win32 PEB 读取实锤是 `browse.exe serve`（PID `30584`）脱离父进程常驻，其 `CurrentDirectory` 仍指在 `437522bc` 上。
   - 修复：`src/lib/adapter/process-tree.ts` 新增 x64 Windows PEB `CurrentDirectory` 扫描（`findWindowsProcessesByCwd`），重启后自动精准终止 PID `30584` 并将 `437522bc` 恢复为 `clean`；补充真实子进程回归测试到 `tests/u14-cleanup.test.ts`。
2. **`resetUpstreamForVerificationFailure` 遇 `cleanup_pending` 中途退出留下半套状态**
   - 修复：`src/lib/execution/u14-pipeline.ts` 遇到某任务 `cleanup_pending` 时记录 `cleanup` trace 并加入 `cleanupDeferredTaskIds`，继续完成其余选中任务与 `verifyTask` 的一致重置，不再中途 `return false` 造成一半 `pending` 一半 `completed` 的分裂态。
3. **Codex 沙箱工作树腾退 `slotFreed: true` 卡死后续任务 Accept（`409 OPERATION_PENDING`）**
   - 根因：`src/lib/u14/actions.ts` 与 `src/lib/u14/reconcile.ts` 仅检查 `res.ok`，漏判 `res.slotFreed`，导致槽位/注册项/分支已全清的任务仍返回 `202 recoveryPending: true` 阻塞后续 Accept。
   - 修复：两处均改为 `Boolean(res.ok || res.slotFreed)`；重启后自动收尾 `074f5ffa` 并使后续 3 个 Accept 全部返回 `HTTP 200 (recoveryPending: false)`。
4. **`execution` 阶段有 `pending` 任务时「继续执行」被 LLM 误判成 `delegate`**
   - 现象：用户发送「继续执行」时 Orchestrator LLM 误输出 `delegate` 给前端工程师，绕过 U14 worktree 写入了共享目录。
   - 修复：`src/lib/services/chat-router.ts` 增加确定性守卫——`exec` 态存在 `pending` 任务且用户发送明确续跑指令时，将误判的 `delegate` 纠正为 `execute`；补回归测试到 `tests/chat-router.test.ts`。

## 4. 客观边界（如实记录）

- 本次未走到自动 `VERIFY_RESULT: PASS → phase=done`：第二轮定向修复后，`2a0ead4d`（Claude 测试工程师）在真实 `uvicorn` 联调中又发现 3 处较细的前端展示差异（`intent` 中 `budget` vs `budget_max`、`PhoneCard` 未渲染 `recommend_reason`、澄清问句重复追加）并写入 `blocked_reason`。
- 这同时暴露了一个新的协作机制边界：具备只读/受限文件范围的 E2E 任务（`2a0ead4d`）通过 `blocked_reason` 报告上游代码缺陷时，当前只触发单任务自身的 `applyCorrection`（它无权修改上游前端文件），无法像 `verify-*` 那样直接触发上游定向回退。后续演进可考虑将非空 `blocked_reason` 中明确指向其他任务的跨任务阻塞转交给定向回退或协调层处理。
