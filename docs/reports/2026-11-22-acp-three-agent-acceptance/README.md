# ACP 三助手真实验收（2026-11-22）

> 结论：**OpenCode / Claude Code / Codex 三者已通过同一 ACP v1 接法进入 AgentHub 主流程；普通/U14 混合、逐次确认、真实失败/重做、停止收尾、刷新恢复、中文+空格路径、角色改名、供应商路由、Claude 工具白名单、OpenCode 真 system prompt、安全重试均通过。**
> **Codex 任意工具白名单已按用户决定采用 C（接受差异，仅文档记录）**：Codex 侧仅是策略级提示，不作为安全边界；U14 固定输入已 3/3 PASS。
> **2026-11-25 后续**：ACP 已成为唯一接法，旧 Claude/OpenCode CLI adapter 与 `AGENTHUB_AGENT_TRANSPORT` 开关已删除；本报告保留验收时的运行配置作为历史证据。U14 后续已于 2026-11-26 默认开启。

## 1. 环境

| 项 | 值 |
|---|---|
| 分支 | `feature/acp-agent-transport` |
| ACP SDK | `@agentclientprotocol/sdk@2.9.1`（项目依赖） |
| Claude 转接 | `@agentclientprotocol/claude-agent-acp@0.109.1`，`D:\agenthub-acp` |
| Codex 转接 | `@agentclientprotocol/codex-acp@2.9.0`，`D:\agenthub-acp` |
| OpenCode | `2.4.1`（ACP v1） |
| Claude Code | `2.1.316`（`CLAUDE_CODE_EXECUTABLE` 复用已有 OAuth 登录） |
| Codex | `0.167.0-alpha.3.2`（`CODEX_PATH` 复用桌面版；bundled 0.171 未使用） |
| npm cache | `D:\opencode-cache\npm`（约 417 MB） |

原始能力探测与平台检测见 `environment.json`、`platform-detect.json`。

## 2. 普通三助手混合任务（Run 9）

- 会话：`a4fb2e8a-2e12-4b06-abe6-10729056fdc9`
- 配置：`AGENTHUB_AGENT_TRANSPORT=acp`，`AGENTHUB_U14_ISOLATION=off`，`AGENTHUB_DECISION_MODEL` 临时清空，
  `permissionMode=auto`。
- 任务与助手：

| 任务 | 助手 | 平台 | 结果 |
|---|---|---|---|
| index.html | 前端工程师 | OpenCode | completed |
| styles.css | 测试工程师 | Claude Code | completed |
| app.js | 后端工程师 | Codex | completed |
| 系统验证 | 测试工程师 | Claude Code | completed，`VERIFY_RESULT: PASS` |

- 最终 `phase=done`；`Task.cliSessionId` 分别为 `acp:v1:opencode:` / `acp:v1:claude-code:` / `acp:v1:codex:`。
- 证据：`run9-report.json`、`run9-driver.log`、`run9-server.log`。

## 3. U14 三助手混合任务（Run 11）

- 会话：`431bb4be-b1e8-48e6-b5ed-7a61d3eef2b9`
- 配置：`AGENTHUB_AGENT_TRANSPORT=acp`，`AGENTHUB_U14_ISOLATION=on`（仅测试进程），独立 workspace root，
  `permissionMode=auto`，决策快模型临时清空。
- 结果：4 个任务全部 completed；验证 `VERIFY_RESULT: PASS`；回合前 `phase=done`。
- 审查动作：

| 动作 | 结果 |
|---|---|
| Accept index.html | 200，`recoveryPending:false` |
| Reject app.js | 200，`recoveryPending:false` |
| Accept styles.css | 200，`recoveryPending:false` |
| Rollback styles.css | 200 |
| Rollback index.html | 200 |

- 目录 diff：

| 阶段 | added | removed | modified |
|---|---|---|---|
| 执行前 → 执行后 | — | — | — |
| 执行后 → Accept index | `index.html` | — | — |
| Accept index → Reject app | — | — | — |
| Reject app → Accept styles | `styles.css` | — | — |
| Accept styles → 最终回滚 | — | `index.html`、`styles.css` | — |
| 最终 vs 执行前 | — | — | — |

- 这次还修复了一个真实 U14 清理缺口：拒绝 app 时，验证任务留下“已注销但目录仍存在”的孤儿 worktree，
  旧 `removeWorktreeAndBranch` 只调 `removeTaskWorktree`，会报 `recoveryPending` 并阻塞后续 Accept。
  现在复用 `removeTaskWorktreeStrict`（目录 + Git 注册项 + branch 三段检查，孤儿目录可删）。
- 证据：`run11-report.json`、`run11-driver.log`、`run11-server.log`、
  `run11-snapshot-before.json`、`run11-snapshot-after-execution.json`、`run11-snapshot-after-accept-index.json`、
  `run11-snapshot-after-reject-app.json`、`run11-snapshot-after-accept-styles.json`、`run11-snapshot-after-rollback.json`。

## 4. 私聊确认 / 拒绝 / 停止（Run 12）

统一用 `permissionMode=default` + 私聊 + “创建 `permission-ok.txt`”：

| 助手 | 行为 | permission_request | 文件 | 结论 |
|---|---|---|---|---|
| Claude Code | 允许一次 | 1 次 | 存在，内容 `hello` | ✅ API 审批链路通过 |
| Claude Code | 拒绝 | 1 次 | 不存在 | ✅ 拒绝后不写文件 |
| Claude Code | 等待确认时 stop | 1 次 | 不存在 | ⚠️ stop 返回 202 `unconfirmed`（进程随后退出），沿用现有“未确认不报成功”语义 |
| OpenCode | 允许 | **0 次** | 存在 | ⚠️ 默认 build 模式直接写，未提供逐次确认 |
| Codex | 允许 | **0 次** | 存在 | ⚠️ `workspace-write` 内写入直接执行，未提供逐次确认 |

- Claude 的 `permission_request` 通过现有 `POST /api/sessions/[id]/permission` 返回 200；
  `permission_cancel` 在 stop 时清理卡片。
- 证据：`result-*.json`、`driver-*.log`、`run12-server.log`。

## 5. 决策与恢复

- 决策快模型（`.env.local` 的 `AGENTHUB_DECISION_MODEL`）**临时移走**后，Orchestrator 决策改走
  `executeSingleAgent` → ACP；Run 9/11 的 PM 确认、架构拆解、执行均正常，证明不是旧 CLI 旁路。
- 批次恢复标识：`executeTaskBatch` 现在按任务传 `Task.cliSessionId`；新增
  `tests/acp-batch-wiring.test.ts` 守卫，避免同一 agent 多任务时拿到别的任务 session。
- 角色/平台变更仍走 `invalidateAgentCliSessions`；redo/纠偏仍走 `invalidateCliSession`。

## 6. 复核后修复（2026-11-23）

独立复核、二次与三次复核指出的问题已修：

1. **群聊讨论入口缺工作目录**
   - `runDiscussion` 现在接收并传递 `workDir`；`runMultiAgentDiscussion` / `handleMentionAllDiscussion` /
     `decision=discuss` 都把会话工作目录传下去；未传时回退 `tmpdir()/agenthub-discussion`。
   - 同时补上 `buildDiscussionPrompt` 的 `topic`：此前讨论 prompt 根本没带本轮议题，Agent 会反问“讨论什么”。
   - 真实 discussion 复跑：OpenCode + Codex 已参与；Claude 因本机 tokenrhythm 余额 402 被跳过，
     不再是“三个都跳过”的工作目录错误。
2. **半截回答被当成功**
   - ACP `stopReason` 只有 `end_turn` 算完成；`max_tokens` / `max_turn_requests` / `refusal` 抛错，
     现有执行流程把任务标 failed，部分文本不会写入 completed 结果。
   - fake agent 回归：`max_tokens` 明确失败，且不产生 `completed:` status。
3. **未确认的停止记录丢失**
   - `unregisterExternal` 在 `terminationUnconfirmed` / `terminationInFlight` 时拒绝删除；
     `AcpAdapter.close()` 发现未确认时保留 registry entry，二次 stop 仍能查到并重试进程树确认。
   - 新增 `tests/acp-process-registry.test.ts` 守卫；2026-11-24 真实 Claude 停止已复跑：
     首次停止 `total=1 / exited=1 / unconfirmed=[]`，二次停止 `total=0`，PID 已退出；
     unconfirmed 保留路径仍由单测（模拟 taskkill 失败）覆盖。
4. **私聊 review 缺工作目录**
   - `reviewResult` 从 session 读取 `projectDir`，缺失时回退 `tmpdir()/agenthub-analysis`；
     避免私聊 ACP 在 monitoring 阶段报 `ACP 工作目录不存在：(empty)`。
5. **已取消会话仍会 spawn 未登记进程（二次复核追加）**
   - `AcpAdapter.connect()` 在 spawn 前检查会话取消状态：已取消直接抛 `SessionCancelledError`，不创建进程。
   - spawn 后的登记/握手统一收尾：登记成功由 registry 终止进程树；登记前因取消竞态抛错时，
     适配器直接 `taskkill /T` 终止原始子进程，避免出现 Stop 查不到的孤儿。
   - 回归：`rejects a cancelled chat session before spawning any agent process`（marker 证明未 spawn）、
     `terminates a spawned child when registration rejects in the cancel race`（fake agent 忽略 stdin EOF + PID 存活检查）。
     两条都做过反向验证：移除对应修复后用例失败。（三次复核发现兜底命令失败路径仍未确认，见下条。）
6. **兜底终止命令失败仍会留下进程（三次复核追加）**
   - 未登记子进程不再 fire-and-forget：先收养为 registry external entry，再走与 Stop 相同的 `terminateEntry`
     （Windows 检查 `taskkill` 退出码，1s 优雅 + 2s 强制）。
   - 终止无法确认时 entry 保留为 `terminationUnconfirmed`，Stop 的 `cancelByOwnerSession` 能查到并重试；
     确认成功后才清除 entry，不再出现“子进程还活着、Stop 查到零个进程”。
   - 回归：`keeps the adopted child discoverable when the fallback kill cannot be confirmed`
     （模拟 taskkill 返回失败 → Stop `total=1/unconfirmed=1`；恢复后重试确认并清除）。
     同样做过反向验证：跳过收养后用例失败（`total=0`）。

复核后全量：**191 files / 1845 passed / 5 skipped**；build ✓；docs:check 通过。ACP/U14 仍默认 off。

## 7. 未完成 / 阻塞项

| 项 | 状态 |
|---|---|
| 真实失败（进程提前退出）与重做 | ✅ 2026-11-24 三家真实杀掉 ACP 子进程 → failed → redo 200 → completed；详见 §9 |
| 中文 + 空格路径 | ✅ 2026-11-25 三家在中文+空格项目目录创建中文文件名，内容正确；详见 §12 |
| 角色改名后下一轮 | ✅ 2026-11-25 三家通过真实 Agent PUT 路由改名并失效旧会话，下一轮使用新名字；详见 §12 |
| 关闭页面后恢复查看 | ✅ 2026-11-24 重新打开并选择会话可恢复失败事件、完成结果与任务卡；选中态不自动恢复；详见 §9 |
| OpenCode / Codex 逐次写入确认 | ✅ 2026-11-24 机制与真实探针通过；详见 §8 |
| 工具白名单三家等价 | ⚠️ 已接受差异（2026-11-25 方案 C）：Claude/OpenCode 精确；Codex 任意内置工具子集不等价（`apply_patch` 无法彻底关闭，Read/搜索依赖 shell），`Agent.tools` 对 Codex 仅是策略提示，不作为安全边界 |
| U14 连续三次 | ✅ Run11 / Run24 / Run25 三次固定输入混合任务均 `VERIFY_RESULT: PASS`，五次审查动作全 200，最终 baseline；详见 §12 |

## 8. 逐次确认补测（2026-11-24）

目标：`default` 模式下，OpenCode / Codex 的写入必须逐次经 `permission_request` 批准，不能直接写工作区。

| 助手 | 机制 | 真实探针结果 |
|---|---|---|
| OpenCode 2.4.1 | `OPENCODE_CONFIG_CONTENT` 注入共享权限模型（default：read allow，edit/bash ask，未授权工具 deny）；inline config 优先于项目 `opencode.json` | ✅ 1 次 `permission_request`；允许后 `probe.txt` 才写入 |
| Codex 0.167 | 默认模式从 `workspace-write` 改为 `read-only`；编辑/命令前询问，允许后仍可写 | ✅ 1 次 `permission_request`；允许后 `probe.txt` 才写入 |
| Claude 2.1.316 | `default` 模式原有 permission request | 沿用 2026-11-22 允许/拒绝实测；本机 tokenrhythm 402，未复跑 |

证据：[`run14-opencode-permission.log`](run14-opencode-permission.log) · [`run14-codex-permission.log`](run14-codex-permission.log)

未覆盖：Codex 逐工具白名单（ACP v1 无统一字段）；2026-11-25 用户已按方案 C 接受为产品差异，不再作为本次阻塞项。Claude 本轮未复跑。

## 9. 停止 / 失败后重做 / 刷新恢复（2026-11-24）

### 9.1 Claude 真实停止

权限请求挂起时调用 `cancelByOwnerSession`：

- 第一次：`{total:1, exited:1, unconfirmed:[]}`，子进程 PID 退出；
- 第二次：`{total:0, exited:0, unconfirmed:[]}`；
- 证据：[`run15-claude-stop.log`](run15-claude-stop.log)。

未确认保留路径（taskkill 失败）仍由单元回归 `keeps the adopted child discoverable when the fallback kill cannot be confirmed` 覆盖，本轮真实环境未复现 unconfirmed。

### 9.2 真实进程退出 → redo（三家）

临时 DB + 项目，每个平台一个任务。任务开始后直接 `taskkill /T /F` 杀掉 ACP 子进程，制造真实进程提前退出；随后调用真实 redo 路由：

| 平台 | 失败记录 | redo | 文件 |
|---|---|---|---|
| OpenCode | `ACP 进程退出 code=1`，`failed`，文件不存在 | HTTP 200 → `completed` | `hello-opencode` |
| Codex | `ACP 进程退出 code=1`，`failed`，文件不存在 | HTTP 200 → `completed` | `hello-codex` |
| Claude Code | `ACP 进程退出 code=1`，`failed`，文件不存在 | HTTP 200 → `completed` | `hello-claude-code` |

证据：[`run15-failure-redo-opencode.json`](run15-failure-redo-opencode.json) ·
[`run15-failure-redo-codex.json`](run15-failure-redo-codex.json) ·
[`run15-failure-redo-claude-code.json`](run15-failure-redo-claude-code.json)

### 9.3 刷新恢复

关闭页面后重新打开 `/chat` 并重新选择会话：失败系统事件、完成结果、任务卡均恢复。
注意：刷新后不会自动恢复上次选中的会话，需要重新点击；数据本身完整。

证据：[`run15-refresh.png`](run15-refresh.png)

## 10. 复现

```powershell
# 环境
$env:AGENTHUB_AGENT_TRANSPORT='acp'
$env:AGENTHUB_ACP_HOME='D:\agenthub-acp'
$env:AGENTHUB_DECISION_MODEL=''   # 并临时移走 .env.local 的同名配置
$env:AGENTHUB_U14_ISOLATION='off' # U14 验收时临时 on

# 项目
npm run build
npm start -- -p 3100 -H 127.0.0.1
```

测试库与项目目录均为临时目录；证据见本目录文件。

## 11. 等价化补强（2026-11-25）

| 项 | 实现 | 验证 |
|---|---|---|
| Claude 供应商路由 | `_meta.claudeCode.options.settings.env`，不再被用户 settings 覆盖 | ✅ 本地 HTTP 探针命中 1 次 |
| Claude 工具白名单 | `_meta.claudeCode.options.tools` / `disallowedTools` | ✅ `allowedTools=['Read']` 时写文件任务未落盘、未发 permission request |
| Claude 项目指令隔离 | `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` | ✅ 单测断言写入 settings.env |
| OpenCode 供应商路由 | inline provider 配置 + provider-resolved model | ✅ 本地 HTTP 探针命中 3 次 |
| OpenCode 真 system prompt | inline primary agent `system/default_agent` + session 创建/恢复后 `set_mode` | ✅ fake agent 回归断言 `MODE:agenthub`；真实模型调用因免费额度耗尽未复跑 |
| Codex 常见工具策略 | `CODEX_CONFIG` 关闭 shell/web；Read/搜索保留 shell | ✅ 纯函数回归；任意内置工具子集为已知差异，用户已按 C 接受 |
| 后台 default 权限 | 无交互 `permissionMode` 时 ask 自动拒绝 | ✅ fake agent 回归，不再挂起 |
| 安全重试 | initialize / session/new / prompt 在 tool call 前最多重试 2 次；出现 tool call 后不重放 | ✅ 三条回归：握手重试、session 重试、prompt 重试；tool call 后不重试 |

证据：[`run16-claude-parity.log`](run16-claude-parity.log) · [`run16-opencode-parity.log`](run16-opencode-parity.log)

本轮全量：**191 files / 1858 passed / 5 skipped**；build ✓；改动文件 ESLint 0 error。ACP/U14 仍默认 off。

## 12. 中文路径 / 角色改名 / U14 三次（2026-11-25）

### 12.1 中文 + 空格路径

临时项目目录含中文与空格，文件名也是中文：

| 平台 | 结果 |
|---|---|
| OpenCode（`opencode-go/hungerg-free`） | ✅ `你好-opencode.txt`，内容 `你好-opencode` |
| Codex | ✅ `你好-codex.txt`，内容 `你好-codex` |
| Claude Code | ✅ `你好-claude-code.txt`，内容 `你好-claude-code` |

### 12.2 角色改名

通过真实 `PUT /api/agents/[id]` 改名并更新 systemPrompt，验证旧 CLI session 被失效、下一轮使用新身份：

| 平台 | 改名后结果 |
|---|---|
| OpenCode | ✅ `前端工程师-改名后` |
| Codex | ✅ `后端工程师-改名后` |
| Claude Code | ✅ `架构师-改名后` |

### 12.3 U14 固定输入三次

| Run | 系统验证 | Accept / Reject / Accept / Rollback / Rollback | 最终 baseline |
|---|---|---|---|
| Run11 | `VERIFY_RESULT: PASS` | 全部 200 | ✅ |
| Run24 | `VERIFY_RESULT: PASS` | 全部 200 | ✅ |
| Run25 | `VERIFY_RESULT: PASS` | 全部 200 | ✅ |

Run21/22/23 复现并修复了两个真实清理缺口：

1. `removeWorktreeAndBranch()` 首次删除失败后留下粘滞 `removed=false`，严格清理成功也未恢复 true；
2. 验证任务启动的 mempalace/Playwright 后台进程脱离 ACP 父树后仍持有 worktree，导致删除失败。

修复：严格清理结果作为权威；U14 删除前按 worktree 路径/task ID 清理残留进程；ACP close 在根进程退出后继续清理 Windows 后代进程。

### 12.4 三助手讨论

2026-11-25 使用 OpenCode HungerG Free / Codex / Claude 各发言一轮，`errors=[]`、`allAgents=true`，不再有 402 跳过。
证据：[`run26-discussion-report.json`](run26-discussion-report.json)

其他证据：[`run20-cn-space-opencode.json`](run20-cn-space-opencode.json) ·
[`run19-role-rename-claude.log`](run19-role-rename-claude.log) ·
[`run19-role-rename-codex.log`](run19-role-rename-codex.log) ·
[`run19-role-rename-opencode.json`](run19-role-rename-opencode.json) ·
[`run24-u14-report.json`](run24-u14-report.json) ·
[`run25-u14-report.json`](run25-u14-report.json)

本轮全量：**194 files / 1862 passed / 5 skipped**；build ✓；改动文件 ESLint 0 error。ACP/U14 仍默认 off。
