# AgentHub 文档索引

## 先读（新接手 / 新会话）

- [从这里开始](START-HERE.md) — 5 分钟产品模型、调用链、12 个必读文件、“改哪里”表
- [术语表](GLOSSARY.md) — phase/State/Action、Task.status、三套 trace、correction/replan/redo
- [下一阶段 TODO](TODO-NEXT.md) — PR #2 已合入 `master`（`97a3f0c`）：Phase 2.7 U14 默认开启、Phase 2.8 ACP 三助手唯一接法、Phase 2.9/2.10、30 项底盘审查清零（`76a38fe`/`63bb917`/`b4d15e1`）、交付质量三件套（`44326c4`）、运行记录/项目记忆抽屉（`49f3c0c`/`dce8149`）、一键拓扑 `Accept All` / `Mid-flight Steer`（`33881c3`）、**B4-Go 全 OpenCode Go 零介入全栈终验（`6dd38e8`）**、小团队三件套（`7c6fffa`）、**任务 DAG + Quiet Studio P0/P1 全站升级（`b1bd0ed`/`422c5e6`）**、**Windows 一键启停/桌面图标（`4a955e1`/`0f87b02`）**、**日常桌面体验调优与 6 项主流程漏洞修复（`1f8b26a`/`2d0222f`）**、**23 项跨层接缝审计清零（`926f2ad..0f87b02`）**、**首轮存量老库硬改造压测及 5/5 缺口闭环（`8fba4e0`/`26f67f7`）**、**Phase 2.11 #1/#2/#3（`ebec634`/`86417c2`/`ababf67`，#4 已搁置）**、**运行统计重构/上半身瘦身/编排协议现代化（`bee18cc`/`ebbf585`/`d6de952`）** 及 **HomeRail 6 包 Monorepo 实战验收与 4/4 缺口闭环** 均已落地（217 文件 / 1,930 passed）
- [HomeRail 6 包 TS Monorepo 实战验收报告（2026-12-29）](reports/2026-12-29-monorepo-homerail-eval/README.md) — 基于 `master @ 661f82f` 在 506 文件 6 子包真实仓库开展 Phase 2.11 #1/#2/#3 与 `d6de952` 实战压测：全 OpenCode Go 15m39s 0 修补直达 `phase=done`（6/6 一次过 Proof + MCP 100%、`git-shared` 1.8s 初始化、外部 MCP 7/7 退出 0 孤儿、独立只读 AI 审阅官实捕 Manager 进程崩溃 DoS、4 包独立构建测试与真实 HTTP/CLI 8/8 全绿）；现场挖出 2 个 P0（`git-shared` Windows CRLF 假冲突、Monorepo `file:../` 跨包 Junction 丢失）与 2 个 P2 并已当日全量根治与补测
- [存量老库硬改造压力评测报告（面试助手，2026-12-28）](reports/2026-12-28-brownfield-interview-eval/README.md) — 基于 `master @ 73df37c` 首次对 102 文件真实存量全栈项目做零剧透跨层硬改造：全 OpenCode Go 约 40m 0 修补直达 `phase=done`，6/6 经 MCP 通道过 Proof（5/6 一次过，Task 3 增量自愈），16 份老测试 0 字节改动，独立 `pytest` 207 / `npm test` 26 / 旧版 SQLite 无损迁移 E2E 14/14 + Playwright 双视口全绿；定位 5 项老库与体验缺口并已 5/5 全部根治
- [全仓跨层接缝与演化漂移审计报告（2026-12-27，23/23 已清零）](reports/2026-12-27-cross-layer-seam-audit/README.md) — 基于 `master @ 2d0222f` 3 路并行审计 + 逐行复核定位的 23 项跨层接缝与演进漂移缺陷（8 P0 / 10 P1 / 5 P2），已全量修复并锁死（`926f2ad..0f87b02`）
- [Phase 2.10+ B4-Go 全 OpenCode Go 终验报告（2026-12-26）](reports/2026-12-26-phase210-ab-eval-b4-go/README.md) — `@ 33881c3` 全 OpenCode Go（`opencode-go/deepseek-v4.1-flash`，0 本地模型）零人工修补 + **0 次「继续执行」** 73.8m 一轮直达 `phase=done`：10/10 一次启动 Proof PASS（9/10 MCP `submit_task_result`、`spec-1..spec-6` 6/6 覆盖、`verify-*` 实跑 `browser-smoke.mjs`）、一键拓扑 `Accept All` 建分支 `agenthub/b4-go-delivery` 提交 53 文件（`master` 未动）、独立 `pytest` 480 / `vitest` 73 / build 通过、真实服务 API/SSE 与 Playwright 桌面+移动真点击 UI 冒烟 **100% 全绿（0 控制台错误 / 0 favicon 404）**
- [Phase 2.10 B2 复验报告（2026-12-25）](reports/2026-12-25-phase210-ab-eval-b2/README.md) — `5bbc272` 基线零修补实跑：7/10 业务任务 Proof PASS（0 真实业务代码失败）、`architecture.md` 14KB 落盘、OpenCode 隔离与嵌套 `node_modules` 复用生效、1800s 瞬时超时增量续跑与 2B 首次自然触发闭环；阻断于多提交 cherry-pick 冲突与 `NODE_ENV=production` 泄漏（已于 `c5303cf` 根治）
- [Phase 2.10 B3 轮复验记录（2026-12-26，外部额度阻断）](reports/2026-12-25-phase210-ab-eval-b3/README.md) — `2c85563`（代码 `c5303cf`）首次 B3 尝试：规划 12 任务（11 契约 + verify）、`architecture.md` 51KB 落盘、OpenCode 隔离 0 违规；执行第 1 个任务写完 42.9KB `docs/api-contract.md` 后被 OpenCode 免费模型工作区日额度耗尽阻断（0 completed / 1 failed / 11 pending / 0 proof，`phase=execution`），0 修补、未 Accept/未跑独立测试与全栈冒烟；外部阻断非代码回归，B3 终验待换有额度阵容或免费额度重置后重跑
- [Phase 2.10 B3-Go 正式复验报告（2026-12-26）](reports/2026-12-26-phase210-ab-eval-b3-go/README.md) — A 方案（OpenCode 角色改 `opencode-go/deepseek-v4.1-flash`，Spark 不变）零人工修补 + 1 次允许的「继续执行」到达 `phase=done`：10/10 任务 1 次启动 Proof PASS（9 代码 + 1 verify）、9/9 拓扑 Accept 200、独立 pytest 320 / vitest 120 / build 全过、真实 uvicorn+代理 API/SSE 冒烟通过；UI 冒烟发现生成应用 `CompareTray` 缺少基态 `translateX(-50%)` 导致桌面“开始对比”按钮在视口外（移动端托盘右溢 179px）与 favicon 404——AgentHub 机制通过但 UI 未全绿，不宣称全自动交付
- [全仓底盘对抗式 Code Review 报告（2026-12-26，30/30 已清零）](reports/2026-12-26-chassis-code-review/README.md) — 基于 `2c85563`/`c5303cf` 开展 3 路并行只读审计 + 源码逐行核实定位的 30 项底盘缺陷（12 P0 / 13 P1 / 5 P2），已按 Batch A（`76a38fe`）/ Batch B（`63bb917`）/ Batch C（`b4d15e1`）全部清零并用确定性集成测试锁死（`tests/chassis-batch-{a,b,c}.test.ts`，1,759 passed）
- [Phase 2.10 B1 复验报告（2026-12-25）](reports/2026-12-25-phase210-ab-eval/README.md) — `e2f25af` 基线首次 A/B 复验：3/8 任务 1 次启动即 PASS、计划一次编译通过；暴露 `architecture.md` 围栏解析丢失、OpenCode 宿主 `AGENTS.md` 泄漏触发无头截图超时与瞬时超时死锁（均已修复）
- [为什么总是做不完——根因调研（2026-12-25）](reports/2026-12-25-why-tasks-fail-root-cause/README.md) — 三次评测 20 次 Proof 失败中约 75% 非业务代码问题：失忆式多角色交接（4k–6.5k 截断/架构不落盘）+ 静态不可满足契约（文件白名单/自证需求/大任务）+ 推倒重写式纠偏；附量化证据与 P0 改进路线
- [主流多 Agent 项目差距调研（2026-12-25）](reports/2026-12-25-mainstream-multi-agent-gap/README.md) — AgentHub vs Multica / OpenHands / DeerFlow / LangGraph / CrewAI / MetaGPT / 本地 worktree 管理器：可验证交付是单点护城河，平台层/生态层/成熟度落后 1–2 代；附分层差距与 P0–P2 路线
- [双平台预跑评测（2026-12-24）](reports/2026-12-24-two-platform-prerun/README.md) — OpenCode 免费 `deepseek-v4.1-flash-free` + 本地 Spark X2.6（无 Codex）：5/5 任务 proof 退出码全 0、`VERIFY_RESULT: PASS → phase=done`；**2A/2C 实测通过，2B 未自然触发**；暴露计划契约可满足性缺口（测试验收命令未声明测试文件）需人工介入一次
- [定向跨栈回退与 Accept 闭环复验（2026-12-07）](reports/2026-12-07-targeted-rollback-eval/README.md) — `VERIFY_TARGETS` 实测命中定向重置 3/5 上游任务（保留 2 个健康后端零重跑）；4 个核心任务任务级 Accept 写回后实跑 23 pytest / 32 vitest / `vite build` 全过；当场根治 Windows CWD 孤儿进程锁目录、回退分裂态、`slotFreed` 卡死 Accept、续跑误判 `delegate` 四处隐患
- [Phase 2.9 三模型复跑评测（2026-12-06）](reports/2026-12-06-phase29-three-model-eval/README.md) — 5/5 实现任务经 `reviewing → completed` 落盘 `proof.json`（56 文件、31 pytest、7 vitest、`vite build` 退出码全 0），10+ 次清理 0 `EPERM`；`verify-*` 诚实拦下前后端 `CompareResponse` 字段偏差
- [ACP 三助手真实验收（2026-11-22）](reports/2026-11-22-acp-three-agent-acceptance/README.md) — 普通/U14 混合、逐次确认、失败重做、停止、刷新恢复、中文路径、角色改名、讨论；Codex 任意工具白名单已按 C 接受差异（仅策略提示）
- [三模型自主复刻评测（2026-11-26）](reports/2026-11-26-three-model-autonomous-eval/README.md) — **历史失败基线**：计划回退丢失后端/Codex、只读角色接写文件、无文件 completed、纠偏 `EPERM`；未进入编码
- [U14 固定输入真实 CLI 验收（2026-11-20）](reports/2026-11-20-u14-fixed-input-acceptance/README.md) — 三次全新 DB/项目、依赖链、`VERIFY_RESULT: PASS`、Accept/Reject/Rollback、analytics
- [U14 收尾批次实现与 harness（2026-11-19）](reports/2026-11-19-u14-closeout/README.md) — `VERIFY_RESULT`、双路径门禁、redo 三段清理、质量门 parity；修复前 0/3 记录
- [U14 真实 CLI golden path 报告（2026-11-19）](reports/2026-11-19-u14-golden-path/README.md) — 隔离/审查/回滚机制通过；本次系统验证未通过；analytics 基线已存；后续修复记录见报告 §8
- [功能真相](FEATURE-TRUTH.md) — README 声明的证据与已知缺口（真实 stop、U14 Diff 审查、schema 噪音、三模型复验边界）
- [Legacy Inventory](design/legacy-inventory.md) — 已退役/未接线代码清单；删除或复用前先读
- [测试地图](../tests/README.md) — core-flow / adapters / audit / ui / infra / experiments 分组

## 设计文档

- [Quiet Studio 体验升级 PRD](design/quiet-studio-ux-prd.md) — v1.1（P0 + P1 全落地：`b1bd0ed` / `422c5e6`）：柔和编辑台双主题色板、可拖宽/收起任务栏、计划确认卡与一键推进、批次完成轻播报卡、DAG 运行中节点实时工具流透视、宽屏分栏高亮 Diff、MCP 零冗余告警与全站仪表盘统一对齐
- [ACP 三助手统一接入](design/acp-agent-transport.md) — **唯一接法**；OpenCode/Claude/Codex 共用 ACP v1、恢复标识、权限/停止、MCP 转换与差异
- [任务执行契约（v1 已实现）](design/task-execution-contract.md) — **Phase 2.9**：TaskContract / Plan Compiler / Proof of Done / Resource Ownership，已落盘契约与完成证明并统一 U14 清理入口
- [U14 隔离工作区与任务级回滚](design/u14-isolated-workspace.md) — **已实现并验收 3/3，默认开启（`AGENTHUB_U14_ISOLATION=off` 可回退；固定输入真实 CLI Run6/7/8 PASS；收尾批次/质量门 parity 已完成）**：session 私有 git + task worktree、任务级 Diff/Accept/Reject/Rollback、恢复日志
- [v2 设计决策](design/agenthub-v2-design-decisions.md) — 22 项历史架构决策；#12「Orchestrator 固定 LLM API」已被 CLI-first 取代（见 CLAUDE.md）
- [卓越路线图](design/roadmap-to-excellence.md) — 对标 Codeg 的工程质量路线图（v59：CI 门禁/coverage、架构守卫、SSE 重放/取消安全、锁队列/取消、批次审计、双维度权限、MCP 最新消息分页、v2 migration 回填、P5 路径隔离、parser CRLF/行号/metadata；Round 7 三项补修待复核）
- [修复待办总表](design/repair-backlog-2026-10-20.md) — **review**：P3 27 项均已修复；Round 7 重开 #14/#21/#24 已补修，待独立复核；仅 #3 为已接受风险
- [写入点清单](design/phase2-3.2-write-points.md) — 全部状态写点的条件写语义与竞态窗口分析（§3.2 拍板）
- [工作区与权限](design/workspace-and-permissions.md) — 项目目录、权限模式、变更检测
- [实施计划](design/implementation-plan.md) — 8 阶段任务拆分
- [对齐流程](design/alignment-flow-plan.md) — Orchestrator 智能编排对齐流程
- [cc-connect Agent 参考](design/cc-connect-agent-reference.md) — cc-connect 架构借鉴
- [权限模型 CLI 探针](design/permission-cli-probe-2026-10-20.md) — Claude 2.1.270 / OpenCode 2.0.27 双维度权限实测
- [P2-03 完成记录](design/handoff-2026-10-20-p2-03.md) — stop/DELETE 场景记录（`31c5946`）；F5 并发 DELETE 已由 `95e0755` 闭环
- [P2-07 完成记录](design/handoff-2026-10-20-p2-07.md) — 拿锁后重读 session 快照（`d2fb158`）
- [P2-12 完成记录](design/handoff-2026-10-20-p2-12.md) — seq 分配、SSE in-flight 与 per-session 共享写链（`61f5b0d` + `1de1fbc`）
- [P3 #8 完成记录](design/handoff-2026-10-21-p3-08.md) — files symlink 路径逃逸 + 固定根 junction（`b24a6d7` + `6e7ea3a`）；P3 #9 已由 `9931fa8` 闭环，P3 #10 已由 `4e869a9` 闭环，P3 #12 已由 `b017152` 闭环，P3 #5/#14/#15/#16/#17/#18 已由 `b4fa42a` 闭环，P3 #21–#27 已由 `6198d62` 闭环
- [P3 #12 完成记录](design/handoff-2026-10-21-p3-12.md) — 四处 `transitionPhase` 返回值检查（`b017152`）
- [安全/API 六项完成记录](design/handoff-2026-10-21-api-validation.md) — #5/#14/#15/#16/#17/#18（`b4fa42a`）；#3 保持已接受风险
- [P3 #21–#27 交互完成记录](design/handoff-2026-10-21-ui-fixes.md) — 会话复位、权限入口、附件并发、setup/provider、Dialog 可达性、poller 刷新（`6198d62`）
- [P3 #28 MCP DATABASE_URL 完成记录](design/handoff-2026-10-21-p3-28.md) — 主进程 DATABASE_URL 透传与相对路径绝对化（`2a71253`）
- [P3 #29–#36 完成记录](design/handoff-2026-10-21-p3-29-36.md) — P3 收尾批次：最新消息分页、seed exitCode、v2 migration 回填、P5 路径隔离、CI coverage、文档核对、parser 三缺陷
- [Round 7 复核补修记录](design/handoff-2026-10-21-round7.md) — **当前待复核入口**：#21 旧会话异步状态、#24 手动草稿连接测试、#14 实际请求体上限
- [P3 剩余 7 项一次性修复交接](design/handoff-2026-10-21-remaining.md) — 历史任务说明（已完成，保留根因与验收口径）
- [2026-10-19 Batch 0 交接](design/handoff-2026-10-19-batch0.md) — 历史交接：锁队列/取消/审计/权限/发布门禁；当前任务以修复待办总表为准

## UX 改造（2026-11）

- [UX TODO](TODO-ux.md) — **2026-11-04 状态**：U1–U13 已完成（Markdown/协议标记、会话 Header、系统事件抽屉、Task 面板、OpenCode 权限、角色身份、会话管理、视觉层级、Agent 状态、耗时/等待态、首次引导、历史消息卫生、Golden path 回归）；U14–U15 为 P2 架构遗留
- [3 分钟 Demo 脚本](demo-3min.md) — 固定用例、时间轴、旁白、点击路径与应急
- [3 分钟演示视频](demo/agenthub-demo-3min.mp4) — 2:03，中文旁白；封面 [poster.jpg](demo/poster.jpg)
- [架构拆解图](diagrams/agenthub-architecture.html) — 可编辑 HTML；[PNG](diagrams/agenthub-architecture.png) 2880×2200（2x）

## 参考资料

- [Anthropic Managed Agents](reference/anthropic-scaling-managed-agents.md) — Anthropic 官方文章摘要
- [多 Agent 技术方案](reference/multi-agent-reference.md) — AutoGen/CrewAI/LangGraph 对比
- [cc-connect 可借鉴模式](reference/cc-connect-multica-borrowable-patterns.md) — Session TryLock 等模式分析

## 审查报告

- [2026-12-27 全仓跨层接缝与演化漂移审计（23/23 已清零：8 P0 / 10 P1 / 5 P2）](reports/2026-12-27-cross-layer-seam-audit/README.md) — 3 路并行审计 UI↔API、Auth/Config/Launcher、编排↔U14 生命周期接缝，已于 `926f2ad..0f87b02` 全部修复并由 `tests/cross-layer-seam-batch{1,2,3}.test.ts` 锁死
- [2026-12-26 全仓底盘对抗式 Code Review（30/30 已清零）](reports/2026-12-26-chassis-code-review/README.md) — 3 路并行审计 + 逐行核实 30 项真实缺陷（12 P0 / 13 P1 / 5 P2），已于 Batch A（`76a38fe`）/ Batch B（`63bb917`）/ Batch C（`b4d15e1`）全部修复并由确定性集成测试锁死
- [2026-06-25 审查验证结果](reports/2026-06-25-verified-findings.md) — 6维度并行审查94项发现,验证后20项真实问题(误报率79%→21%),含修复方案和代码示例
- [2026-06-23 post-contract-v1 隐患审查](reports/2026-06-23-post-contract-v1-audit.md) — 6/15 后 15 个 commit 用 3 个 subagent 六层标准审查,21 项发现(5 ❌ + 16 ⚠️),含修复进度更新和已评估不实施清单
- [2026-06-22 全量代码审查](reports/2026-06-22-code-review.md) — 6 模块并行 + 对抗性验证(19 agent),48 项问题(4 P1 + 25 P2 + 19 P3)
- [全面代码审查报告](reports/CODE_REVIEW_REPORT.md) — 2026-06-06,安全/架构/性能/代码质量/API 四维度审查
- [测试清单](reports/TEST_CHECKLIST.md) — 测试用例清单

## Contract 与规约

- [Agent 协作 Contract v1](discussions/agenthub-contract-v1.md) — 核心协作契约(§1.1 数据流 + §1.2 可信度 + §1.3 连续性)
- [2026-06-23 协作 contract 讨论](discussions/2026-06-23-collaboration-contract.md) — contract v1 设计讨论原始记录

## QA 报告

报告存放在 `qa-reports/` 目录：

- 2026-06-09 Playwright QA — 无头浏览器测试：Provider导入✅、同平台多Agent协作✅、跨平台协作✅、消息发送✅，健康评分90/100（报告未纳入仓库）
- [2026-06-08 综合E2E测试](qa-reports/2026-06-08-comprehensive-e2e.md) — 45项测试，40通过(88.9%)，发现2个Bug：API密钥未掩码🔴 GBK编码乱码🟡
- [2026-07-19 Playwright E2E 协作测试](qa-reports/2026-07-19-playwright-e2e-collaboration.md) — 协作链路 E2E
- 2026-06-07 早期 QA 截图 — 20+ 截图覆盖全部功能；截图未纳入仓库

归档报告见 `qa-reports/archive/`（2026-05-22 ~ 2026-05-24 早期报告）。

## 已归档文档

存放在 `archive/` 目录，按生命周期分类：

- `archive/已实施/` — 已完成的计划和重构方案
- `archive/已弃用/` — 已废弃的设计和计划
- `archive/参考报告/` — 外部分析报告和参考资料

## 项目根目录文档

- [README.md](../README.md) — 项目说明和快速开始
- [PROGRESS.md](../PROGRESS.md) — 项目进度
- [CLAUDE.md](../CLAUDE.md) — AI 协作规则和项目速查
- [AGENTS.md](../AGENTS.md) — Agent 协作规则与项目速查
