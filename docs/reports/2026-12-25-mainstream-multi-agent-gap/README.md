# AgentHub vs 主流多 Agent / Coding Agent 项目差距调研（2026-12-25）

> 口径：第三方项目的 star、能力与定位来自其官方 README / 文档 / 2026-12 的公开检索结果，**未逐项做本机实测**；AgentHub 的能力来自本仓库代码、测试与 [`2026-12-24 双平台预跑报告`](../2026-12-24-two-platform-prerun/README.md)。star 数为 2026-12-25 前后快照，会快速变化。
>
> 调研对象：Multica、OpenHands、DeerFlow 2.0、LangGraph / Deep Agents、CrewAI、MetaGPT、AutoGen（已归档）、本地 worktree 管理器（Vibe Kanban / Claude Squad / Conductor）。

## 0. 一句话结论

**AgentHub 不是"多 Agent 做得不够"，而是"单点做得深、平台做得浅"：它在"TaskContract → Proof of Done → 隔离 worktree → 定向回滚 → 审计/过程挖掘"这条可验证交付链上比多数开源多 Agent 项目更严谨，但整体仍是单用户、本地、单进程、3 个 CLI、零生态的个人项目；相比 Multica / OpenHands / DeerFlow 这些 2026 主流产品，平台层（多用户/多机/队列/沙箱）、生态层（CLI/集成/记忆/技能/自动化）和工程成熟度（分发/文档/社区）落后约 1–2 代。**

## 1. 调研对象现状快照（2026-12）

| 项目 | 类别 | 规模/成熟度（快照） | 核心形态 | 值得注意的能力 |
|---|---|---|---|---|
| **AgentHub**（我们） | 本地多角色编码编排 | public 仓库，**0 star / 0 fork**（创建 2026-06，最后 push 2026-12-13）；233 个 src 文件、181 个测试文件 / 1,624 tests；CI 仅 `windows-latest`；MIT | Next.js 16 + TS + Prisma/SQLite；聊天驱动 Orchestrator → PM/架构师/前后端/测试；ACP 接 3 个 CLI | TaskContract / Plan Compiler / Proof of Done / U14 worktree + Accept·Reject·Rollback / 系统验证 + `VERIFY_TARGETS` 定向回滚 / 2A 跨栈契约 / 2C 并发 + 后台接管 / 过程挖掘（DFG/conformance） |
| **Multica**（multica-ai/multica） | 团队 coding-agent 工作台 | **约 61.8k star / 8.1k fork**（2026-12-25）；Go + Next.js + PostgreSQL 17（可选 Redis）；多语言文档 + Discord；source-available（Apache 2.0 + 附加条件） | 共享看板：issues 分派给 agent，本地 daemon 在用户机器上调用已有 CLI；Web/Desktop/Mobile + CLI/API/MCP | **31 个 agent CLI**（Claude Code/Codex/Cursor/Copilot/OpenCode/Antigravity…）；daemon+runtime 池；Squads（leader 路由）；Skills；Autopilots（cron/webhook）；运行中 Steer；execution log 回放；重试/超时；usage/cost 分析；GitHub/GitLab/Gitea/Forgejo；Slack/Lark/DingTalk/WeCom/Telegram/微信；workspace 角色/access scope；Docker Compose/Helm 自托管 |
| **OpenHands** | 自治编码代理平台 | **约 94k+ star**（2026-11）；MIT 核心 + 企业版；Agent Canvas / Cloud / Enterprise 多产品线 | Agent Canvas 工作区 + Software Agent SDK + Agent Server；自研 agent 与 ACP 接入的 Claude Code/Codex/Gemini CLI/Pi/OpenCode 并存 | Docker/远程沙箱；Automation Server（schedule/webhook/Slack/GitHub/Linear）；skills / plugins / MCP；subagents + critic；context condenser + persistent memory；企业 SSO/RBAC/预算/K8s；npm/npx/Docker 安装 |
| **DeerFlow 2.0**（bytedance/deer-flow） | 长任务 super agent harness | **约 86k star**（2026-12）；MIT；LangGraph/LangChain 构建 | lead agent + 按需 subagents；文件系统/记忆/技能/沙箱；SQLite/PostgreSQL 持久化 | Docker/K8s 沙箱；技能（Markdown+YAML，可自进化）；DeerMem 长期记忆；MCP；IM 渠道；scheduled tasks；GitHub webhooks；`batch_task` 持久 SQL 队列（并发/重试/重启恢复）；Agent Teams；ACP 调用外部编码 agent |
| **LangGraph / Deep Agents** | 编排运行时 / harness | LangGraph **约 46.8k star**、Deep Agents **约 32.2k star**；MIT；LangSmith 商业观测/部署 | 图状态机运行时 + 之上的 batteries-included agent harness | durable execution + checkpointer 断点续跑；HITL `interrupt()`；short/long-term memory；subgraphs/子代理；Deep Agents 带 planning、虚拟文件系统、skills、异步 subagents 中途 steering |
| **CrewAI** | 角色型多 Agent 框架 | **约 61.4k star**（2026-11-30，1.15.47）；MIT；PyPI 月下载约 247 万 | Crews（角色自主协作）+ Flows（事件驱动确定性流程） | memory（2026 认知记忆：encode/consolidate/recall/forget）、knowledge、guardrails、HITL `@human_feedback`、checkpoint、MCP/A2A；商业化 AMP/Frontier 提供 RBAC/SSO/触发器/控制面（仅托管侧） |
| **MetaGPT** | SOP 软件公司多 Agent | **约 71.9k star**；MIT；**已停滞**：最后 release v0.8.2（2025-03-09），最后 push 2026-01-21；商业产品 MGX 已改名 Atoms | 角色 SOP（PM/架构师/项目经理/工程师/QA）+ 共享消息池发布订阅 | 结构化中间产物（PRD/设计/任务/代码/测试）、Data Interpreter、RAG、AFlow；热度高但开源主线已休眠 |
| **AutoGen**（Microsoft） | 对话式多 Agent 框架 | **已归档**（2026）；继任者 Microsoft Agent Framework（2026-04 GA） | 多 Agent 对话/GroupChat | 不建议新项目使用，仅存量迁移参考 |
| **本地 worktree 管理器** | 并行编码体验层 | Vibe Kanban 约 29k star（Apache-2.0，Bloop 2026-04 关停后社区维护）；Claude Squad 约 8.9k（AGPL）；Conductor（闭源 Mac 应用，并 Meta 后动荡）；cmux 约 28.6k；Paradev 约 16k | 每个任务一个 git worktree + 终端/看板 + diff 审查，人工合并 | Kanban 分派、行内 diff 评论、PR/CI、桌面/移动端体验；**共同边界：worktree 只是开发隔离，不是安全边界** |

## 2. 能力对比矩阵

图例：✅ 完整/成熟　🟡 部分/有短板　❌ 没有

| 维度 | AgentHub | Multica | OpenHands | DeerFlow 2.0 | 框架（LangGraph/CrewAI/MetaGPT） |
|---|---|---|---|---|---|
| 目标用户/部署 | 单用户本地（无认证） | 团队 + 自托管/云/桌面/移动 | 个人→企业（本地/Docker/K8s/云） | 自托管长任务 | 开发者库/SDK |
| 编排范式 | 聊天对齐 → 架构师计划 → DAG 任务 → 验收 | 看板 issue 指派 + Squads 路由 + Autopilot | 会话/多会话 + Automations | lead agent + 子代理 + 定时/事件 | 图/角色 Crew/SOP 流水线 |
| Agent/模型接入 | **3 个 CLI（ACP）** | **31 个 CLI** + 自带模型/自定义 runtime | 自研 agent + ACP 多 CLI + 任意 LLM | 任意 OpenAI 兼容模型 + ACP 外部 agent | 任意 LLM/tool calling |
| 并行/调度 | 单会话 ≤3 任务 + 内存 semaphore | 多 runtime/多机队列、并发限制、租约心跳 | 多会话并行、多后端 | 子代理并行 3 个/批 + `batch_task` 持久队列 | 图并行/异步子代理/层级 Crew |
| 计划/契约 | **🟡→✅ 独有 TaskContract + Plan Compiler + 契约落盘/hash 校验**（但可满足性校验有缺口） | issue 即任务描述，无正式任务契约 | 对话内规划，无独立契约文件 | 计划工具 todo，无跨阶段契约 | 任务/状态 schema 由开发者定义 |
| 完成判定 | **✅ 独有 Proof of Done：文件存在 + 三态 diff + blocked_reason + schema + 验收命令真实退出码 + proof.json + 系统验证门禁** | 明确"run 完成 ≠ issue 完成"，靠人工 review gate | 完成靠 agent 结束/测试/critic 评估 | 以最终回复/产物为主 | 任务输出/评测/guardrail，无统一"交付证明" |
| 隔离/沙箱 | worktree + 文件边界审计 + 进程树回收（**无容器/VM**，Codex 工具限制仅提示） | 本地 daemon 在用户机器执行（非沙箱），多 workspace 隔离 | **Docker/远程容器沙箱**，企业 K8s | **本地/Docker/K8s 沙箱** | 不管执行环境（SDK 自带/自行提供） |
| 持久化/恢复 | SQLite + 启动 reconcile + 进程内 SessionRunner（非持久队列） | PostgreSQL + daemon 重连/轮询兜底 + queue/lease | Agent Server 持久化对话 + 沙箱 | LangGraph checkpoint + SQLite/PG 队列 | **LangGraph checkpointer 断点续跑**；CrewAI checkpoint |
| 人机协作 | 计划审批 + 权限确认 + 任务级 Diff Accept/Reject/Rollback | 看板/评论/收件箱/Steer/审查门禁/团队共享 | 会话 + critic + 审批/多用户 | 澄清卡片 + 网络/工具审批 + HITL | LangGraph `interrupt()` + 改状态；CrewAI `@human_feedback` |
| 运行中控制 | stop/权限/queued（无运行中追加指令） | **Steer / Add to current run**（多 CLI 支持） | 对话中断/继续 | Stop 中断后重试；ACP 权限可配置 | Deep Agents 异步子代理中途 steer/cancel |
| 自动化触发 | ❌ 仅手动聊天 | **cron/webhook/issue wakeup/事件触发** | **schedule/webhook/Slack/GitHub** | **scheduled tasks + GitHub webhooks + IM** | 代码自行驱动；CrewAI AMP 有 triggers |
| Git/CI 集成 | 本地 worktree；无托管平台 API | GitHub/GitLab/Gitea/Forgejo | GitHub/GitLab 等 + 企业 Jira/Azure DevOps | GitHub webhooks | 无（开发者自写） |
| IM/通知 | ❌ | Slack/Lark/DingTalk/WeCom/Telegram/微信 | Slack/GitHub/Notion/Linear | 飞书/Slack/Telegram/Discord/DingTalk/微信 | 无（自建） |
| 记忆/技能 | ❌ 无平台级记忆/技能/知识库 | Skills（团队复用 playbook） | skills / plugins / persistent memory / condenser | **自进化 skills + DeerMem 长期记忆 + 知识检索** | **LangGraph/Deep Agents memory+skills；CrewAI 认知记忆/知识；MetaGPT RAG** |
| 多用户/权限 | **❌ 无认证、单用户** | workspace/roles/access scopes/token/自托管 | 企业 SSO/RBAC/预算/多租户；开源版单用户 | 自托管（依赖入口安全） | 不管；CrewAI AMP 有 RBAC/SSO |
| 可观测性 | ✅ 事件落库/SSE 重放/任务 trace/decisionTrace/**过程挖掘（DFG/conformance）**；❌ token/成本 | execution log 回放/usage/cost 分析/inbox | 事件流/conversation/critic 展示/telemetry | 线程/子代理历史/证据决策 | LangSmith/OTel/CrewAI traces（多为商业或自接） |
| 扩展性/SDK/API | 内部 MCP server + 本地 HTTP API（无认证、无 SDK/CLI/对外 MCP） | CLI/API/MCP/技能/多渠道 | **Python SDK + Agent Server REST/WS + ACP** | Python client + 插件/skills/MCP | 各自 SDK/生态 |
| 分发/部署 | `git clone + npm run dev` | npm/脚本/Desktop/Cloud + Docker Compose/Helm | npm/npx/Docker/桌面/云/K8s | Docker/本地 | pip/npm 库 |
| 工程成熟度 | 1,624 tests、架构守卫、详实中文文档；单平台 CI；无 release/Docker | 多语言文档、测试、每周发布 | 成熟社区、多产品线、企业版 | 活跃社区、文档/指南丰富 | 成熟框架与生态 |
| 社区/生态 | **0 star / 0 fork**，单维护者 | 6 万+ star、Discord、贡献者众多 | 9 万+ star、企业客户 | 8 万+ star、社区活跃 | 数万 star、教程/集成海量 |

## 3. AgentHub 真正领先/有差异化的部分（不要妄自菲薄）

1. **交付证明语义最严格**：任务不是"agent 说完了"就 `completed`，而是 `reviewing` 后经 `verifyTaskProof` 校验真实文件、diff、`blocked_reason`、schema、验收命令真实退出码，落盘 `proof.json`，再过系统验证门禁。对比之下，Multica 明确说"run Completed 只代表一次运行结束，不等于 issue 完成"，靠人审查；CrewAI/MetaGPT 依赖任务输出或评测；OpenHands/DeerFlow 有测试、critic、sandbox，但没有同等的"每任务契约 + 证明文件 + 退出码 + 文件边界审计"。
2. **任务级隔离审查与可逆回滚**：U14 私有 git worktree + 任务级 Diff/Accept/Reject/Rollback + 操作日志崩溃恢复；多数多 Agent 框架直接改工作区，本地 worktree 管理器（Vibe Kanban 等）有 worktree 但不做系统性回滚。
3. **跨栈协作的工程化**：2A 共享契约守卫 + 上游真实签名骨架注入；2B 跨任务 `blocked_reason` 定向回滚；`VERIFY_TARGETS` 只重置失配上游、保留健康任务——这是 2026-12-24 预跑与 12-07 复验里真实跑过的能力。
4. **编排过程可分析**：`decisionTrace`、状态机转移约束、DFG/conformance 过程挖掘，在开源多 Agent 产品里较少见（LangSmith/CrewAI 有 tracing，但流程挖掘视角独特）。
5. **本地、轻量、Windows 原生、零基础设施**：SQLite 单文件 + 本机 CLI，无需 Docker/Postgres；对个人 Windows 开发者比 Multica 自托管、OpenHands Docker、DeerFlow 依赖栈更轻。
6. **许可宽松**：MIT；Multica 是 source-available（Apache 2.0 + 托管/商用嵌入附加条件），AgentHub 在许可上更自由（前提是成熟度补上）。

## 4. 主要差距（按层）

### 4.1 平台/产品层（与 Multica 差距最大）
- **没有团队协作面**：没有 issue/看板/项目/收件箱/评论上下文串；只有"会话 + 会话内任务板"。
- **没有多用户与权限**：README 明确"无认证、本机单用户"；无工作区、角色、访问范围、成员管理、审计导出；连局域网共享都不安全。
- **没有多机/团队 agent 池**：agent 只能跑在本机；没有 daemon/runtime 概念（Multica 的 daemon 可连接任意机器并注册 31 种 CLI；OpenHands 可接远程 Agent Server/Docker/K8s）。
- **没有多端**：只有浏览器 Web；无桌面端、移动端、对外 CLI、对外 API/SDK、对外 MCP 控制接口。
- **没有通知与协作通道**：无 Slack/Lark/DingTalk/飞书/Telegram 等触发与回传，无 inbox 催办。

### 4.2 运行时与可靠性层
- **单进程 + SQLite + 内存锁**：2C 的 `SessionRunner`/`SessionEventBus` 只解决"HTTP 断开不杀执行"，不是持久化执行队列；进程崩溃/机器休眠后只能靠启动 reconcile 和人工"继续执行"，没有 Multica 的 queue/lease/heartbeat、LangGraph 的 checkpoint 断点续跑、DeerFlow 的 SQL `batch_task`、OpenHands 的 Agent Server 级持久化。
- **运行记录模型偏弱**：Task 只有一行状态 + trace/correctionCount；没有不可变的 Run/Attempt 历史（Multica 每次触发创建独立 run 且永不覆盖），也缺少自动重试/退避策略。
- **刚实测暴露的可靠性缺口**：计划契约可满足性未校验（`pytest`/`npm test` 验收命令未要求声明测试文件、前端缺 `index.html` 等）、不可满足契约纠偏死循环、`redo` 传 `declaredFiles` 丢验收命令、依赖块截断（13782→4360 字符）、超时误报事件——都是"单点工具"迈向"可信平台"的硬伤。
- **没有沙箱与资源硬边界**：worktree 只是代码隔离，不是安全边界；无 Docker/VM/Job Object，agent 仍可读宿主 `~/.ssh`、环境变量；Codex 工具白名单按方案 C 仅策略提示。对比 OpenHands（Docker/K8s 沙箱）、DeerFlow（本地/Docker/K8s）、Multica（明确安全模型与任务级临时凭据）。
- **没有成本/用量遥测**：无 token、耗时、成本聚合，无预算上限/熔断；Multica 有 per-run/per-agent/per-issue usage，CrewAI/LangSmith/OpenHands 均有 traces/cost/telemetry。
- **模型/CLI 面窄**：仅 3 个 ACP CLI（Claude Code/OpenCode/Codex），且全部要求本机已登录；Multica 31 个 CLI，OpenHands 同时支持自研 agent 与 ACP 多 CLI，DeerFlow 支持任意 OpenAI 兼容模型。

### 4.3 上下文、记忆、技能层
- **平台级记忆/知识为零**：没有跨会话长期记忆、项目知识库/RAG、上下文压缩（全靠各 CLI 自身），重复任务每次从零解释。
- **没有技能体系**：Multica Skills、Deep Agents/OpenHands skills、DeerFlow 可自进化 skills、CrewAI knowledge、MetaGPT RAG；AgentHub 只有角色 systemPrompt + 项目目录。
- **任务间上下文传递粗糙**：`<dependency>` 注入会被截断（上一节实测），且没有结构化摘要/检索/压缩策略。

### 4.4 人机协作与交互层
- **运行中无法"带方向"**：不能给正在执行的 agent 追加指令/修正方向（只能 stop、权限应答或等下轮）；Multica 支持 Steer/Add to current run，Deep Agents 异步子代理支持 mid-flight steering。
- **缺评审工作流**：没有行内 diff 评论、PR 创建/CI 状态检查、审查意见回流为任务纠偏；只有任务级 Accept/Reject/Rollback。
- **缺 inbox/评论/多端同步**：单人浏览器内体验完整（SSE 重放、刷新/多标签接管做得不错），但离团队协作很远。

### 4.5 安全与治理层
- 无认证/SSO/RBAC/租户隔离/配额/预算/密钥保险库；agent 密钥直接保存在本地 DB（或依赖 CC-Switch/CLI 登录）；无审计导出。
- 对比 Multica：workspace 角色、agent access scopes、任务级临时凭据、self-host 安全模型；OpenHands Enterprise：SSO/RBAC/预算/审计；CrewAI AMP：策略控制面（但只覆盖 AMP 运行时）。

### 4.6 生态、文档、分发、社区
- **分发**：仅 `git clone + npm install + prisma db push + npm run dev`；无 Docker/Helm/一键安装/桌面/移动/CLI/发布包；CI 仅 Windows。
- **文档**：中文为主，质量高但缺英文/多语言、缺公开 API/SDK 文档、缺视频/教程生态；Multica/OpenHands/DeerFlow 均多语言文档 + 社区。
- **社区**：GitHub 0 star / 0 fork（2026-12-25 API），单维护者；对照 Multica 6 万+、OpenHands 9 万+、DeerFlow 8 万+、LangGraph/CrewAI/MetaGPT 数万级。
- **扩展生态**：无插件市场、无自定义 agent 分享、无第三方集成目录、无公开 SDK；只有内部 MCP server 与本地 HTTP API。
- **稳定性信号**：对手也在洗牌——MetaGPT 开源停滞、AutoGen 归档、Vibe Kanban 公司关停后社区维护、Conductor 并入 Meta 后动荡——说明"单点工具"风险高，但也说明 2026 的赢家是**团队工作台（Multica）、平台型编码代理（OpenHands）、通用长任务 harness（DeerFlow）**这类完整系统。

## 5. 与直接竞品的错位判断

- **vs Multica**：不要比 31 CLI、团队看板、移动端；AgentHub 的差异点是"本地 + 可验证交付/回滚/审计/过程挖掘"。但如果目标是团队使用，认证、多机 runtime、PR/IM 集成缺一不可，否则会被 Multica 直接覆盖。
- **vs OpenHands**：OpenHands 是"强单 agent/多 agent + 沙箱 + 多后端 + SDK/自动化"；AgentHub 是"多角色计划 + 契约/证明"。值得借：Docker 沙箱、持久化 Agent Server、Automation（schedule/webhook）、skills/context condenser、critic 展示。AgentHub 比它多：PM/架构师/计划编译/任务级 U14 回滚/Proof of Done。
- **vs DeerFlow**：DeerFlow 面向长任务通用 harness（研究/编程/内容），lead+subagents、Docker/K8s 沙箱、skills、长期记忆、IM/定时/GitHub 事件、持久 SQL 队列。AgentHub 更聚焦软件工程多角色协作与代码审查；DeerFlow 的持久队列、技能/记忆、安全沙箱值得抄。
- **vs LangGraph/CrewAI/MetaGPT/AutoGen**：不在同一层。AgentHub 不应重写通用 graph/workflow engine（与现有"不引入通用 workflow engine / 新 DSL"红线一致）；借 LangGraph 的 durable execution/checkpoint/HITL 思想和 CrewAI 的 guardrail/memory 即可。MetaGPT/AutoGen 的疲态说明"多角色 SOP/对话框架"热度退潮，真实编码 CLI 工作台更代表 2026 主流。
- **vs 本地 worktree 管理器（Vibe Kanban/Claude Squad/Conductor）**：AgentHub 功能更重（计划/契约/证明/回滚/审计），但对方在并行工作区、diff 行内评论、PR/CI、桌面/移动体验上更顺手。AgentHub 若坚持"本地个人/小团队"，可凭"可验证交付"形成差异化护城河。

## 6. 建议路线（按 ROI 排序，不横向铺开）

### P0（近期，巩固护城河 + 补齐可靠性）
1. **修刚暴露的交付可靠性问题**：Plan Compiler 可满足性校验（`pytest`/`npm test` 必须声明测试文件；Vite build 需入口文件）；不可满足契约快速失败；`redo` 传 `declaredFiles` 保留验收命令；依赖块截断治理（按文件配额或摘要）；超时事件顺序；补回归测试。
2. **不可变 Run/Attempt 记录 + 用量遥测**：每次执行/重试独立记录（状态、耗时、模型、验收命令结果、ACP usage）；区分"Run 完成"与"任务交付证明通过"；任务卡/报告展示；有 token/cost 就聚合成本并支持预算上限。
3. **持久化任务队列与恢复**：把内存 SessionRunner 升级为 SQLite 落盘的 run 状态机（queued/running/reviewing/retrying/cleanup_pending），配 lease/heartbeat、自动重试退避、崩溃后自动恢复；这是从"个人脚本"到"可信运行时"的关键一步。
4. **项目级记忆/技能最小闭环**：复用 `.claude/skills`/`AGENTS.md` 等既有约定或引入 `.agenthub/skills`；任务经验摘要落库 + SQLite FTS5 检索并注入后续任务；先把"重复解释"降下来。

### P1（中期，从本地工具到可信团队工具）
5. **认证 + 最小 RBAC + 工作区**：至少本机 token/局域网可安全暴露；角色（owner/member/guest）与 agent 运行权限；为后续多人共用打底。
6. **远端 runtime / 多机执行**：参考 Multica daemon（WebSocket 长连 + 轮询兜底 + 任务级临时凭据）或 OpenHands Agent Server，把 worktree 执行下沉到可注册的 worker；从"单机串行/≤3 并发"变成"多机并行"。
7. **Git/CI 与通知集成**：U14 Accept 可生成分支/PR、等待 CI、回流失败检查为纠偏；Slack/Lark/飞书 webhook 通知与远程 Steer；行内 diff 评论。
8. **容器沙箱可选后端**：至少 Docker 每会话/每任务沙箱；Windows Job Object 排期；对外明确"worktree 不是安全边界"。
9. **技能/工具/API 生态**：对外 REST API（带认证）+ CLI/SDK；技能目录与自定义 agent 模板；把内部 MCP server 扩展为可被外部 agent 调用的控制面。

### P2（长期，谨慎投入）
10. 多租户 SaaS、移动端、IM 全渠道、Autopilot 市场、31 CLI 全适配：只有在明确做团队产品后再投入；否则保持"本地个人/小团队 + 可验证交付"定位，优先接 ACP 生态（Gemini CLI/Pi/OpenCode 等），不追数量。
11. 不要把 AgentHub 做成通用 workflow engine 或 AutoGPT 式研究框架；保持"编码任务执行与交付验证"的焦点。

## 7. 结论

- **AgentHub 的独特价值是"可验证交付"**：`TaskContract + Plan Compiler + Proof of Done + 文件边界审计 + 任务级隔离/回滚 + 定向回滚 + 过程挖掘` 这套组合，在本次调研的开源项目里没有完全对位的替代；这是应该继续加厚并对外讲清楚的护城河。
- **最大差距是"平台化与生态"**：多用户/RBAC、多机运行时与持久队列、沙箱、记忆/技能、Git/IM/自动化集成、分发与社区——与 Multica/OpenHands/DeerFlow 相比是体系性差距，不是补几个功能点就能追平。
- **本次实测同时说明"深"也没到位**：计划可满足性、纠偏死循环、redo 丢验收命令、依赖截断等可靠性问题说明交付闭环还需打磨；在修好这些之前，"可验证交付"还只是潜力而非成熟卖点。
- **推荐定位**：不做"大而全的多 Agent 平台"，先做"**本地优先、可验证交付的多 Agent 编码编排器**"——以 P0 四项把可靠性和护城河做硬，再按 P1 逐步补团队化与集成；横向铺 31 CLI/移动端/多租户留给明确的产品化阶段。

## 8. 参考来源（2026-12-25 访问）

- Multica: <https://github.com/multica-ai/multica>（README、star 快照），<https://multica.ai/docs/how-multica-works>，<https://multica.ai/docs/developers/architecture>，<https://multica.ai/docs/tasks>，<https://multica.ai/docs/agents>，<https://multica.ai/docs/daemon-runtimes>，GitHub API `repos/multica-ai/multica`
- OpenHands: <https://docs.openhands.dev/overview/introduction>，<https://github.com/OpenHands/OpenHands>，<https://www.openhands.dev/blog/use-any-coding-agent-in-openhands-with-acp>，<https://www.openhands.dev/blog/openhands-product-update---may-2026>，<https://docs.openhands.dev/sdk/arch/overview>
- DeerFlow: <https://github.com/bytedance/deer-flow>，DeerFlow 2.0 架构/第三方拆解（guancyxx.cn、multiagentguide.top、VentureBeat 2026-03）
- LangGraph / Deep Agents: <https://github.com/langchain-ai/langgraph>，<https://docs.langchain.com/oss/python/deepagents/overview>，<https://github.com/langchain-ai/deepagents>
- CrewAI: <https://github.com/crewAIInc/crewAI>，<https://docs.crewai.com/>，Ry Walker Research 2026-11-30，CrewAI Cognitive Memory 博客 2026-03
- MetaGPT: <https://github.com/FoundationAgents/MetaGPT>，Edgepedia / tomrochette.com / AInnect 2026 状态记录；AutoGen 归档与 Microsoft Agent Framework 继任（amux.io / output.ai 2026-11 对比）
- 本地 worktree 管理器: gitta.io 2026-10-21、flockvm.com 2026-11-10、llmbestvalue.com 2026-12-05、chasekeating.com 2026-11-24 对比
- AgentHub 自身: 本仓库 `README.md`、`docs/FEATURE-TRUTH.md`、`docs/design/task-execution-contract.md`、`docs/reports/2026-12-24-two-platform-prerun/README.md`、`src/` 代码与测试；<https://api.github.com/repos/hhhhhhh520/agenthub>（0 star / 0 fork，2026-12-25）
