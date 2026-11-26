# AgentHub — 多 Agent 协作平台

IM 风格的多 Agent 协作平台，Orchestrator 驱动任务拆解，统一适配器层，SSE 流式输出。

编码准则见全局 `~/.claude/CLAUDE.md`（Think Before Coding / Simplicity First / Surgical Changes / Goal-Driven Execution）。

## 技术栈

Next.js 16 (App Router) · TypeScript · TailwindCSS 4 · shadcn/ui · Prisma 7 + SQLite · Monaco Editor · Claude Code CLI

## 项目结构

```
src/
├── app/
│   ├── (dashboard)/           # 路由组（不影响 URL），带侧栏 layout
│   │   ├── layout.tsx         # SidebarProvider + AppSidebar
│   │   ├── page.tsx           # 首页 /（工作区概览 + 会话列表 + ChatFab）
│   │   ├── agents/            # /agents 智能体管理
│   │   └── projects/          # /projects 项目管理
│   ├── chat/page.tsx          # /chat 聊天界面（SessionSidebar + ChatArea + AgentPanel）
│   ├── api/                   # API 路由
│   ├── error.tsx              # 根错误边界（开发环境显示完整错误，生产环境通用提示）
│   ├── not-found.tsx          # 404 页面
│   └── layout.tsx             # 根 layout（ThemeProvider + Toaster + 字体 + body）
├── components/
│   ├── ui/                    # shadcn/ui 组件（含 sonner Toast）
│   ├── chat-area.tsx          # 聊天区 + SSE 流式 + MessageErrorBoundary
│   ├── session-sidebar.tsx    # 会话侧边栏（搜索/分组/批量/重命名）
│   ├── session-actions-menu.tsx # 会话操作菜单（重命名/详情/归档/删除）
│   ├── session-rename-dialog.tsx # 会话重命名确认
│   ├── session-confirm-dialog.tsx # 会话删除/批量删除确认
│   ├── session-header.tsx     # 会话 Header（阶段/目录/权限/任务/耗时）
│   ├── system-event-notice.tsx # 系统事件合并行
│   ├── system-event-drawer.tsx # 系统事件详情抽屉
│   ├── task-card.tsx          # 任务卡（折叠/展开/trace）
│   ├── task-trace-dialog.tsx  # 任务轨迹 Dialog
│   ├── empty-state.tsx        # 统一空状态（现状 + 下一步）
│   ├── agent-panel.tsx        # Agent 面板 + 任务看板
│   ├── chat-fab.tsx           # 右下角浮窗聊天卡片
│   ├── code-diff.tsx          # Monaco DiffEditor
│   ├── web-preview.tsx        # iframe 预览
│   └── attachment-input.tsx   # 附件上传（📎按钮 + 拖拽 + 粘贴）
├── lib/
│   ├── adapter/               # 适配器层（Claude Code CLI / OpenCode；LLMAdapter 已退役，见 docs/design/legacy-inventory.md）
│   ├── orchestrator/          # 编排器（prompt + 调度 + 执行 + 超时控制）
│   │   └── agent-identity.ts  # 角色身份 prompt 构造
│   ├── services/              # 业务服务层（从 chat route 拆分）
│   │   ├── chat-router.ts     # Orchestrator 决策路由 + validateDecision + handleMentionAllDiscussion + handleDirectAgentChat
│   │   ├── alignment.ts       # 对齐流程（PM确认→架构师拆解→Q&A）
│   │   ├── execution.ts       # 任务执行引擎
│   │   ├── review.ts          # 结果审查 + 纠偏 + delegate/discuss
│   │   ├── agent-factory.ts   # Agent 创建
│   │   ├── session-title.ts   # 首条用户消息自动命名（仅占位标题）
│   │   ├── context-builder.ts # 历史上下文构建
│   │   ├── shadow-git.ts       # 影子 git 追踪 workDir 变更(不污染 workDir)
│   │   ├── sensitive-paths.ts  # 敏感路径黑名单(declaredFiles 硬失败判定)
│   │   └── schema-validator.ts # outputSchema 软校验(提取 JSON 块 + 字段名比对)
│   ├── cancellation.ts        # 会话取消源（stop/delete；HTTP 断开不触发）
│   ├── session-lock.ts        # 会话锁（显式 waiter 队列 + 统一释放）
│   ├── agent-identity.ts      # 展示层 CLI 自我介绍归一
│   ├── session-list.ts        # 会话标题/搜索/时间·项目分组
│   ├── agent-presence.ts      # 智能体当前会话/工作状态聚合
│   ├── onboarding.ts          # 首次引导文案/示例需求/提示 key
│   ├── elapsed.ts             # 会话/任务耗时格式化
│   ├── task-timing.ts         # 从 trace 推导任务开始时间
│   ├── waiting-state.ts       # 等待原因推导
│   ├── message-time.ts        # 消息时钟/完整时间格式化
│   ├── system-events.ts       # 系统事件分类/分组/轨迹聚合
│   ├── task-board.ts          # 任务分批/进度统计
│   ├── permission-mode.ts     # 权限类型 + OpenCode→auto
│   ├── hooks/                 # use-sessions, use-chat, use-chat-fab, use-mounted
│   ├── attachment-cleanup.ts  # 附件文件清理（unlinkSync + 孤儿清理）
│   ├── db.ts                  # Prisma 单例（WAL 模式）
│   └── utils.ts               # cn/maskApiKey/hasLoneSurrogates
└── generated/prisma/          # Prisma 生成（gitignore）
prisma/
├── schema.prisma              # Session/Agent/Task/Message/Attachment/AgentProcessEvent 模型
└── migrations/                # ⚠️ 历史 drift：Task/Message 索引从未进 migrations——
                               #    schema 变更用 `npx prisma db push`（勿跑 migrate dev，会要求 reset 丢 dev.db 数据）
```

> 下一阶段路线见 [`docs/TODO-NEXT.md`](docs/TODO-NEXT.md) Phase 2.7（U14）与 Phase 2.8（ACP）；新接手先读 [`docs/START-HERE.md`](docs/START-HERE.md)。ACP 三助手接法见 [`docs/design/acp-agent-transport.md`](docs/design/acp-agent-transport.md)：`AGENTHUB_AGENT_TRANSPORT=acp` 才启用，默认关闭；SDK 随项目，转接包在 `D:\agenthub-acp`，启动不下载。U14 实现见 [`src/lib/u14/`](src/lib/u14/) + [`src/lib/execution/u14-pipeline.ts`](src/lib/execution/u14-pipeline.ts)，固定输入真实 CLI Run11/24/25 3/3 PASS；默认 `AGENTHUB_U14_ISOLATION=off`，是否 on 等用户决定。

## 关键规则

### CI 门禁（GitHub Actions，push=master / PR）

- **改动文件 lint 0-error**（ISSUE-022 口径）：触碰的 .ts/.tsx 必须无 eslint error（warning 不阻塞）；tests/ 的 no-explicit-any 已放宽（off），src/ 仍是 error 级——存量 48 errors 在 experiments/p5 等，改到哪清到哪
- **架构守卫**（tests/architecture-phase-guard.test.ts，随 vitest 进 CI）：`phase:` 字面量只允许出现在 state-machine.ts 的 prisma 写入 + `STATE_PHASE` 不得被外部引用——绕过守卫写 phase 会被 CI 拦
- **test job 跑 windows-latest**（测试套件是 Windows 平台假设：opencode 虚拟路径/信号语义/元字符目录名），runner 已配 git identity
- workflow：`.github/workflows/ci.yml`（npm ci → prisma generate → db push → vitest run → next build）

### UX 身份与权限不变量（2026-11）

- Agent 的 systemPrompt 必须经 `buildAgentSystemPrompt()`（identity → behavior → 角色 prompt）；不要直接拼 `AGENT_BEHAVIOR_RULES`。
- 直接调用 adapter 的路径（尤其 `runDiscussion`）必须传 `systemPrompt`；漏传会让 OpenCode agent 文件为空、Agent 自称 opencode。
- 旧 CLI 接法下，含 OpenCode Agent 的会话必须 auto：创建走 `resolveSessionPermissionMode()`，已有会话用顶部风险条切换；不要恢复 default 静默失败。ACP 接法支持 default 逐次确认，不受此条限制。
- Agent 名字/systemPrompt/platform 变更走 `invalidateAgentCliSessions()`；`cliSessionId: null` 只允许出现在 `src/lib/services/cli-session.ts`。
- 改聊天/任务面板/会话列表/智能体状态/等待态/引导前读 `docs/TODO-ux.md`；U1–U13 已完成，避免回归。

### 历史系统消息文案（2026-11）

- 协议/系统提示文案变更时，必须同步考虑历史消息展示：在 `src/lib/system-events.ts` 增加展示层改写或历史标记，禁止改 `Message.rawContent`。
- 当前覆盖：旧「已自动清理」→「历史记录，规则已更新」，并补充当前规则「共享项目目录不自动删除，请人工确认」。
- 系统事件抽屉保留原始内容，聊天分组显示「含历史记录」。

### Prisma v7（踩坑高发）

- 构造函数必须传 adapter：`new PrismaClient({ adapter })`
- 生成路径：`@/generated/prisma/client`（不是 `@prisma/client`）
- schema generator：`provider = "prisma-client"`（不是 `prisma-client-js`）
- SQLite 需要 `@prisma/adapter-libsql` + `@libsql/client`
- **外键约束**：`db.ts` 和 `mcp-server/index.ts` 都必须设 `PRAGMA foreign_keys=ON`，否则 `onDelete: Cascade` 不生效

### 数据模型（v2）

- **Session**：`projectDir`（项目目录）、`permissionMode`（`default` | `auto`）、`isPinned`/`isArchived`（置顶/归档）
- **RecentDir**：存储最近打开的目录（`path` 唯一、`lastUsed`、`useCount`）
- **Agent**：`platform`/`model`/`baseUrl`/`apiKey` 支持多供应商；`isOrchestrator` 标记 Orchestrator 特殊 Agent；默认 platform 为 `claude-code`；预设 Agent 的 model 默认为空（使用 CLI 默认模型，页面显示实际模型）
- **Provider**：已保存的服务商配置模板（`name` 唯一、`baseUrl`、`apiKey`、`model`、`category`）。Agent 选中后复制字段，不是 FK
- **Task**:`cliSessionId` 用于 CLI 会话恢复;`correctionCount` 纠偏重试计数;`trace` JSON 数组(start/error/success/correction/blocked/monitor——monitor 为 §3.4 结构化监控埋点);`result` 持久化任务交付物(跨批权威载体);`outputSchema` 架构师声明的简化 schema(JSON 字符串)
- **SessionMember**：`status`（`idle`|`working`|`done`|`error`）per-session 状态，不写 Agent.status；`cliSessionId` 存储 CLI session ID 用于会话恢复
- **Message**：`isPinned`（Pin 消息作为长期上下文，每会话最多 10 条）
- **Attachment**：用户上传的图片/文件（`messageId` 可空，先上传后关联；`sessionId` 方便孤儿清理；`onDelete: Cascade` 只删 DB 记录，需 `cleanupAttachmentFiles()` 删磁盘文件）
- **AgentProcessEvent**：四类过程事件（thinking/tool_use/tool_result/permission_request + permission_cancel）持久化，`seq` 每 session 单调（SSE 重放游标）；每 session 封顶 500 条（event-log.ts 先 trim 后 create）；thinking 截断 4K 字符；text/error 成品仍由 Message 表承载（重放不重复）

### Next.js 16

- 动态路由 `params` 是 `Promise`，必须 `await`
- 签名：`{ params }: { params: Promise<{ id: string }> }`
- **暗色模式**：`next-themes` ThemeProvider 在根 layout，`attribute="class"`，sonner Toaster 用 `useTheme()` 动态跟随主题
- **Toast 通知**：sonner，`import { toast } from 'sonner'`，根 layout 已挂载 `<Toaster position="bottom-right" />`

### Claude Code CLI 集成

- `--system-prompt` 被 CLI 默认系统提示覆盖，需合并到 prompt 中
- Windows 上必须用 `shell: true` + stdin 传递 prompt
- **禁止 `--bare`**：v2.1.270 实测只暴露 Bash/Edit/Read 且忽略 `--tools`；改用
  `CLAUDE_CONFIG_DIR` + `--settings` 隔离/投递 provider，`--setting-sources user` +
  `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` 隔离 workDir 设置与 CLAUDE.md
- **禁止使用 `--dangerously-skip-permissions`** — 会导致 CLI 卡住
- **权限参数**：CLI 始终 `--permission-mode default` + `--permission-prompt-tool stdio`；
  可用性用 `--tools <agent.tools>`（空 = `default`）；auto 额外传 `--allowedTools` 并由
  ProcessRegistry 自动 allow。**不要传 `--permission-mode auto`**（`-p` 下不发 control_request）
- **中文编码**：stdin.write 必须使用 `Buffer.from(text, 'utf-8')`，否则 Windows 下中文变乱码
- **heredoc 含大量双引号内容会解析失败**：shell:true 包装层下 `cat > file <<EOF` 写含大量 `"` 的内容（如技术文档/代码）触发解析错误，Agent 会误判为环境问题反复调试。产物类内容优先引导 Agent 用 Edit 工具写入，不要用 heredoc
- **进程清理**：使用 `taskkill /pid <PID> /T /F` 杀掉整个进程树，避免残留

### ACP 接法（实验，默认关闭）

- `AGENTHUB_AGENT_TRANSPORT=acp` 才启用；未设置时旧 Claude/OpenCode 接法完全不变。Codex 只有 ACP。
- Claude：provider/工具白名单/MDS 隔离走 `_meta.claudeCode.options`；OpenCode：inline provider + primary agent `system/default_agent`；Codex：常见 shell/web 策略，任意内置工具子集不等价。用户 2026-11-25 已按方案 C 接受该差异：Codex 的 `Agent.tools` 只是策略提示，不是安全边界；不要加 fail-closed，也不要宣称三家工具限制完全等价。
- 未显式传 `permissionMode` 的后台调用 ask 自动拒绝；initialize/session/prompt 在 tool call 前最多重试 2 次，出现副作用后不重放。
- 是否默认开启 ACP、是否删除旧接法由用户决定；未决定前不要翻开关或删旧路径。

### 安全红线

- **API Key 不经浏览器**：`/api/providers/import` 从服务端多源（database/cc-switch-db/TOML/settings.json）解析真实 apiKey，浏览器只传 provider name
- **API 响应不泄露 apiKey**：所有 GET 用 Prisma select 排除 apiKey；providers 用 maskApiKey() 返回掩码值
- **Mass Assignment 防护**：Agent PUT 白名单不含 status（设计决策#20）；Session PUT 白名单不含 phase/type/phaseStep（设计决策#8/#12），白名单字段：title/projectDir/permissionMode/isPinned/isArchived
- **iframe sandbox**：`allow-scripts`（设计决策#17），不含 `allow-same-origin`
- **WebPreview XSS 防护**：DOMPurify 清理 HTML + CSS `url()` 过滤 + CSP meta tag（`default-src 'none'; img-src data:`）+ `</script` 转义，JS 靠 CSP+sandbox 防御（JS 本身无法 sanitize）
- **成员列表**：agent select 排除 systemPrompt
- **shell:true 命令注入**：适配器使用 `shell: true`（Windows CLI 是 npm .cmd shim，`shell:false` 无法启动）；spawn 前经 `arg-safety.ts` 的 `assertSpawnSafe` fail-closed 校验（拒绝 cmd 元字符与空白），**新增适配器参数不得引入这些字符**——agent 名含空格/中文时必须先过 `sanitizeOpencodeAgentId`（opencode-adapter.ts，实测「UI 设计师」曾触发拒启）；shadow-git 走 `execFileSync` 参数数组，**禁止 execSync 模板串拼 shell**（含 `"` 的 projectDir 曾构成注入）
- **本地运行边界**：`npm run dev` 绑定 `127.0.0.1`（拍板不加锁，只在本机运行），访问用 `http://localhost:3000`——直连 `127.0.0.1:3000` 会触发 Next16 跨源拦截
- **accept 路由 baseDir**：`target === 'project'` 时 baseDir 为 `process.cwd()`，客户端可覆盖源码，应改用 `session.projectDir`
- **所有 API 无认证**：33 个端点无任何认证/授权检查，公开部署前必须添加（2026-09-20 拍板：维持缓期，前提只在本机运行——技术保障见 docs/design/roadmap-to-excellence.md §2.2 第 3 项）
- **中文乱码检测**：`POST /api/sessions` 检测 `hasLoneSurrogates(title)` 拒绝 GBK 误编 UTF-8 的请求，返回 400
- **附件上传安全**：10MB 文件大小限制 + mimeType 白名单 + UUID 文件名防路径遍历 + 路径遍历防护（resolved path 必须在 uploads/ 内）

### 适配器层

- `platform: 'claude-code'` → ClaudeCodeAdapter（stdin + 受管配置目录，支持 `--resume` 恢复会话）
  - 120 秒无输出超时（`noOutputTimer`），超时自动 killProcessTree
  - **权限交互**：CLI 始终 `default` 模式 + `--permission-prompt-tool stdio`；`default` 模式
    `control_request` 转前端确认；`auto` 模式由 ProcessRegistry 直接写 allow（不发前端）。
    可用性由 `--tools` 控制，`--allowedTools` 只是 auto 的免审批列表
  - **权限路由**：`respondPermissionByRequestId(requestId, result)` 通过 `requestIdToKey` 反向索引 O(1) 查找进程，解决 permission route 无法构造 `effectiveKey`（含 toolsHash）的问题。失败返回 404
  - **并发权限**：`pendingPermissions: Map<string, PendingPermission>` 按 requestId 存储，支持多个 Agent 同时请求权限；`requestIdToKey: Map<string, string>` 反向索引；前端 `pendingPermissions[]` 数组，横幅支持多个同时显示
  - **进程状态**：ProcessEntry 有 `state: 'idle' | 'working'`，send() 时设 working，完成后设 idle，cleanupIdle 只杀 idle 且超时的进程，不会误杀长任务
  - **entry 互斥锁**：同 effectiveKey 并发 send 用 FIFO baton-passing 锁(`entry.busy` + `entry.busyWaiters`)串行化 stdin.write + readRound。`acquireLock` 超时 5min 抛 `EntryBusyTimeoutError`;entry 死亡抛 `EntryDiedWhileWaitingError` 触发 retry 重建。锁在 `finally` 释放,每次 retry iteration 独立 acquire/release
- **错误分类**：`isPermanentError()` 区分永久错误（API_KEY_INVALID 等）和瞬时错误；永久错误不重试，瞬时错误指数退避 1s→2s→4s，最多重试 3 次。stderr 输出累积到 `entry.stderrBuffer`，进程退出时拼入错误消息供 `isPermanentError` 匹配；ndjson 格式的 error 事件若匹配永久错误模式则立即 throw 不等进程退出
- **优雅关闭**：`gracefulShutdown()` 两阶段：SIGTERM → 5s → SIGKILL；注册 SIGTERM/SIGINT/beforeExit
- **Wall-clock 超时**：`orchestrator/timeout.ts` 的 `withTimeout` 包装 async generator，超时抛 `TimeoutError` 并调用 `onTimeout` 清理（`gracefulKillEntry` 两阶段杀进程）。5 个核心函数有超时保护：callLLM/callLLMForAnalysis(2min)、executeSingleAgent/executeTaskBatch(15min)、runDiscussion(3min/轮)。全局 50 分钟 deadline 从 SSE 流开始算。catch 块区分 `TimeoutError` 不走 fallback 防连锁挂起
- `platform: 'opencode'` → OpenCodeAdapter（NDJSON 事件流，通过 ProcessRegistry 管理，format='ndjson'，一次性进程自动清理）
  - **prompt 通过 CLI 参数传递**：只传用户消息，systemPrompt 通过配置文件注入
  - **System Prompt 注入**：写入 `.opencode/agents/agenthub-{agentId}-{scope}.md`，`--agent` 使用同一隔离名；scope = chatSessionId + permissionMode + tools/model/baseUrl/workDir/mcpConfig 指纹 + adapter 实例 nonce
  - **MCP 配置注入**：通过 `XDG_CONFIG_HOME` 注入每会话/每配置隔离目录；进程退出或取消时清理，sweep 保留 ProcessRegistry 活跃目录
  - **附件支持**：通过 `--file` 参数传递附件路径（图片和非图片都走 `--file`）
  - **工具/权限双维度**：写入 agent frontmatter `tools`（可用性）与 `permission`（ask/allow/deny）；
    `OPENCODE_CONFIG` / `OPENCODE_PERMISSION` 在 v2.0.27 实测不生效，已删除
  - **权限模式**：`--auto`（auto；自动批准 ask、仍尊重 deny）；default 不传。headless 下
    `ask` 会被 CLI 自动拒绝，因此 OpenCode default = 只读（写/执行需切 auto）
  - **工作目录**：`spawn.cwd` + `PWD` 环境变量锚定（opencode v2.2.5 已移除 `run --dir`，不要再加），确保正确发现 `.opencode/` 目录
  - **动态 agent**：每次调用写入 `.opencode/agents/agenthub-*.md`；必须带 `--standalone`，否则后台服务缓存 agent 列表会报 `Agent not found`（v2.2.5 实测）
  - **环境变量**：`ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL`（非 OPENAI_*）
  - **模型名格式**：`provider/model`（如 `mimo/mimo-v2.5-pro`），通过 `opencode models` 命令动态发现
  - **错误路径**：opencode error 事件结构为 `event.error?.data?.message`，不是 `event.data?.message`
  - **tool_use 事件结构**：`event.type === 'tool_use'`，`event.part.type === 'tool'`，工具名在 `event.part.tool`，输入在 `event.part.state.input`，输出在 `event.part.state.output`（内嵌在同一事件中，无单独 tool_result）
- Orchestrator 是特殊 Agent 记录（`isOrchestrator: true`），使用 CLI 适配器
- 每个 Agent 可独立选择执行平台，各自配置 model/baseUrl/apiKey
- **Orchestrator 配置统一**：`getOrchestratorAgent()` 从 Agent 表读取；若 Agent 凭证为空，自动从 AppConfig/CC-Switch 读取当前 Provider 作为 fallback；`callLLM`/`callLLMForAnalysis` 使用 Orchestrator Agent 的 platform/model/baseUrl/apiKey
- **禁止硬编码模型 fallback**：`config/orchestrator/route.ts`、`app-config.ts` 中 model 为空时返回空字符串，不 fallback 到 `'claude-sonnet-4-20250514'`；CLI 会使用环境变量 `ANTHROPIC_MODEL` 作为默认值
- **CLI 自动检测**：`detectCLIPlatform()` 按优先级检测 claude-code → opencode，结果持久化到 Orchestrator Agent 记录
- **chunk 累加过滤**：所有 adapter chunk 累加（callLLM/callLLMForAnalysis/executeSingleAgent/executeTaskBatch/runDiscussion）必须过滤 `type === 'text'`，不累加 status chunk；**error chunk 不拼入 result**（callLLM 中 throw、executeSingleAgent 中仅通过 onChunk 发送给前端）；claude-code-adapter 的 result 事件只发 status，增量文本已通过 assistant 事件输出
- **SSE 错误处理**：`use-chat.ts` fetch 后必须检查 `res.ok`，4xx/5xx 时解析错误信息显示给用户，不静默失败
- **MCP 协作**：两个适配器都支持 MCP Server，给 Agent 提供共享工具（`read_artifact`、`list_files`、`list_tasks`、`post_message`、`read_messages`）
  - **ClaudeCodeAdapter**：通过 `--mcp-config` 参数传递，MCP 配置写入临时文件避免 shell 转义问题
  - **OpenCodeAdapter**：通过 `XDG_CONFIG_HOME` 注入按会话/权限/配置指纹隔离的目录，避免 default/auto 与并发任务互相覆盖；配置格式从 Claude Code MCP 格式自动转换为 OpenCode MCP 格式（`type: 'local'`, `command: [cmd, ...args]`, `environment: {}`）
  - **路径安全**：`isPathSafe()` 用 `realpathSync` 解析后比较 `REAL_WORK_DIR + sep`，防 symlink 和前缀目录绕过；文件不存在时 fallback 到 `resolve + startsWith(WORK_DIR + sep)`
- **LLM fallback 已移除**：CLI 不可用时直接报错，不静默降级到 LLM API
- **附件支持**：两个适配器都支持文件附件
  - **ClaudeCodeAdapter**：图片读取转 base64，通过 stream-json 的 `type: 'image'` content block 传给 CLI（需视觉模型）。非图片附件在 prompt 中加路径引用，CLI 的 Read 工具自行读取
  - **OpenCodeAdapter**：通过 `--file` 参数传递附件路径（图片和非图片都走 `--file`），需视觉模型（如 `opencode/mimo-v2.5-free`）才能识别图片内容

### 多供应商配置

- Agent 表有 `model`/`baseUrl`/`apiKey` 字段，支持不同 Agent 使用不同供应商
- **Provider 表**：已保存的服务商配置模板，创建 Agent 时选中后复制到 Agent 自身字段（不是 FK，运行时不引用）
- **ClaudeCodeAdapter provider 配置走受管 settings.json 通道（ISSUE-027，2026-09-28）**：claude.exe v2.1.270 `-p` 模式**无视进程 env 的 `ANTHROPIC_BASE_URL`**（env 通道对路由死亡），spawn 时经 `ensureClaudeConfigDir`（`src/lib/adapter/claude-code-env.ts`）写 `~/.agenthub/claude-cfg/<sha256(baseUrl+apiKey+model)[:12]>/settings.json` 并以 `CLAUDE_CONFIG_DIR` 注入；envScrub 剥除继承的 `ANTHROPIC_*`/`CLAUDE_*` 后按受管配置重建。**配置变更（key/model 轮换）= 新目录**，旧目录由 sweep 出清（12-hex + `.agenthub-managed` 哨兵双护栏；触发点 GET /api/agents 全量视图 + 启动 instrumentation 兜底，helper `src/lib/services/claude-cfg-maintenance.ts`）——**手工清理位置即 `~/.agenthub/claude-cfg/`**。同配置同目录保 `--resume`；resume 落空（目录迁移）自动丢 sessionId fresh 重试。baseUrl 必须 https（http 仅回环）。**providerEnv env 注入保留但仅作 x-api-key 冗余头（仅无凭据 agent 的旧路径仍用 env 通道），不得当 claude 路径的有效通道**。CLI 合成错误/认证死相文本由 `looksLikeCliSyntheticError` 在 orchestrator 三堆积点拦截（错误不当回复消费），isPermanentError 含认证签名快速失败
- **OpenCodeAdapter**：有 apiKey+baseUrl 的 agent 走生成的 XDG 配置文件（commit 3，见上）；**仅无凭据 agent 兜底**才用 env 传递 `ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL`
- **当前线路（2026-09-30 混合形态）**：**前端工程师 = platform: claude-code** + 火山方舟 ark plan（baseUrl 裸域名，模型 `glm-5.3-flash`，key 只在 DB）；**其余 7 agent = platform: opencode** + tokenrhythm（baseUrl **必须带 /v1**）+ `mimo-v2.6-flash`。**红线：tokenrhythm 网关拒收 `anthropic-beta: interleaved-thinking` 头（claude adapter 与 opencode env 注入路径都死，只有配置文件 provider options 可通）；ark plan 网关不拒该头（2026-09-30 实测，claude adapter 可用）**——切平台必须同步改 baseUrl 语义（opencode 带 /v1 / claude-code 裸域名），混编协作已实测通过。细节见 `issues/ISSUE-027`
- **决策/拆解走快模型直连（ISSUE-028，2026-09-30）**：`getOrchestratorDecision` 与 `callLLM`（拆解/角色/场景）优先走 `decision-llm.ts` 的 OpenAI 兼容直连（**不走 CLI adapter**）；设 env `AGENTHUB_DECISION_MODEL` 启用（当前 `qwen3.8-flash`，凭据复用 Orchestrator Agent 的 DB 配置，`AGENTHUB_DECISION_BASE_URL/API_KEY` 可覆盖），未设则回落原 CLI 路径。**请求体固定 `enable_thinking:false`**——tokenrhythm 的 qwen3.8-flash 是混合思考模型，思考耗尽 max_tokens 会 content 空（finish_reason=length）。快通道失败原样上抛不静默回落；决策失败回退在 chat-router 显性化（console.error + 用户告知 + decision-fallback trace），**回退 trace 条目与 self 决策同构，勿改回静默**
- **4 个 Provider 数据源**（GET `/api/providers` 合并返回，按 baseUrl 去重，高优先级覆盖低优先级）：
  1. `database` — Provider 表（apiKey 完整返回）
  2. `cc-switch-db` — CC-Switch SQLite DB `~/.cc-switch/cc-switch.db`（apiKey 完整返回，支持 Claude 和 OpenCode 类型）
  3. `cc-connect` — `~/.cc-connect/config.toml`（apiKey mask）
  4. `settings.json` — `~/.claude/settings.json`（apiKey mask）
- **PUT 不覆盖空值**：`apiKey`/`baseUrl` 用 `&&` 判断，空字符串不覆盖已有值

### Orchestrator 智能编排模式

Orchestrator 自主决定流程，支持 9 种 action：
- `self` — Orchestrator 自己回答（闲聊、简单问题）
- `delegate` — 委派给指定 Agent（`target` 字段指定）
- `discuss` — 多 Agent 讨论（`targets` 数组指定参与者）
- `align_confirm` — PM 复述需求，等用户确认理解
- `align_decompose` — 架构师拆任务 + 持久化 Task 记录，等用户确认方案
- `align_qa` — Agent 对方案提问澄清，等用户回答
- `execute` — 对齐完成，开始执行任务
- `verify` — 验证产出物：有 target 委派验证，无 target Orchestrator 自验证（chat-router 已接线）。**执行层强制**：代码任务拆解时 handleArchitectPlan 自动追加 verify 任务（依赖全部代码任务，代码完成后自动执行，分配给测试工程师或兜底）
- `done` — 任务完成

编排原则：用户提开发任务 → align_confirm → align_decompose → align_qa 或 execute → execute。简单任务可跳步。Orchestrator 看对话历史自主判断下一步。

安全校验：`validateDecision()` 拦截严重矛盾（alignment 中返回 done、execution 中回退 align_*、Q&A 循环超限）。**delegate 前置检查**：如果数据库中存在 pending 任务，自动切换为 `execute`，确保任务状态正确更新（防止 delegate 直接执行但不更新 Task 状态）。**Task 兜底**：`transitionToExecution` 检查 Task 为空时自动调 `handleArchitectPlan` 补拆任务（即使没有架构师 Agent，LLM fallback 也能拆解）。**align_decompose 无架构师可用**：prompt 中告知 Orchestrator，不要因为缺少架构师而跳过 `align_decompose`。

决策函数：`src/lib/orchestrator/index.ts` → `getOrchestratorDecision()`

**自动纠偏**：`delegateToAgent` 路径下，`reviewResult` 发现质量问题时自动重新执行 Agent（最多 3 次）。重试时注入纠偏信息到 prompt，重试失败返回 `quality: 'poor'`。实现：`src/lib/services/review.ts` → `reviewResult()` 的 `retryContext` 参数。

### 消息解析器

- `src/lib/message-parser.ts` → `parseMessage()` 函数
- `/api/messages` 返回时自动解析 `rawContent`，前端可直接使用 `message.parsed.text`、`message.parsed.codeBlocks`、`message.parsed.artifacts`

### 讨论摘要注入

- **存储标记**：`runMultiAgentDiscussion` 和 `@所有人` 讨论结果存储时加 `[DISCUSSION_SUMMARY][STATUS:success/failed]` 前缀
- **摘要提取**：`buildDiscussionSummary(sessionId)` 从 DB 读取最新讨论消息，过滤失败讨论，按句子边界截断 500 字
- **Agent 注入**：`executeTaskBatch` 提取讨论摘要，条件注入 Agent prompt 作为 `[项目背景]` 前缀，超长按比例缩减
- **前缀剥离**：`buildContextFromHistory` 去掉 `[DISCUSSION_SUMMARY]` 前缀，避免污染 Orchestrator 决策上下文

### CLI 会话恢复

- **统一机制**：Claude Code 用 `--resume`，OpenCode 用 `--session`，两个平台都通过 CLI 原生 session 恢复管理历史
- **不拼接 context**：上下文由 CLI 自己管理，AgentHub 只传当前消息，不手动拼接历史消息
- **SessionMember.cliSessionId**：存储每个 Agent 的 CLI session ID，对齐阶段（讨论轮次）写入
- **Task.cliSessionId**：存储任务执行时的 CLI session ID，执行完成后写入
- **Fallback 机制**：执行阶段首次启动任务时 `Task.cliSessionId` 为空，fallback 读 `SessionMember.cliSessionId`（对齐阶段的 session），确保 agent 能 resume 讨论历史。执行完成后同步回 `SessionMember`
- 执行后提取 `session_id` 并保存到对应表
- 类型定义：`StreamChunk.type` 包含 `'session'` 类型

### 事件类型

- **StreamChunk.type**：`'text' | 'thinking' | 'tool_use' | 'tool_result' | 'status' | 'error' | 'session' | 'permission_request' | 'permission_cancel'`
- **Claude Code 事件**：`assistant` 消息中的 `text`/`thinking`/`tool_use` block，`user` 消息中的 `tool_result` block
- **OpenCode 事件**：`type: 'tool_use'` 事件包含 `part.tool`（工具名）、`part.state.input`（输入）、`part.state.output`（输出，内嵌在同一事件中）
- **SSE 帧字段（§3.1）**：持久化事件（上五类）帧带 `seq`（重放游标），成品帧（text/done）不带；`GET /api/sessions/[id]/events` 补发帧带 `replay: true`（前端 permission 补发不重新弹窗）；前端 seq 门在 `src/lib/events-replay.ts`，游标存 sessionStorage
- **前端展示**：`thinking` → 灰色斜体，`tool_use` → 代码块（⚙️），`tool_result` → 代码块（✅）

### 工作区与权限模式

- 用户创建群聊时可指定项目目录（如 `E:\projects\todo-app\`）
- Session 表存储 `projectDir` 和 `permissionMode`（`default` | `auto`）
- Agent 直接在 `projectDir` 中工作，不创建独立子目录
- **创建会话必须透传 projectDir**（前端 `create` 第 4 参；实测「私聊」曾漏传 → 私聊 agent workDir 回落 process.cwd() 仓库根，误报仓库根文件，commit 0adb713）
- 最近打开的目录存储在 `RecentDir` 表，API：`/api/recent-dirs`
- 聊天命令 `/permission auto` 或 `/permission default` 切换权限模式
- **双维度**：`agent.tools` = 可用性（Claude `--tools` / OpenCode frontmatter `tools`）；
  `permissionMode` = 审批（Claude `default` + ProcessRegistry auto / OpenCode frontmatter
  `permission` + `--auto`）。不要把 `--allowedTools` 当可用性白名单
- ClaudeCodeAdapter 传 `--settings`（provider）+ `--setting-sources user` +
  `--permission-mode default` + `--permission-prompt-tool stdio`；`--tools` 控制可用性
- **default 模式权限流程**：CLI `control_request` → SSE `permission_request` → 前端横幅 → POST `/api/sessions/{id}/permission` → CLI `control_response`
- **旧 CLI 接法 OpenCode default 只读**：headless `ask` 被 CLI 自动拒绝；写/执行需切 auto（UI 已提示）。ACP 接法 default 会弹权限请求，不再自动拒绝。
- **禁止修改 ProcessRegistry key 格式** — chat route 和 permission route 必须用相同的 `${sessionId}:${agentId}:${workDir}`
- **ProcessRegistry 内部禁止直接调 `killEntry(key)`** — 内部已持有 entry 的路径必须用私有 `killEntryIfCurrent(key, expectedEntry)`,它会校验 `registry.get(key) === expectedEntry`。公开 `killEntry(key)` 仅作外部兼容入口。违反会让旧进程的 exit handler 误删同 key 新 entry(僵尸进程泄漏)
- **杀进程必须走 adapter 套路,不准自拼 key/config** — orchestrator 调 `gracefulKillEntry` 时必须用 `adapter.getRegistryKey()` + `adapter.getSpawnConfig()` 拿权威值,**不准**自己 `buildRegistryKey` 或自拼 partial config。原因:`toEffectiveKey` 含 `configHash`(apiKey/baseUrl/model/permissionMode/mcpConfig 等指纹),partial config 算出来的 effectiveKey 跟 spawn 时不一致,`registry.get` 返回 undefined,函数静默 no-op,超时杀进程失效。adapter 接口契约见 `src/lib/adapter/types.ts`,两个 adapter 在 `send()` 真正 spawn 后才缓存 `lastSpawnConfig`(send 前调 `getSpawnConfig()` 返回 null)
- **同 effectiveKey 并发 send 必须经 `acquireLock`/`releaseLock`** — ProcessRegistry 的 entry 互斥锁用 FIFO baton-passing(`entry.busy` + `entry.busyWaiters`),保护 stdin.write + readRound 临界区。绕过会让两路 send 的 stdin/stdout 交错 → Claude CLI 收到乱码 JSON。release 必须在 `finally`,同步 throw 路径也要释放。retry iteration 独立 acquire/release,不跨 retry
- **`toEffectiveKey` 的指纹字段不能漏** — 改 apiKey/model/baseUrl/mcpConfig/permissionMode/command/args/format/disallowedTools/settingsPath 必须触发新进程(进 `buildConfigHash`),否则旧 entry 用老配置继续跑(review #13:配置改了 10 分钟不生效)。`env`/`sessionId`/`workDir`/`allowedTools` 不进 config hash(env 开放容器可能含动态值,进指纹会破坏进程复用)
- **executeTaskBatch 的 agents 数组必须包含 `id` 字段** — 缺少 `id` 会导致所有 Agent 的 registry key 变成 `sessionId:default:workDir`,共享同一个 CLI 进程,并行执行时输出完全相同
- 详见 `docs/design/workspace-and-permissions.md`

### 断点续跑与中断恢复

- **启动 reconcile（§3.3）**：`reconcileInterruptedSessions()`（`src/lib/services/reconcile.ts`）在 instrumentation 启动时把 in_progress 任务条件写置 pending + SessionMember.working 置 idle（无条件）——主动收敛，不依赖前端在线；phase 留 execution 是有意设计（便于续跑）
- **运行中兜底**：GET `/api/sessions/[id]` 重置超过 5 分钟未更新的 `in_progress` 任务为 `pending`（updateMany where 带 `status: 'in_progress'` 前置——防 findMany 与 updateMany 之间任务被写 completed 被打回），返回 `recoveredTaskCount`；前端弹恢复 Dialog
- 二者互补：启动收敛=主动无条件（单实例启动时刻必无活跃流）；运行中收敛=被动 5min 阈值+心跳保护。周期 reconcile tick 不做（拍板）
- **execute 入口恢复**：任务已存在但 phase 停在 `align_pm`/`align_arch`/`align_qa` 时，`transitionToExecution` 先调 `ensureExecutableState` 沿合法边恢复到 `exec`；恢复/推进失败必须报错并中止，绝不继续 `handleExecution`。`handleArchitectPlan` 的任务 + verify 必须同一 `prisma.$transaction` 创建，失败整段中止（不推进 phase、不发 plan/done）
- 实现：`src/lib/services/reconcile.ts` + `src/instrumentation.ts` + `src/app/api/sessions/[id]/route.ts` GET handler

### Diff Accept 文件修改检测

- POST `/api/sessions/[id]/files/accept` 写入前用 md5 对比当前文件内容与待写入内容
- 不一致返回 `409 { error: 'file_modified' }`，前端弹确认框，确认后带 `force: true` 重试跳过检查
- 新文件（文件不存在）跳过检查，直接写入

### 文件变更检测(影子 git)

- 每批任务跑完通过**影子 git**(`<workDir>/.agenthub/shadow-git/<sessionId>/`)对比 `declaredFiles` 和实际改动
- **workDir 本身不被 git init**,通过 `git --git-dir=... --work-tree=<workDir>` 调用,用户感知不到 git 存在
- **`.agenthub/.gitignore` 自排除** — `ensureShadowInit` 时写入 `*\n`,防止用户 projectRoot 是 git 仓库时把影子目录误提交。每次 init 都幂等校验,内容不同则覆盖(防外部脏写)
- **session 删除时清理影子目录** — `DELETE /api/sessions/[id]` 调 `cleanupShadowGit(projectDir, sessionId)`,失败 console.warn 不阻塞 session 删除
- 越界判定分级(契约 §1.2 b,2026-10-19 修订):**批次级归责**——本批 `declaredFiles` 并集之外的敏感路径(`.env` / `package.json` / `prisma/schema.prisma` 等,详见 `src/lib/services/sensitive-paths.ts`)→ 整批 failed + 下游 blocked;普通越界 → 只发批次级告警,**共享 projectDir 绝不自动删除文件**(自动清理仅限隔离工作区,当前未启用);本批所有任务 `declaredFiles` 为空 → 跳过校验
- **批次审计三态**：`shadow-git` 的 `getGitSnapshotDetailed` / `getChangedFilesDetailed` 返回 `{ok:true|false}`；`execution.ts` 的 `auditBatchChanges` 返回 `pass | violation | unavailable`。unavailable → 整批 failed + trace `audit_unavailable`；审计通过前绝不写 `Task.result` / `completed` / 发 `task_status completed` / done
- outputSchema 软校验(契约 §1.2 a):从 `task.result` 末尾提取 JSON 块比对字段名,缺字段只发警告不阻断
- **prompt 注入防御** — `<dependency>` / `<authoritative_input>` 标签内嵌的所有外部内容(upstream result / task.description / declaredFiles / dep name / outputSchema)必须先过 `escapeContractTags()`(`src/lib/orchestrator/prompts.ts`),否则字面 `</dependency>` 可闭合包装注入伪指令。regex 容忍标签内空白(`</dependency \n >` 也挡)。**JSON.stringify 不转义 `<>`,attr 值同样需要 escape**
- **cliSessionId 失效必须走统一入口 `invalidateCliSession()`**（`src/lib/services/cli-session.ts`，§2.4/§3.2）——任何"清 Task + SessionMember 两表 cliSessionId"的写法禁止内联 `prisma.$transaction` 手写（静态守卫锁定该场景下 `cliSessionId: null` 字面量只允许出现在统一入口；绕过会被 CI 拦）。调用方必须传 `expectedFrom`（状态前置条件：redo=['failed','blocked']/敏感失败='in_progress'/纠偏='completed'），返回 `{applied}`——applied=false 表示任务已被其他写者转移，调用方弃权（redo 回 409）。成功路径是赋值不是失效，不走此入口；CLI 没返回 sessionId 时跳过更新（保留旧值），不用 `|| null` 覆盖
- **redo 路径走主链路** — `POST /api/sessions/[id]/tasks/[taskId]/redo` 只负责"重置 task 状态 + 解锁下游 + 调 `handleExecution`",**不直接调 `executeSingleAgent`**。否则 contract v1 全部保护(result 持久化 / dependency 注入 / authoritative_input 包装 / 敏感校验 / outputSchema 校验 / cliSessionId invalidate)在 redo 路径都失效。重置时清 task + sessionMember 的 cliSessionId,同样包事务
- 实现:`src/lib/services/shadow-git.ts` / `sensitive-paths.ts` / `schema-validator.ts` / `orchestrator/prompts.ts`(escapeContractTags)
- 设计源文档:`docs/discussions/agenthub-contract-v1.md`

### Agent 边界防护

- **P0 Prompt 注入**：`executeTaskBatch` 构建 prompt 时自动追加 `[任务边界] 只能修改: [declaredFiles]`，Agent 执行前即知文件约束
- **P1 纠偏加强**：重试时从 `trace` 中提取最近 `correction` 事件的 `message`，注入 `[上次问题] ...` 到 prompt，避免重复越界
- **隐性行为准则**：`AGENT_BEHAVIOR_RULES` 自动注入所有 Agent 的 System Prompt，XML 结构化，包含三个维度：
  - **交互规范**：不假设项目、不主动读代码、简洁介绍、先问后做、不编造
  - **协作规范**：任务完成必须汇报、里程碑进度汇报、阻塞立即上报、依赖明确说明、代码修改后测试
  - **安全边界**：不越界、不破坏、修改前确认可回滚
  - **汇报模板**：任务完成时必须包含（完成内容、产出位置、验证方式、遗留问题、影响范围）
- **流程**:检测越界 → 敏感路径硬失败(下游 blocked)/ 普通越界只发批次级告警(共享 projectDir 不删除文件) → LLM 监督审查 → 任务 completed

### 审查修复关键不变量(勿破坏)

- **讨论阶段(`runDiscussion`)不注入 MCP,但必须显式传 `chatSessionId` + `agentId: agent.name`** — ISSUE-003(2026-08-07):讨论只交换观点,不读文件/查库,connect 不传 `mcpConfig`;但**进程隔离靠显式 agentId**——移除 MCP 后这是唯一隔离维度,不传会撞 `default:default:<cwd>` 同进程串话(攻击者+生命周期审查 ❌ 修复)
- **`handleExecution` 不重跑已完成任务** — P0(2026-08-10):`executeTaskBatch` 返回 `preloadedIds`(priorResults 中本批未执行的历史任务),success 循环开头 `if (preloadedIds.has(taskId)) continue`。删此守卫会让 redo/续跑/多批执行重跑旧任务 monitoring+重复写库,`correctionCount` 每批重置致 max-2 失效→无界重执行
- **phase/phaseStep 写入必须经 `transitionPhase`(`src/lib/orchestrator/state-machine.ts`),禁止散点 `prisma.session.update({ phase })`** — P1(2026-08-11):6 处散点写入已收归中央转移表校验(applyTransition 查 TRANSITIONS,非法 fail-closed 不写)。裸写 phase 绕过转移表,可把 phase 写到转移表之外的值。新增 phase 写入点必须走 transitionPhase;LLM 提议 action 校验在 chat-router 决策点(纠正→守卫→applyTransition→非法 escalate 不静默)。**CI 架构守卫自动拦截**违规写法（tests/architecture-phase-guard.test.ts）。transitionPhase 本体是快照条件写（§3.2:updateMany where {id,phase,phaseStep}=读时快照+冲突重读重算 3 次+fail-closed),勿退化回无条件 update
- **Task 状态写入必须带 status 前置条件写(`updateMany where {id, status: <前置>}`),禁止无条件 update 覆盖** — §3.2(2026-09-21):全部 Task 状态写点(B1 pending→in_progress 互斥闸门/B2 completed 条件写+member 交互式事务联动/B3 failed/B4 blocked 级联/B5 复活/B7 redo 解锁/GET stuck reset/invalidateCliSession expectedFrom)均条件写,count=0=任务已被其他写者转移→重读同步内存+弃权+warn,绝不盲目覆盖。B1 互斥闸门保证同一任务双流重复执行结构性不可能。**新增状态写点必须同款条件写**,并补 where 形状断言测试(转发 shim 会剥 where.status,形状断言直接查 updateMany 调用参数);写点全景与"不纳入"清单见 `docs/design/phase2-3.2-write-points.md`
- **idle→execute 跳步必须过 `idleExecuteGate` 确定性闸门,exec→done 必须有 verify 任务 completed(若有代码任务)** — P2(2026-08-11):idle 态 LLM 提议 execute 时查"有任务且全非代码"(isCodeTask)才放行,否则 redirect align_decompose——跳步不是"LLM 说简单就简单"(ISSUE-008 同构);done 守卫在 unfinished 检查后补 verify-completed(blocked 计入 allDone 会漏,§5.3)。改闸门/守卫必须同步 chat-router 决策点与 tests
- **redo 路由必须经状态机闸门(`applyTransition(state,'execute')`),align_pm/未知态 fail-closed 拒绝** — P2(2026-08-11,待办③):redo/route.ts 调 handleExecution 前校验 phase,非法(align_pm 需求确认中)400、未知/脏 phase 400(HTTP 变更接口不做 idle 兜底放行),`transitionPhase('execute')` 前置且判返回值(失败 500)。绕过闸门=phase 不对时硬跑 handleExecution,allDone→done 转移可能 fail-closed 拒写
- **每轮 LLM 决策必须写 `Session.decisionTrace`(先落库再派发 handler)** — P3(2026-08-11):handleOrchestratorDecision 记决策输入 6 字段(llmProposal/corrections/validation/actualTransition/inputState/decisionPoint),escalate 也记(escalated=true)。删 trace 钩子 → 审计数据断供 + P4 可视化/B 流程挖掘无数据。append 走 `appendDecisionTrace`(safe-parse + 乐观锁 updateMany where decisionTrace + 3 次重读重试),别裸 prisma.session.update 追加
- **每个实际 phase 写入都入 decisionTrace,且不双记** — P4(2026-08-12):transitionPhase 默认补记代码驱动转移(redo/0-task 补拆/QA直发 exec/自动 done,decisionPoint:'transitionPhase'),LLM 决策路径(chat-router 的 done/align_confirm/align_decompose/align_qa/execute 五 case,决策点已记)显式 `recordTrace:false` 抑制。决策点 append 失败时 `decisionRecorded=false` → 抑制转兜底补记(不丢审计)。删补记或误抑制 → directly-follows 图断边/双记,checkConformance/流程挖掘失真
- **decisionTrace 是内部 analytics,不回客户端** — P4(2026-08-12,T5):sessions GET/PUT/list 全部 `omit: { decisionTrace: true }`,权威 API 通道是 `/api/sessions/[id]/process` + `/api/analytics/process`(返回挖掘结果非原始条目)。新增 session 读端点必须 omit decisionTrace

### P5 受控实验开关(勿改默认行为)

- **`EXPERIMENT_STATE_MACHINE=off`** env 是 P5 受控实验(A方向)的状态机开关,只在 `experiments/p5/` harness 里用。**生产默认必须保持未设**(行为与现状一致)。设 off 时决策点跳过 canonicalCorrect/守卫/escalate 且表外 action 保持当前态,只关 enforcement 不关 trace 记录。
- **`EXPERIMENT_VERIFY=off`** env 是 P6 受控实验(2×2 矩阵 verify 维度)的开关,只在 `experiments/p5/` harness 里用。**生产默认必须保持未设**(行为与现状一致)。设 off 时只跳过 alignment.ts verify 自动创建块,不关状态机强制/done 守卫(chat-router 在 OFF 下已跳过、ON+no-verify 无 verify 可查,天然正交)。
- **`EXPERIMENT_SEQGATE=on`** env 是 P9-乙 第三臂(on-seqgate)的开关,只在 harness 用,**生产默认未设**。语义=严格相等 `=== 'on'`(禁真值判断,'1'/'true' 不激活);设 on 时启用 idle 过早 done 闸门(state=idle∧action=done∧零任务→redirect align_decompose),env 经 `envForConfig('on-seqgate+verify')`→run-one 透传。跑实验必须经 `setupExperiment()`(入口 `scrubInheritedProviderEnv()` 清洗继承的 ANTHROPIC_*/CLAUDE_* env,ISSUE-013)。
- **`EXPERIMENT_STRUCTURED_MONITOR`** env 是 §3.4 monitoring 结构化的开关（`src/lib/services/structured-monitor.ts` 的 `isStructuredMonitorOn`）。**2026-09-27 已转正为生产默认**（用户拍板，roadmap v12；依据 report.monitor-2026-09-26/27：S1/S2 累计 40/40 cycle 零漏检、30 run 基线零误报、合并 McNemar E p_exact=0.0625）：**未设 = on**（结构化信号 S1 git-truth 完成性/S2 outputSchema 命中 → correction 直接触发纠偏且 LLM 不跑，verdict=pass 时 LLM 照跑=第二道兜底）；**仅显式 `off` 关闭**（逃生门 + p5 装置 on-llmmon 对照臂复现转正前行为用）。A/B harness 与判读报告见 experiments/p5（MONITOR_AB 门控跑批，报告效度口径见 generateMonitorReport）。
- **`EXPERIMENT_PREFLIGHT_VERIFY=on`** env 是 §3.4 S3 preflight 命令红绿灯的开关（`src/lib/services/preflight-verify.ts` 的 `isPreflightVerifyOn`，同款严格相等语义）,**生产默认未设**。设 on 时任务 completion 后约定探测该项目 package.json 的 scripts.{test,build,lint}，`npm run <key>` 执行（1A 拍板：命令永不来自 LLM；2A：Windows npm-shim 需 shell，注入面由 来源钉死+键白名单+assertVerifyKey 三层收口，exec timeout 只杀 shell 不杀孙进程树——watcher 型 script 可能残留，转正前需整树收口）；exit≠0 仅记 Task.trace event:'preflight'（3A 拍板：只采数据不纠偏）。转正或 3 个月硬时限后移出（roadmap §6）。
- **新增实验测试文件必须同步扩 `experiments/p5/vitest.config.ts` 的 include** — p5 本地 config 按**文件名模式**收集(现为 `run.test.ts`/`setup.test.ts`/`analyze-cross-batch.test.ts`/`analyze-port-replay.test.ts` 四文件),vitest v4 CLI 无 include 覆盖参数,裸跑 `npx vitest run <新文件>` 报 "No test files found"(P9 丙实测)。从仓库根跑任何 p5 测试须加 `--config experiments/p5/vitest.config.ts`(根配置 include 只有 `tests/**`,直接跑 p5 文件报 no files,P9 乙实测)。先例:analyze-cross-batch.test.ts(ac5d76c)
- **长批(>60s)偶发 vitest Temp/ssr ENOENT flake** — P8 起多次单例假红(复跑即绿);2026-09-02 T7 attempt1 升级形态:批中段 Temp 被系统清除→后续 8 run 瞬间炸(1-9ms)未执行。处置:单例失败复跑一次;**中段连炸=归档残批整批重发,勿用残批出裁决**(缺格恰可能是裁决主战场格);反复出现升 ISSUE
- 实验相关:`experiments/p5/`(独立 vitest config + 独立 DB,产物 gitignored);设计见下方「设计文档」P5/P6 链接;实验代码不动 src/ 生产路径(state-machine/chat-router 的 `isExperimentOff()` 读 env,默认 false)

### Chat API Session Lock

- 同一个 session 的 chat 请求必须串行处理（per-session lock）
- 原因：并发请求会读到过时的 phaseStep，导致同一 handler 被触发两次
- 实现：`src/lib/session-lock.ts` → `acquireSessionLock()`，chat route 和 redo API 共用
- **超时保护 fail-closed**：等待前一个请求超过 60 秒直接回 429，绝不并发；显式 waiter 队列，超时/取消的等待者从队列移除（防 A→B→C 链式排队时 B 超时导致 C 永久卡死）
- **abort 语义**：等待者 abort 只移除自己的队列项；持有者 abort 不释放锁——HTTP 断开不代表后台执行结束，锁必须由调用方的 finally 释放
- **统一释放**：拿锁后的所有提前返回/异常走 `lockHandedOff` + try/finally；一旦把锁交给 SSE stream，只由 `stream.start` 的 finally 释放（无 eventLogger 创建失败路径也要释放）
- **SSE 全局超时**：60 分钟无响应则强制关闭流；`streamClosed` 标志位防止超时后往已关闭的 controller 写入（避免锁泄漏）
- **禁止移除 session lock** — 会导致对齐流程并发 bug
- **新增 session 相关路由必须加锁** — 任何操作任务/消息的 POST 路由都必须 `acquireSessionLock(sessionId)`，否则与 chat route 并发会竞态。**例外**：`POST /api/sessions/[id]/stop` 是取消入口，不能等持锁的执行流结束；它用 `requestSessionCancel` + `cancelByOwnerSession`，DELETE 则先取消再 `waitForSessionUnlock`

### 会话取消与停止

- **HTTP 断开 ≠ 取消**：客户端 abort 只影响连接，后台执行继续，锁由 stream/route 的 finally 释放；不要用 `request.signal` 当停止信号。
- **停止/删除统一走 `src/lib/cancellation.ts`**：`requestSessionCancel(sessionId)` 置取消标记；`isSessionCancelled` 在 orchestrator 决策、对齐、执行循环、批次/任务、监控、讨论、adapter.send 重试与 spawn 前检查；取消后绝不 respawn/重试。
- **进程归属**：`ProcessEntry.ownerSessionId` = `SpawnConfig.chatSessionId`；两个 adapter 的 spawnConfig 必须透传 `chatSessionId`，否则 delete/stop 找不到进程。
- **真实退出**：`cancelByOwnerSession` → `terminateEntry`（5s 优雅 + 5s 强制）等待 `exit`/`exitCode`/`alive` 三重确认；未确认返回 `unconfirmed`，`DELETE` 回 409 且不删 DB，`stop` 回 202 且保留取消标记。
- **执行收敛**：`handleExecution` 取消时把本批 `in_progress/failed` 条件写回 `pending`，不写 completed/result、不跑监控、不 auto-done；已完成任务保留，未完成可续跑/redo。
- **删除顺序**：`requestSessionCancel` → 杀并等进程退出 → `waitForSessionUnlock`（30s）→ 清附件/影子 git → 删 DB → `clearSessionCancel`；任一步未确认不得删数据。
- **停止端点**：`POST /api/sessions/[id]/stop` 只停止不删除；确认退出且锁释放后才清取消标记（15s 上限）。前端 stop 按钮必须先 POST 该端点再 abort 本地流（abort 本身不是停止）。
- **有界清理**：`withTimeout` 的 `onTimeout` 与 `iterator.return()` 各 10s 上限；`eventLogger.flush` 5s；超时只警告，不得跳过锁释放/阻塞流关闭。`iterator.return()` 挂起或抛错不得覆盖 `TimeoutError`。

### 会话类型

- `type: 'orchestrator'` — Orchestrator 主会话，走对齐流程
- `type: 'group'` — 群聊，多 Agent 协作，通过拉群 Dialog 创建（可选 Agent）
- `type: 'private'` — 私聊，直接与单个 Agent 对话，跳过 Orchestrator

### 设计文档(必读)

- **Agent 协作 contract v1**:`docs/discussions/agenthub-contract-v1.md` — 数据流契约、可信度契约、连续性契约(决定 task.result / outputSchema / 影子 git / declaredFiles 校验等的设计)
- **v2 设计决策**:`docs/design/agenthub-v2-design-decisions.md` — 早期架构决策(混合执行层、Agent 预设池、群聊协作、工件驱动等)
- **卓越路线图**:`docs/design/roadmap-to-excellence.md` — 对标 Codeg 工程质量(v59):阶段一/阶段二收口、CI 门禁、锁队列/取消、批次审计、双维度权限、结果发布门禁、MCP 最新消息分页、v2 migration 回填、P5 路径隔离、parser CRLF/行号/metadata；Round 7 三项补修待复核
- **修复待办总表**:`docs/design/repair-backlog-2026-10-20.md` — **review**：P3 27 项均已有修复提交；Round 7 重开 #14/#21/#24 已补修，待独立复核；仅 #3（API 无认证）为已接受风险（接手先读）
- **写入点清单**:`docs/design/phase2-3.2-write-points.md` — §3.2 全部状态写点的条件写语义、竞态窗口分析、"不纳入"清单（新增写点前必读）
- **工作区与权限**:`docs/design/workspace-and-permissions.md`（CLI 实测证据：`docs/design/permission-cli-probe-2026-10-20.md`）
- **实现计划**:`docs/design/implementation-plan.md` — 8 阶段任务拆分
- **受控实验 spec 系列(P5/P6/P9)**:`docs/superpowers/specs/`(A方向状态机/2×2矩阵/三臂×强弱模型),harness 在 `experiments/p5/`,报告在 `experiments/p5/results/`
- 参考资料:`docs/reference/anthropic-scaling-managed-agents.md`、`docs/reference/multi-agent-reference.md`
- **新增功能前必须先看 contract v1**(它定义了 Agent 协作的"应然"),再看 v2 设计决策(早期架构)

### 已知功能差距

详见 `issues/ISSUE-DESIGN-未实现功能清单.md`

## API 路由（核心）

| 方法 | 路径 | 功能 |
|------|------|------|
| GET/POST/PUT/DELETE | `/api/sessions` | 会话 CRUD |
| POST | `/api/sessions/[id]/chat` | SSE 流式聊天（per-session lock，持久化事件帧带 seq） |
| GET | `/api/sessions/[id]/events` | SSE 重放端点（Last-Event-ID 补发 + 轮询增量） |
| POST | `/api/sessions/[id]/permission` | 权限交互回应 |
| GET/POST/PUT/DELETE | `/api/agents` | Agent CRUD |
| GET/POST | `/api/providers` | 服务商列表/导入 |
| GET/POST/PUT/DELETE | `/api/providers/db` | Provider 表 CRUD |
| GET/POST | `/api/config` | 通用配置 |
| GET/POST | `/api/config/orchestrator` | Orchestrator 配置 |
| POST | `/api/config/test-connection` | 连接测试 |
| POST | `/api/sessions/[id]/files/accept` | 接受 Diff 变更 |
| GET | `/api/opencode/models` | OpenCode 可用模型列表 |

完整路由详见 `src/app/api/` 目录结构。

## 运行

```bash
npm run dev     # 开发
npm run build   # 构建
```

Claude Code CLI 复用已有认证。LLM API 模式需配置 `ANTHROPIC_API_KEY`（通过 Agent 或 CC-Switch 导入）。
