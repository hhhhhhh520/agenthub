# AgentHub 三模型自主复刻评测报告

- 日期：2026-11-26
- AgentHub：`feature/acp-agent-transport` @ `22f3f1d`
- 目标项目：从零实现“手机选购助手”核心功能（FastAPI + SQLite + React/Vite）
- 工作区：`D:\agenthub-eval-phone-pick-20261126\project`
- 评测 DB：`D:\agenthub-eval-phone-pick-20261126\agenthub.db`
- U14：默认开启
- 权限模式：`auto`

## 一句话结论

**本次失败在编排与恢复层，没有进入编码阶段。** Claude 架构师产出的方案质量很高，但 AgentHub 在计划解析、角色权限、任务真实性校验和 worktree 清理上连续出错，导致 11 个任务中只有 1 个“名义完成”、1 个失败、9 个未执行；Codex 没有被调用。

## 模型配置

| 角色 | 平台 | 模型 |
|---|---|---|
| Orchestrator | OpenCode | `opencode-go/hungerg-free` |
| 产品经理 | OpenCode | `opencode-go/hungerg-free` |
| 架构师 | Claude Code | 本地 CC-Switch 默认路由（DeepSeek v4.1flash 映射） |
| 前端工程师 | OpenCode | `opencode-go/hungerg-free` |
| 后端工程师 | Codex | `gpt-6-luna` |
| 测试工程师 | Claude Code | 本地 CC-Switch 默认路由（DeepSeek v4.1flash 映射） |

## 时间线

1. **第一次请求被误路由**：提示词包含“创建可运行代码”和“助手”，命中 `isCreateAgentIntent`，系统新增了一个“手机选购助手开发专家”，没有执行项目。误建角色已删除。
2. **第二次请求进入对齐**：Claude 架构师读取 `EVAL_SPEC.md`，产出非常详细的技术栈、接口、规则引擎、前端契约和任务拆分。
3. **计划解析失败**：系统提示“任务拆解格式异常，正在重新生成”，随后回退生成了一份前端-only 计划，丢失 FastAPI 后端和 Codex 任务。
4. **人工批准**：系统要求回复“确认执行”；说明当前流程不是完全自主。
5. **执行阶段**：U14 成功创建会话级 worktree 和 task worktree。
6. **产品经理任务**：只有 `Read/Glob/Grep`，却被分配写 `docs/requirements.md`。Agent 明确报告“无写权限、文件未生成”，但任务仍被标记 `completed`。
7. **架构师任务**：再次产出高质量架构文本，但缺少声明的末尾 JSON 结构，触发 schema 纠偏。
8. **纠偏清理失败**：删除旧 task worktree 时返回 `EPERM`。现场发现 task 级 `mempalace mine` 残留进程仍持有该目录。
9. **执行中止**：架构师任务被标记 `failed`，其余 9 个任务保持 `pending`，系统验证未执行。

## 最终结果

| 指标 | 结果 |
|---|---|
| 任务总数 | 11 |
| completed | 1（产品经理，但 `docs/requirements.md` 实际不存在） |
| failed | 1（架构师） |
| pending | 9 |
| 生成业务代码 | 0 |
| 运行后端测试 | 否 |
| 运行前端测试/构建 | 否 |
| Codex 实际调用 | 否 |
| 真实项目目录变化 | 只有预先写入的 `EVAL_SPEC.md` |
| U14 worktree | 已创建 |
| 清理 | 失败，需人工终止 task 级 mempalace 进程 |

## 关键发现

### P0：计划解析回退会丢失需求

架构师已经在频道给出完整的 FastAPI + React 方案，但系统解析结构化任务失败后，回退计划变成纯前端 React，完全没有后端和 Codex。**这不是模型能力问题，是编排器没有验证“任务集合是否覆盖需求”。**

### P0：残留进程导致 worktree 清理失败

现场进程：

```text
python.exe -m mempalace mine ...tasks/6e36a35d-3a08-4b1b-b16d-d24d3a1024d7...
python.exe -m mempalace mine ...tasks/6e36a35d-3a08-4b1b-b16d-d24d3a1024d7...
```

清理逻辑没有识别这种路径编码/后台进程，导致 `EPERM`。Run24/25 修过同类问题，但本次说明覆盖仍不完整。

### P1：任务完成没有校验 declared_files

产品经理结果里明确写着：

> `docs/requirements.md` 仍不存在。  
> `blocked_reason`: 当前会话无文件写入工具且 shell 权限被拒绝。

但任务状态仍是 `completed`。**输出 schema 通过不等于任务真实完成。**

### P1：角色工具与任务不匹配

产品经理只有读权限，却被分配文档写入任务；架构师也只有读权限，却被分配 `docs/architecture.md`。系统没有在派发前检查工具能力。

### P1：纠偏把“内容不合格”和“清理失败”耦合在一起

架构师内容需要纠偏是合理的，但旧 worktree 清理失败后，任务直接变 `failed`，没有进入可恢复的重试状态。清理问题不应该吞掉内容纠偏机会。

### P2：意图启发式误判

“创建可运行代码 + 助手”被识别为“创建 Agent”。这是当前 `isCreateAgentIntent` 的明确边界问题。

## 做得好的部分

- Claude 架构师的需求理解、接口设计、规则引擎和任务拆分质量很高，明显不是套模板。
- U14 默认开启后，会话级和任务级 worktree 都实际创建了。
- OpenCode 产品经理能读取规格、使用 MCP、识别自己没有写权限并如实汇报。
- 流式事件、任务状态、纠偏提示和错误传播链路都工作。
- 三家模型配置均正确，Codex 只是没有获得任务。

## 主观评分

| 维度 | 分数 | 说明 |
|---|---:|---|
| 需求理解与架构质量 | 8/10 | Claude 方案详细、可执行 |
| 编排忠实度 | 3/10 | 回退计划丢失后端与 Codex |
| 任务真实性校验 | 2/10 | 无文件也标记 completed |
| 执行完成度 | 0/10 | 没有进入编码 |
| 失败恢复 | 1/10 | 残留进程导致清理失败，后续任务全堵 |
| 自主性 | 2/10 | 需要人工批准，且无法自行突破当前阻塞 |
| 模型覆盖 | 2/3 | OpenCode、Claude 已用；Codex 未用 |

## 修复优先级

1. **计划覆盖校验**：回退计划必须检查技术栈、后端/前端、角色和验收命令是否覆盖 `EVAL_SPEC.md`；不满足就拒绝执行，不能静默降级。
2. **派发前能力校验**：任务需要 Write/Edit/Bash 时，不能分配给只读角色。
3. **完成语义校验**：`declared_files` 中必须存在的文件要实际检查；`blocked_reason` 非空不能 completed。
4. **清理覆盖 mempalace/Playwright 等后台进程**：按 task ID、worktree 路径和 Claude project 编码路径三重匹配；删除失败后重试扫描。
5. **解耦纠偏与清理**：内容纠偏失败不应因清理 EPERM 直接终止整条依赖链。
6. **降低意图误判**：把“创建 Agent”路由改成更严格的显式模式，例如“创建智能体/新建 Agent”才触发。
7. **可选自主批准模式**：评测场景可显式开启自动批准计划，但必须保留预算、停止和审计。

## 证据文件

- `logs/agents-config.json` — 三家模型配置
- `logs/session.json` — 会话与项目目录
- `logs/chat2-client.log` / `logs/chat2-sse.log` — 架构师详细方案与计划解析失败
- `logs/chat3-client.log` / `logs/chat3-sse.log` — 执行、PM 阻塞、架构师失败、EPERM
- `logs/final-state-after-exec.json` — 最终任务/消息状态
- `logs/ui-architect-thinking.png` — Claude 架构师思考过程截图
- `logs/server.out.log` — 请求耗时与路由日志

## 最终判断

这次不是“AgentHub 不会做这个项目”，而是**它有一个不错的架构大脑，但执行系统的任务派发、完成判定和清理恢复还不够可靠**。当前最值得修的不是模型或 prompt，而是编排器的计划校验、任务能力匹配、文件落盘校验和 worktree 残留进程清理。
