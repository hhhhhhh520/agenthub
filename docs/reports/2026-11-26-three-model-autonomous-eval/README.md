# 三模型自主复刻评测（2026-11-26）

> 结论：**失败在编排与恢复层，没有进入编码阶段。** Claude 架构师方案质量高，但计划解析回退丢失后端与 Codex，产品经理无写权限却被标记完成，架构师纠偏清理遇 `EPERM`，后续任务全部堵住。
>
> 本报告是当前 AgentHub“复杂任务自主完成能力”的真实基线，不代表 ACP/U14 主链路回归失败。评测运行于 `feature/acp-agent-transport` @ `22f3f1d`，未修改仓库代码。

## 1. 评测设置

- 目标：从零实现“手机选购助手”核心功能，FastAPI + SQLite + React/Vite
- 需求文件：`EVAL_SPEC.md`（只给功能，不给原项目代码）
- 项目目录：`D:\agenthub-eval-phone-pick-20261126\project`
- 独立评测 DB：`D:\agenthub-eval-phone-pick-20261126\agenthub.db`
- U14：默认开启
- 权限：`auto`

| 角色 | 平台 | 模型 |
|---|---|---|
| Orchestrator / 产品经理 / 前端 | OpenCode | `opencode-go/hungerg-free` |
| 架构师 / 测试 | Claude Code | 本地 CC-Switch 默认（DeepSeek v4.1flash 映射） |
| 后端 | Codex | `gpt-6-luna` |

## 2. 结果

| 指标 | 结果 |
|---|---|
| 任务总数 | 11 |
| completed | 1（产品经理，`docs/requirements.md` 实际不存在） |
| failed | 1（架构师） |
| pending | 9 |
| 业务代码 | 0 |
| 后端/前端测试 | 未运行 |
| Codex 调用 | 0 次 |
| U14 worktree | 已创建 |
| 清理 | 失败，task 级 `mempalace` 残留进程持有目录 |
| 人工介入 | 需要回复“确认执行”批准计划 |

## 3. 关键失败链

1. 首次请求包含“创建可运行代码 + 助手”，命中 `isCreateAgentIntent`，误建角色，未执行项目。
2. 第二次请求进入对齐，Claude 架构师给出完整 FastAPI + React 方案。
3. `parseJSON` 解析架构师输出失败，回退 `decomposeTasks(originalRequest, 角色列表)`，丢失规格文件与详细架构，生成前端-only 计划。
4. 产品经理只有读权限，却被分配写 `docs/requirements.md`；它明确报告“无写权限、文件未生成”，任务仍 `completed`。
5. 架构师任务缺少末尾 JSON 结构，触发 schema 纠偏。
6. 纠偏调用 `removeTaskWorktreeStrict()`，该路径未先回收 task 级后台进程；`mempalace` 持有 worktree，删除返回 `EPERM`。
7. 架构师任务被标 `failed`，9 个下游任务保持 `pending`，系统验证未执行。

## 4. 根因

### 4.1 没有权威任务契约

需求、能力、交付物、验收命令、资源边界分散在 prompt、`declaredFiles`、`outputSchema` 和 trace 中，没有一份跨阶段强制的 `TaskContract`。

### 4.2 阶段转换有损

架构师自由文本 → JSON 任务解析失败后，回退路径只拿到原始用户消息和角色名，规格文件内容与架构方案被丢弃。系统允许“计划降级”，而不是 fail-closed。

### 4.3 完成语义没有证明

当前先写 `completed` 再跑质量门；空 diff 时 S1 又主动跳过，导致“没写文件 + valid JSON”的产品经理任务被标记完成。

### 4.4 资源所有权不完整

`terminateProcessesForTask()` 只在 Accept/Reject/Rollback 路径调用；纠偏、redo、reconcile 直接调用严格删除，绕过进程回收。worktree 隔离没有进程 containment。

### 4.5 能力调度缺失

规划器只看到角色名/专长，看不到 `allowedTools`；派发前不校验“任务所需工具 ⊆ Agent 能力”。

## 5. 证据

- [`full-report.md`](full-report.md) — 完整评测报告
- [`agents-config.json`](agents-config.json) — 三家模型配置
- [`final-state-summary.json`](final-state-summary.json) — 最终任务状态与结果摘要
- [`residual-processes.txt`](residual-processes.txt) — `EPERM` 残留进程命令行
- [`ui-architect-thinking.png`](ui-architect-thinking.png) — Claude 架构师思考过程截图
- 原始完整日志保留在 `D:\agenthub-eval-phone-pick-20261126\logs\`（`chat2-*`、`chat3-*`、`server.out.log`、`final-state-after-exec.json`）

## 6. 修复方向

设计提案见 [`docs/design/task-execution-contract.md`](../../design/task-execution-contract.md)：

1. **TaskContract** + Plan Compiler：计划先编译、后校验，不再有损回退。
2. **Proof of Done**：文件存在、diff、schema、验收命令、`blocked_reason` 全过才 completed。
3. **Resource Ownership**：统一清理入口，先回收进程再删 worktree；失败进入可重试的 `cleanup_pending`。

## 7. 当前能力判断

- 中等复杂度、有人监督的任务：可用。
- 大型复杂项目自主完成：**尚未证明**。
- Codex `gpt-6-luna`：配置正确，但本次未获得任务，编码能力未评测。
