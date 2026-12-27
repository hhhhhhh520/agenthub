# AgentHub「Quiet Studio · 柔和编辑台」体验升级 PRD

> 版本：v1.1 · 日期：2026-12-26 · 状态：P0 + P1 已全部落地
> 方向确认：用户选定 **风格 1（Quiet Studio · 柔和编辑台）**，在保持现有可靠多 Agent 编排内核与经典三栏心智模型的前提下，全面升级视觉质感、信息层级与日常操作顺手度。

---

## 1. 背景与核心痛点

基于 2026-12-26 B4-Go 全栈 100% 全绿终验现场与真实 `/chat` 界面审计，AgentHub 当前处于「工程底盘 90 分、产品包装 60 分」的状态，日常使用存在 6 个明确摩擦：

1. **视觉模板感重**：沿用默认黑白 shadcn 中性灰 + 满屏高饱和彩色气泡，缺乏统一表面层次与品牌主强调色。
2. **架构师长文砸屏且暴露机器指令**：架构师回复高达 61KB，裸露 `VERIFY_TARGETS` JSON 格式、本机 `scripts/browser-smoke.mjs` 绝对路径等机器协议，且在 1440px 大屏下撑满宽屏、阅读吃力。
3. **关键推进依赖手打口令**：需求确认、批准执行、团队方案评审、断点续跑都需要用户手动输入口令文本。
4. **顶栏噪音大、右侧栏锁死过窄**：顶栏元素密布且缺乏层次；右侧任务栏固定 `288px` 不可调整宽度或收起，承载 DAG 和任务卡片偏局促。
5. **Diff 审查器窄且未按文件切分**：原 `TaskDiffDialog` 挤在 `512px` 弹窗内展示未切分的纯文本大段 diff，点击左侧文件无法单独聚焦该文件，也缺少行号、红绿高亮和左右对照视图。
6. **MCP 权威通道下的冗余 `[schema 警告]`**：任务通过 MCP `submit_task_result` 正确提交并通过 Proof 后，二道门 `checkSchemaGate` 仍去正文本末尾匹配 JSON 块，往聊天区写入 4 条误导性告警。

---

## 2. 产品目标与设计语言（Quiet Studio）

### 2.1 视觉系统 Token

| 维度 | 浅色模式（Warm Paper Studio） | 暗色模式（Deep Quiet Slate） |
|---|---|---|
| 画布底色 `--background` | 温润暖纸灰 `oklch(0.973 0.006 85)` | 深邃炭蓝灰 `oklch(0.155 0.012 258)` |
| 浮起卡片 `--card` | 纯净白 `oklch(1 0 0)` + 轻柔阴影 | 沉静深蓝灰 `oklch(0.205 0.014 258)` |
| 侧栏表面 `--sidebar` | 微暖浅灰 `oklch(0.958 0.008 85)` | 极深蓝灰 `oklch(0.178 0.013 258)` |
| 主强调色 `--primary` | 克制钴蓝 `oklch(0.46 0.165 262)` | 柔和亮钴蓝 `oklch(0.68 0.145 256)` |
| 边框描边 `--border` | 柔和暖灰 `oklch(0.902 0.01 85)` | 轻透白线 `oklch(1 0 0 / 11%)` |
| 角色区分 | 头像保留各角色柔色；聊天气泡统一安静白卡/炭卡 | 同左，消除高饱和色块视觉轰炸 |

### 2.2 空间与排版原则
- **黄金阅读行宽**：聊天主内容列收敛至 `max-w-3xl`（768px）居中，提升长文与代码可读性。
- **单层聚焦与克制圆角**：主要卡片统一 `rounded-2xl` / `rounded-xl` 与微弱阴影，避免生硬双层黑框套娃。
- **全主题与无障碍兼容**：全部新增样式支持 light/dark 双主题，正文字号 ≥ 12px（严守 U8 规范）。

---

## 3. 功能需求与验收标准（FR-1 ~ FR-6）

### FR-1｜全局 Quiet Studio 皮肤与统一弹层质感
- 更新 `src/app/globals.css`、`src/lib/agent-colors.ts`、`src/components/ui/dialog.tsx`。
- **验收**：`/chat` 与仪表盘页在浅色与暗色下表面层级清晰，主按钮呈现克制钴蓝，Dialog 支持遮罩轻模糊与宽屏参数。

### FR-2｜顶栏视觉降噪与可拖宽/可收起右侧任务栏
- 重整 `src/components/session-header.tsx` 视觉层级（胶囊化阶段步进器、精简末段目录展示且 `title` 保留完整路径、柔化次级信息权重），100% 兼容 `tests/session-header.test.ts`。
- 在 `src/app/chat/page.tsx` 与 `src/components/agent-panel.tsx` 加入桌面端右侧栏左边缘鼠标拖拽调宽（`260px–520px`，持久化 `localStorage`）与一键收起/展开按钮。
- **验收**：拖动右侧栏宽度丝滑不卡顿、不引发横向溢出；一键收起后聊天主区铺展，点击展开立即恢复。

### FR-3｜架构师「执行计划确认卡」与机器指令隐藏（纯展示层）
- 新增纯函数模块 `src/lib/plan-message-parser.ts` 与展示组件 `src/components/chat/plan-confirm-card.tsx`：
  - 不修改数据库 `Message.rawContent`（严格守住历史消息不可变红线）；
  - 自动识别架构师计划消息，提取 `planId`、规格覆盖列表（`spec-1..spec-N`）、任务总数与系统验证数、可读任务标题清单；
  - 展示层自动过滤内部机器指令（`VERIFY_TARGETS` JSON 说明、`browser-smoke.mjs` 绝对命令提示、超长 UUID 依赖列表）；
  - 完整架构方案正文默认折叠，展示文件体量（KB），一键展开阅读；
  - 当该计划处于待批准态时，卡片底部提供 **「让团队先快评 1 轮」**（复用 `@所有人` 只读评审）与 **「批准并开始执行」** 两个一键按钮。
- **验收**：打开真实 B4-Go 61KB 架构师消息时，首屏不再被 6 万字和内部指令淹没；点击展开可阅读完整架构正文。

### FR-4｜上下文 1-Click 快捷推进动作条
- 新增 `src/components/chat/context-action-bar.tsx` 替代原 `chat-area.tsx` 简陋的纯文字 `awaitingInput` 蓝条：
  - `pm_confirm`：一键「确认需求，进入架构拆解」；
  - `architect_plan`：一键「让团队先快评 1 轮」+「批准并开始执行」；
  - `agent_qa`：柔和提示用户回答智能体提问；
  - 存在可续跑/待执行任务且非运行态：提供便捷「继续执行」入口。
- **验收**：所有阶段推进动作均可一键触发，且仍保留用户在输入框自由打字、补充意见或 `@` 角色的完整能力。

### FR-5｜宽屏分栏高亮 Diff 审查器
- 新增纯函数解析器 `src/lib/diff-parser.ts`（按 `diff --git` 精确拆分文件、统计 `+add/-del`、计算 unified 与 split 双模式行号与配对行）；
- 升级 `src/components/task-diff-dialog.tsx` 为 `max-w-5xl` 宽屏审查器：左侧文件树带变更类型标记与增删行数，点击文件仅展示该文件专属 Diff；支持「合并视图 / 左右分栏」一键切换与深浅色红绿高亮；完整保留 Accept / Reject / Rollback / 补声明重做。
- **验收**：切换文件精准聚焦单文件改动，合并与左右分栏视图行号与高亮正确，0 横向整页溢出。

### FR-6｜消除 MCP 通道下的冗余 `[schema 警告]`
- 在 `src/lib/execution/quality-gates.ts` 新增可选参数 `structuredResultVerified?: boolean`，由 `src/lib/execution/u14/task-review-stage.ts` 在 `proof.resultChannel === 'mcp'` 时传入 `true`，避免重复对自然语言正文做过时的 JSON 块告警；非 MCP 文本通道与 legacy 逃生门路径保持 100% 原行为。
- **验收**：单测验证 MCP 通道不再写 `[schema 警告]`，文本通道与旧行为回归全绿。

### FR-7（P1）｜聊天区「批次完成轻播报卡」
- 新增纯函数 `src/lib/batch-progress-summary.ts`（复用 `splitTaskBoard` 拓扑分批与 `parseReviewState`，零改写 `Message.rawContent`）与展示组件 `src/components/chat/batch-broadcast-card.tsx`，在主聊天流执行与完成阶段展示轻量批次里程碑、细进度条、逐批展开的任务状态清单，并一键联动右侧 Diff / 轨迹 / 全景 DAG / 一键合入全部。
- **验收**：无需切出聊天主视野即可掌握各批交付完成度与待合入数；点击 Diff/轨迹/一键合入直接打开右侧对应弹窗。

### FR-8（P1）｜DAG 运行中节点实时工具流透视
- 新增纯函数 `src/lib/live-task-activity.ts`（`buildTaskLiveActivityMap` 与 `formatToolCallSummary`）与独立组件 `src/components/dag-node-live-inspector.tsx`，将 `useChat` 的 `toolCalls` / `thinking` / `streaming` 单向透传至侧栏 `TaskDagGraph` 与全景 `TaskDagDialog`；运行中节点卡片直接标示当前活跃工具，点击节点实时透视工具调用时间线、参数/结果摘要、思考/流式输出预览及轨迹兜底；同时优化 `LiveActivityStream` 将任务 UUID 翻译为角色名与可读工具摘要。
- **验收**：侧栏与全景 DAG 均支持实时工具流透视，单测覆盖 `taskId` 精确匹配、单运行任务角色兜底与工具参数摘要提取。

### FR-9（P1）｜全站仪表盘与侧栏 Quiet Studio 视觉统一
- 统一对齐 `SessionSidebar`、工作区 `/`、`/agents` & `/agents/[id]`、`/projects` & `/projects/[id]`、`/analytics` & `/analytics/sessions/[id]`（含 `DfgGraph` 暗色语义节点）、`/team` 与 `/login` 的居中舒适宽度（`max-w-5xl`）、`rounded-2xl border-border/80 bg-card` 浮起卡片与双主题语义状态色。
- **验收**：全站浅色与暗色双主题视觉连贯，无硬编码浅色白框或刺眼高饱和徽章。

---

## 4. 工程红线与验证门禁

1. **红线**：不动 `prisma/schema.prisma`、不篡改 `Message.rawContent`、零新增第三方 npm 依赖、所有单文件严格 `≤ 800` 行、全仓 0 循环依赖、守住全部 `ui-regression-guards` 与 `architecture-*` 静态测试。
2. **验证**：新增 `tests/plan-message-parser.test.ts` 与 `tests/diff-parser.test.ts` 并补齐 `quality-gates` MCP 告警回归测试；全部触碰文件 ESLint 0-error；全量 `npx vitest run` 与干净 `npm run build` 全绿；`npm run docs:check` 全绿；Playwright 加载真实 B4-Go 10 任务会话实点验证浅色与暗色双主题 0 error、0 overflow，并人工检视截图确认视觉品质。
