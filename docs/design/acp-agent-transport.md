# ACP 三助手统一接入（OpenCode / Claude Code / Codex）

> 状态：**实验接法，默认关闭；三个助手已接通。普通/U14 混合、逐次确认、失败重做、停止、恢复、中文路径、角色改名、讨论、供应商路由、Claude/OpenCode 工具限制均已验收；Codex 任意工具白名单按用户决定采用 C（接受差异，仅文档记录）**。`AGENTHUB_AGENT_TRANSPORT=acp` 才启用。旧 Claude Code / OpenCode 接法保留；U14 继续默认关闭。
>
> 验收证据：[`docs/reports/2026-11-22-acp-three-agent-acceptance`](../reports/2026-11-22-acp-three-agent-acceptance/README.md)

## 1. 目标与开关

- 一个服务端开关：`AGENTHUB_AGENT_TRANSPORT=acp`。不设置/其他值 = 旧 CLI 接法。
- 平台值继续使用 `claude-code` / `opencode`，新增 `codex`；`Agent.platform` 仍为字符串，无 schema 变更。
- AgentHub **启动时不会下载任何东西**：
  - `@agentclientprotocol/sdk@2.9.1` 是项目依赖；
  - 两个转接包安装在 `AGENTHUB_ACP_HOME`（默认 `D:\agenthub-acp`）；
  - 复用本机 `claude.exe`（`CLAUDE_CODE_EXECUTABLE`）与 `codex.exe`（`CODEX_PATH`）。
- 关闭开关时，`codex` 明确报“目前只有 ACP 接法”，不会回落 Claude。

## 2. 进程与协议生命周期

一套 `AcpAdapter`（`src/lib/adapter/acp-adapter.ts`）覆盖三家，差异集中在
`src/lib/adapter/acp-agents.ts`：

1. `connect()`：解析启动命令/环境 → spawn → **先注册**到 `ProcessRegistry` → 建立 ACP v1 连接 → `initialize`。
2. `send()`：首次发送时创建/恢复会话（需要 `task.systemPrompt`）→ `session/prompt` → 把 `session/update` 转成 `StreamChunk` → 结束后 `session/close`。
3. 每个连接只有一处读取 stdout（SDK 的 NDJSON 流）；stderr 只进诊断缓冲，不混入结果。
4. 进程归属从 spawn 起就是 `chatSessionId`，因此握手/等待确认阶段也能被 stop/delete 终止。

### 恢复标识

`Task.cliSessionId` / `SessionMember.cliSessionId` 继续复用，不新增字段。ACP 值格式：

```
acp:v1:<platform>:<sha256(platform + cwd)[0:16]>:<acp sessionId>
```

- 平台或工作目录变化 → 新会话；
- 旧 Claude/OpenCode 标识原样保留，ACP 不消费；
- 旧接法通过 `normalizeLegacySessionId()` 忽略 `acp:` 前缀，避免把 ACP id 传给 CLI；
- redo/纠偏/角色或平台变更继续走 `invalidateCliSession` 统一入口。

批量任务由 `ScheduledTask.sessionId` 按任务传入 `connect()`；修复了旧批次只传 agent 级
sessionId、任务级恢复标识丢失的问题。

## 3. 能力矩阵（实测）

| 能力 | OpenCode 2.4.1 | Claude Agent ACP 0.109.1 + Claude 2.1.316 | Codex ACP 2.9.0 + codex 0.167 |
|---|---|---|---|
| ACP v1 | ✅ | ✅ | ✅ |
| `session/load` | ✅ | ✅ | ✅ |
| `session/resume` | ✅ | ✅ | ✅ |
| `systemPrompt` | ✅ inline primary agent `system`（非 ACP 标准字段） | ✅ append + override | ✅ append |
| 按 agent 供应商路由 | ✅ inline provider 配置 | ✅ `_meta.claudeCode.options.settings.env` | `CODEX_API_KEY` / `CODEX_CONFIG` |
| 模型选择 | `model` config option | `model` config option | `model` config option |
| 模式 | `mode`（primary agents） | `default` / `acceptEdits` / … | `read-only` / `workspace-write` / `agent` / full |
| 逐次文件确认 | ✅ `OPENCODE_CONFIG_CONTENT` 注入 permission ask（default） | ✅ Write 会发 permission request | ✅ 默认 `read-only`，编辑/命令前询问；`auto` 为 `agent` |
| MCP stdio | ✅ | ✅ | ✅ |
| 插件尾注 | — | 会追加 `Notice:`，适配器已过滤出结果 | — |

系统提示策略：Claude/Codex 用 ACP 标准 `systemPrompt.append`；OpenCode 用 inline primary agent 的
`system` + `default_agent`，并在 session 创建/恢复后 `session/set_mode` 选回该 agent，不再降级为用户消息前缀。

## 4. 权限与停止

- ACP 权限请求 → 生成稳定 `requestId` → 复用现有 `permission_request` / `permission_cancel` 事件和
  `POST /api/sessions/[id]/permission`。
- 用户“允许一次”映射 `allow_once`；“拒绝”映射 `reject_once`。没有 once 选项时取消并显式报错，
  绝不自动选择 `allow_always`。
- 自动模式（`permissionMode=auto`）只自动选择 `allow_once`，不会升级为 always。
- 未显式传 `permissionMode` 的后台/结构化调用没有权限 UI，ask 自动拒绝，避免挂起。
- Claude 内置工具白名单走 `_meta.claudeCode.options.tools` / `disallowedTools`；OpenCode 走 inline permission；
  Codex 用 `CODEX_CONFIG` 关闭 shell/web 等常见工具，Read/搜索仍保留 shell。
- `ProcessRegistry` 新增外部 entry：`cancelByOwnerSession` / `gracefulKillEntry` 先调用
  `session/cancel`，再按现有 5s+5s 终止与 `unconfirmed` 语义处理；等待确认时的请求会被取消并清卡片。
- `AcpAdapter.connect()` 在 spawn 前用 `throwIfSessionCancelled` fail-fast；spawn 后登记/握手失败统一收尾：
  已登记由 registry 终止进程树；登记前被取消则收养为 external entry 后终止，检查 Windows `taskkill` 退出码，
  无法确认时保留 `unconfirmed` 供 Stop 重试，避免孤儿或假报零进程。
- 浏览器断开仍只停止推流，后台执行继续（沿用现有 chat SSE 语义）。

## 5. 失败语义

- 启动/握手、session/new、prompt 阶段若在**任何 tool call 之前**崩溃，最多重试 2 次；重连后 resume 同一 ACP session。
- 已出现 tool call / permission request 后不自动重放，避免重复写文件或执行命令，直接交给任务级 redo。
- 2026-11-24 三家真实进程退出（taskkill 子进程）+ redo 已通过；失败任务不会把半截内容写成 completed。
- 空响应仍由 `EMPTY_RESPONSE` 兜底；
- Claude 插件尾注 `Notice:` 被映射为 status，不写入任务结果，避免污染 `VERIFY_RESULT` 最后一行。

## 6. MCP / 工作目录

- `buildMCPConfig()` 保留；`toAcpMcpServers()` 转成 ACP 数组，env 从对象转 `{name,value}[]`。
- ACP 要求 stdio command 为绝对路径；Windows `.cmd` shim 用绝对 `cmd.exe` 包装。
- `next start` 没有编译 `src/mcp-server` 时，`buildMCPConfig()` 回退 `npx tsx`（与 dev 一致），
  避免 ACP 会话等待不存在的 JS MCP server。
- 普通执行使用 `projectDir`；U14 使用 `workDirByTaskId` 的 task worktree；结构化决策继续使用
  `tmpdir()/agenthub-analysis`（适配器会按需创建）。

## 7. 回滚

- 不设置 `AGENTHUB_AGENT_TRANSPORT=acp`：现有 Claude/OpenCode 接法完全不变；Codex 明确不可用。
- 已写入的 `acp:` 恢复标识会被旧接法忽略，不会传给 CLI。
- 不需要 Prisma migration；没有新增 `Agent.platform` 枚举约束。
- 两个转接包在项目外，删除 `D:\agenthub-acp` 即可撤回外部程序，不影响项目构建。

## 8. 已知差异 / 未完成

- **已接受差异（2026-11-25，方案 C）**：Codex 没有 ACP 字段表达任意内置工具白名单。`CODEX_CONFIG` 只能强制 shell/web 开关；`apply_patch` 无法彻底关闭，Read/搜索依赖 shell。因此 `Agent.tools` 对 Codex 只是策略级提示，**不是安全边界**；不 fail-closed，也不做受管 MCP 工具层。需要严格工具限制时选 Claude 或 OpenCode。中文+空格路径、角色改名、U14 连续三次均已通过。
- 讨论入口：`runDiscussion` 必须带 workDir（ACP cwd）；讨论 prompt 已带 topic。2026-11-25 三助手真实讨论通过，无跳过。
- 截断：只有 `end_turn` 算成功；`max_tokens` / `max_turn_requests` / `refusal` 失败，半截内容不落 completed。
- 停止：未确认终止保留 registry entry，二次 stop 可重试；真实 Claude 首次确认退出、二次 `total=0`，unconfirmed 路径由单测覆盖。
- OpenCode ACP：inline primary agent 提供真 system prompt；inline provider 提供按 agent 供应商路由；permission 控制逐次确认。
- Claude ACP：`_meta.claudeCode.options.settings` 提供供应商路由与 MDS 隔离，`tools` / `disallowedTools` 提供内置工具白名单。
- Codex ACP：default 映射 `read-only`（编辑/命令前询问，允许后仍可写）；`auto` 映射 `agent`。
  常见 shell/web 工具可用 `CODEX_CONFIG` 关闭；任意内置工具子集不等价（`apply_patch` 无法彻底关闭，Read/搜索依赖 shell）。按方案 C，此差异已接受为产品限制：不要在 UI/文档宣称 Codex 工具白名单被强制执行，也不要为此加 fail-closed。
- 真实失败/重做、刷新恢复、中文+空格路径、角色改名、三助手讨论、U14 三次均已通过；刷新后需重新选择会话，选中态不自动恢复。
- 不要把本接法当作安全沙箱；ACP 适配器仍是本机进程，系统提示与权限遵循各助手自身策略。
