我是架构师，负责本项目的架构设计、契约定义与任务拆解。以下为 **第一部分（architecture.md 设计说明，不在工作区写入代码文件）** 与 **第二部分（plan.json 任务计划，等待你确认后派发）**。

---

# 第一部分：architecture.md

# PhonePick Assistant 架构设计

## 1. 目标与范围

从零构建中文「手机选购助手」全栈应用：自然语言描述预算/品牌/场景 → SSE 流式返回推荐与解释 → 手机卡片多选进入对比。后端 Python 3 + FastAPI + SQLite，前端 React + Vite + TypeScript，测试 pytest / Vitest。功能为复刻，所有代码在本工作区独立编写。

非目标：用户账号、真实爬虫、支付、跨请求上下文继承（意图逐条解析，保证确定性）、聊天记录持久化。

## 2. 技术栈与选型

| 层 | 选型 | 理由 |
|---|---|---|
| 后端 | Python 3.10+ / FastAPI / SQLite(stdlib `sqlite3`) / Pydantic | 规格指定；SQLite 零运维、单文件可测试 |
| SSE | FastAPI `StreamingResponse` + `text/event-stream` | 无需 WebSocket；POST 场景下前端用 `fetch` + `ReadableStream` 自解析 |
| LLM | 可选 OpenAI 兼容 HTTP 调用，超时 2s，任何失败静默降级 | 不依赖付费 API；未配置密钥时零外发请求 |
| 前端 | React 18 + Vite 5 + TypeScript strict + Vitest + Testing Library + jsdom | 规格指定；纯函数 SSE 解析器便于单测 |
| 契约 | 先落盘 `docs/api-contract.md`，前后端共同依赖 | Schema-First，支持前后端并行 |

## 3. 目录结构

```
.
├── EVAL_SPEC.md
├── README.md                        # 任务 9（测试工程师）
├── requirements.txt                 # 任务 1
├── pytest.ini                       # pythonpath = . ; testpaths = tests
├── docs/
│   └── api-contract.md              # 任务 1：跨栈唯一契约源
├── app/
│   ├── __init__.py
│   ├── main.py                      # FastAPI 实例 / CORS / init_db / 路由挂载 / health
│   ├── database.py                  # SQLite 连接、建表、幂等 seed、查询
│   ├── seed_data.py                 # SEED_PHONES（24 条锚点数据）
│   ├── schemas.py                   # Pydantic 请求/响应/SSE 模型
│   ├── intent.py                    # 规则意图解析（纯函数）
│   ├── recommender.py               # 权重、打分、过滤、理由、澄清建议（纯函数）
│   ├── compare_service.py           # 对比构建 + 聊天对比目标解析（纯函数）
│   ├── sse.py                       # format_sse
│   ├── llm.py                       # 可选增强，永不抛错
│   └── routers/
│       ├── __init__.py
│       ├── chat.py                  # POST /api/chat
│       ├── phones.py                # GET /api/phones
│       └── compare.py               # POST /api/compare
├── tests/
│   ├── conftest.py                  # tmp_db / client fixture
│   ├── sse_utils.py                 # parse_sse（测试用）
│   ├── test_data_layer.py
│   ├── test_intent.py
│   ├── test_recommender.py
│   ├── test_compare_service.py
│   ├── test_chat_api.py
│   ├── test_phones_api.py
│   ├── test_compare_api.py
│   └── test_acceptance.py           # 任务 9：4 条示例问句端到端
└── frontend/
    ├── package.json / vite.config.ts / tsconfig.json / index.html
    └── src/
        ├── main.tsx  App.tsx  App.css  types.ts  vite-env.d.ts
        ├── styles/global.css
        ├── api/{sse.ts, client.ts, sse.test.ts}
        ├── hooks/{useChat.ts, useChat.test.ts}
        ├── chat/{ChatPanel,MessageList,Composer}.tsx  ChatPanel.css  ChatPanel.test.tsx
        ├── components/{PhoneCard,CompareTray,CompareView,StateViews,usePhoneSelection}
        │              PhoneCard.css CompareView.css StateViews.css *.test.tsx
        └── test/{setup.ts, fixtures.ts}
```

## 4. 模块边界与依赖方向

- **纯逻辑层**（无 I/O，可单测）：`intent.py` → `recommender.py` / `compare_service.py` → `schemas.py`。
- **基础设施层**：`database.py` → `seed_data.py`、`schemas.py`；`llm.py` 独立无入向依赖。
- **接口层**（薄）：`routers/*.py` + `sse.py` 只做参数校验、调用纯逻辑、拼装 SSE；不写业务规则。`chat.py` 仅产出 SSE 事件，复用 `recommender.build_question`。
- **前端**：`types.ts` 镜像契约；`api/sse.ts`（解析纯函数）→ `api/client.ts`（网络）→ `hooks/useChat.ts`（状态机）→ `chat/*`（展示）→ `App.tsx`（编排）；`components/*` 为受控展示组件，与 `hooks/`/`chat/` 之间无相互依赖，便于并行开发。
- 聊天结果与卡片解耦：`useChat` 暴露 `latestPhones`，`App` 据此渲染 `PhoneCard` 网格，`ChatPanel` 不直接依赖 `components/*`。

## 5. 数据模型与种子数据

`Phone`（SQLite `phones` 表，`tags` 以 JSON 文本存储、读取时还原为数组）：

```json
{
  "id": "mi-15", "brand": "小米", "name": "小米 15", "price": 4299,
  "chipset": "骁龙 8 Elite", "antutu_score": 2700000,
  "camera_score": 92, "battery_mah": 5400, "charging_w": 90,
  "screen_size": 6.36, "weight_g": 191,
  "tags": ["旗舰", "轻薄", "拍照"],
  "summary": "小屏旗舰，徕卡三摄，性能与手感均衡。"
}
```

**种子数据硬约束（任务 1 必须满足，保证示例问句可复现）**：

1. 共 **24 条**（20–30 内），id 唯一 kebab-case，价格 999–6999。
2. 品牌覆盖：小米、红米、华为、荣耀、OPPO、vivo、一加、iQOO、realme、苹果、三星、魅族（每品牌 ≥1）。
3. 锚点机型存在：`小米 15`（小米，4299，camera≥88，antutu≥2,500,000，weight≤195）、`华为 Mate 70`（华为，5499，camera≥90）、`红米 K80`（红米，2499）、`红米 Note 14 Pro`（红米，1499）。
4. 小米/红米中 price ≤2500 的 ≥3 款。
5. price ≤3000 且 camera ≥80 且 battery ≥5000 的 ≥3 款（示例 1 可返回 3 款）。
6. **不存在** price ≤1000 且 camera ≥85 的机型，且至少 1 款 price ≤1000（示例 3 必然无匹配）。
7. 存在 price ≤4000 且 camera ≥85 的机型（放宽建议可落地）。
8. antutu ≥2,200,000 的 ≥2 款；battery ≥6000 的 ≥2 款；weight ≤175g 的 ≥2 款。

数据库路径 `PHONEPICK_DB_PATH`（默认 `app/phonepick.db`），`get_db_path()` 每次调用读环境变量，便于测试隔离；`init_db()` 建表 + 空表才 seed（幂等）。

## 6. API 契约（完整版由任务 1 落盘 `docs/api-contract.md`）

- 通用错误体：`{"detail": "中文说明"}`；校验失败 422，资源不存在 404。
- 路由失败（HTTP）与 SSE 事件内的失败是两条路径：`POST /api/chat` 的 JSON 校验失败返回 422 JSON；进入流之后任何异常发 `error` + `done` 事件，**不返回 503**。

### 6.1 `GET /api/health`

`{"status":"ok","phone_count":24,"llm_enabled":false}`

### 6.2 `GET /api/phones`

Query：`budget`(int≥1, 可选) · `brand`(可选，接受别名，可逗号分隔) · `scenario`(可选：`游戏|拍照|续航|轻薄` 或 `game|photo|battery|lightweight`，非法 422) · `sort`=`recommend`(`recommend|price_asc|price_desc|antutu_desc`，非法 422) · `limit`=20(1..50)。

响应 200：

```json
{
  "phones": [{ "...Phone": "", "score": 87.3, "reasons": ["影像评分 88 分", "5400mAh + 90W 快充"] }],
  "total": 8,
  "applied_filters": {"budget_max": 3000, "brands": ["小米"], "scenario": "photo", "scenarios": ["photo"], "sort": "recommend"}
}
```

规则：`price ≤ budget` 硬过滤；无场景用 `default` 权重，有场景用对应权重；无匹配返回 `phones=[], total=0`（不报错）。

### 6.3 `POST /api/compare`

请求 `{"ids": ["mi-15", "huawei-mate70"]}`；去重保序后必须 2–4 个，否则 422；任一 id 不存在 → 404 `{"detail":"未找到手机: xxx"}`。

响应 200：

```json
{
  "ids": ["mi-15", "huawei-mate70"],
  "items": [Phone, Phone],
  "rows": [
    {"key":"price","label":"价格（元）","unit":"元","values":[4299,5499],"best_index":0,"higher_is_better":false},
    {"key":"chipset","label":"芯片","unit":"","values":["骁龙 8 Elite","麒麟 9020"],"best_index":null,"higher_is_better":null},
    {"key":"antutu_score","label":"安兔兔跑分","unit":"分","values":[...],"best_index":0,"higher_is_better":true},
    {"key":"camera_score","label":"影像评分","unit":"分","values":[...],"best_index":0,"higher_is_better":true},
    {"key":"battery_mah","label":"电池容量","unit":"mAh","values":[...],"best_index":1,"higher_is_better":true},
    {"key":"charging_w","label":"有线快充","unit":"W","values":[...],"best_index":1,"higher_is_better":true},
    {"key":"screen_size","label":"屏幕尺寸","unit":"英寸","values":[...],"best_index":null,"higher_is_better":null},
    {"key":"weight_g","label":"重量","unit":"g","values":[...],"best_index":0,"higher_is_better":false}
  ],
  "differences": ["影像评分：小米 15 92 分 vs 华为 Mate 70 90 分"]
}
```

`rows` 固定 8 行、固定顺序；`best_index` 并列取最小下标，无方向或全相等为 `null`；`differences` 只对 `higher_is_better≠null` 且值不全相同的行输出，每条格式 `"{label}：{机型A} {值A}{unit} vs {机型B} {值B}{unit}"`。

### 6.4 `POST /api/chat`（SSE）

请求 `{"message": "...", "session_id": "optional"}`。响应头 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`。每个事件：

```
event: <type>
data: {"type":"<type>", ...}

```

**事件顺序**：`session` → `intent` →（`question` | `phones` | `compare`，三选一）→ `content`+ → `done`；异常时 `error` → `done`。

| 事件 | 字段 |
|---|---|
| `session` | `{"type":"session","session_id":uuid,"created":bool}`（传入已知 id 时 `created=false`） |
| `intent` | `{"type":"intent","intent":{mode,budget_max,brands,scenarios,scenario_labels,count,flagship,compare_targets,notes}}` |
| `question` | `{"type":"question","reason":"no_match"\|"empty_message"\|"compare_not_found","question":"中文说明","suggestions":[{"label":"提高预算到 4000 元","message":"预算 4000，喜欢拍照，推荐 3 款"}]}`（0–3 条，`message` 可再次发送并解析） |
| `phones` | `{"type":"phones","phones":[PhoneRecommendation],"total":n,"applied_filters":{budget_max,brands,scenarios,flagship,weights,count}}` |
| `compare` | `{"type":"compare","compare": CompareResponse}`（仅 compare 意图命中时） |
| `content` | `{"type":"content","delta":"片段"}`，多条，拼接为全文（每片 ≤30 字符），中文说明 |
| `done` | `{"type":"done","session_id":uuid,"llm_used":bool,"content":"完整文本"}` |
| `error` | `{"type":"error","message":"服务暂时不可用，请稍后重试"}`（随后仍有 `done`） |

- `question` 分支的 `content` 全文等于 `question.question`；前端渲染 `content` 文本 + `question.suggestions` 按钮。
- `phones` 数量 = `min(count, 候选数)`，`total` = 实际返回数。
- 会话：内存字典保存最近会话（上限 50），**不做跨轮意图继承**，保证同一问句任意会话下结果一致。

## 7. 推荐规则引擎

### 7.1 意图解析（`intent.py`）

- **预算上限**：阿拉伯数字 + 千/k/K/万 乘数；中文数字（三千、两千五）；区间「A-B」取上限；关键词 预算/元/块/以内/以下/不超过/最多/左右。解析不到 → `budget_max=null`。**一律作为硬上限**。
- **品牌**：别名表（小米/红米/redmi/华为/荣耀/honor/oppo/vivo/一加/oneplus/iqoo/realme/真我/苹果/iphone/apple/三星/samsung/魅族/meizu），大小写不敏感，按别名长度降序匹配并去重，保留出现顺序，输出规范品牌名。
- **场景**：`game`(游戏/打游戏/王者/原神/吃鸡/性能)、`photo`(拍照/摄影/影像/相机/自拍/人像/拍视频)、`battery`(续航/电池/快充/充电/耐用)、`lightweight`(轻薄/轻便/小屏/手感)，去重保序，同时给 `scenario_labels` 中文。
- **旗舰**：含「旗舰」→ `flagship=true`（「旗舰影像」→ flagship + photo）。
- **数量**：`N 款/部/台/个`（支持中文数字），默认 3，clamp 1..5。
- **对比意图**：含 对比/比较/pk/PK/vs/VS/区别 → `mode="compare"`；去引导词与标点后按 和/与/跟/vs/VS/、/，/, 切分取前 2 个片段 → `compare_targets`。

### 7.2 归一化与权重（`recommender.py`）

分量（0–100）：

- `perf = clamp(antutu_score / 3_000_000 × 100)`
- `camera = clamp(camera_score)`
- `battery = clamp(battery_mah / 7000 × 100)`
- `charging = clamp(charging_w / 150 × 100)`
- `lightweight = clamp((220 − weight_g) / 60 × 100)`

权重 `(perf, camera, battery, charging, lightweight)`：

| 场景 | perf | camera | battery | charging | lightweight |
|---|---|---|---|---|---|
| game | 0.60 | 0.05 | 0.15 | 0.15 | 0.05 |
| photo | 0.10 | 0.65 | 0.10 | 0.05 | 0.10 |
| battery | 0.05 | 0.05 | 0.55 | 0.30 | 0.05 |
| lightweight | 0.10 | 0.10 | 0.10 | 0.10 | 0.60 |
| default | 0.25 | 0.25 | 0.20 | 0.15 | 0.15 |

多场景 = 各向量逐元素平均；`score = round(Σ wᵢ·cᵢ, 1)`；排序 `score desc → price asc → id asc`。`applied_filters.weights` 回传实际权重，供前端/答案透明展示。

### 7.3 旗舰门槛（仅 `flagship=true` 时）

game → `antutu ≥ 2,200,000`；photo → `camera ≥ 85`；battery → `battery ≥ 5500 且 charging ≥ 80`；lightweight → `weight ≤ 180`；多场景须全部满足；无场景 → `antutu ≥ 2,200,000 或 camera ≥ 85`。

流程：硬过滤（预算、品牌）→ 旗舰门槛 → 空则 `no_match`；否则取前 `count`。**硬预算永不突破，也不自动放宽**。

### 7.4 无结果与澄清

`build_question` 生成 `reason/question/suggestions`，建议优先顺序（每条 `message` 必须能被重新解析并得到非空结果，由测试保证）：

1. 提高预算到「满足门槛且符合品牌的最低价」；
2. 放宽品牌（若同预算不限品牌有结果）；
3. 去掉旗舰要求（同预算同场景）；
4. 兜底「不限预算，喜欢拍照，推荐 3 款」。

空白消息 → `empty_message`，建议为 4 条示例问句；对比目标无法解析出 2 款 → `compare_not_found`，建议含「对比 小米 15 和 华为 Mate 70」。

### 7.5 内容生成与 LLM 兜底

规则文本模板（推荐：筛选条件 → 权重 → 逐条机型/价格/理由 → 对比提示；无匹配：`question.question` 全文；对比：逐维度差异摘要）。`llm.maybe_polish(kind, context) -> str | None`：未设 `PHONEPICK_LLM_API_KEY` 直接 `None` 不发请求；已设则 HTTP 调用（超时 2s），任何异常/空文本返回 `None`。`content` 取 `llm_text or rule_text`，`done.llm_used` 反映来源；**任何情况都返回 200 流**。

## 8. 前端架构

**状态归属**：`useChat` 管理 `messages/sessionId/isStreaming/error/latestPhones`；`usePhoneSelection(max=4)` 管理勾选；`App` 管理对比对话框状态 `{status, data, error}` 与 `compareOpen`。

**ChatMessage**：`{id, role:'user'|'assistant', text, status:'streaming'|'done'|'error', intent?, question?, phones?, compare?, llmUsed?, error?}`。事件归并：`content` 累加 `delta`；`phones` 覆盖 `latestPhones`；`done` 落 `status='done'`；`error`/网络异常落 `status='error'` 并保留已流式文本，支持「重试」。

**SSE 消费**：`fetch` POST + `ReadableStream` + `TextDecoder`；`api/sse.ts` 为纯函数状态机，处理跨 chunk 拆包、CRLF、多行 `data:`、注释行；非 2xx 读取 JSON `detail` 转中文错误。

**组件边界**：`ChatPanel`（消息 + 输入 + 空欢迎 4 条示例按钮）、`MessageList`（气泡、流式光标、建议按钮、错误与重试）、`Composer`（Enter 发送 / Shift+Enter 换行 / 输入法组合态不发送 / 发送中禁用）、`PhoneCard`（名称、价格、7 项参数、标签、理由、得分、对比勾选）、`CompareTray`（固定底栏，≥2 且 ≤4 可对比，清空）、`CompareView`（`role="dialog"` 模态，loading/error/success，最佳值高亮，`differences` 列表，横向滚动）、`StateViews`（Empty/Loading/Error）。

**响应式**：≥800px 双栏（聊天 400px + 结果自适应），<800px 单栏堆叠且输入栏 sticky；卡片网格 `auto-fill minmax(260px,1fr)`；对比表容器横向滚动，360px 宽不溢出。

**空/加载/错误状态**：初始空状态含 4 条示例问句；聊天流式加载动画与光标；聊天错误气泡+重试；对比 loading 骨架 / error 重试；无推荐卡片时由 assistant 的 `question` 呈现澄清。

## 9. 测试策略与验收映射

| 规格要求 | 后端测试 | 前端测试 |
|---|---|---|
| 预算硬过滤 | `test_recommender`(合成+边界 3000/3001)、`test_phones_api`、`test_acceptance` | `App.test` 渲染推荐卡片 |
| 品牌过滤 | `test_intent`、`test_recommender`、`test_chat_api`、`test_phones_api` | — |
| 游戏/拍照/续航排序 | `test_recommender`、`test_phones_api` | — |
| 无结果澄清 | `test_recommender`、`test_chat_api` | `ChatPanel.test` 建议按钮 |
| 对比接口 | `test_compare_service`、`test_compare_api`、`test_chat_api` | — |
| 规则兜底不依赖 LLM | `test_chat_api`（未配置 / 抛错 / mock 成功） | — |
| 聊天发送与 SSE 渲染 | `test_chat_api` | `sse.test`、`useChat.test`、`ChatPanel.test`、`App.test` |
| 手机卡片 | — | `PhoneCard.test`、`App.test` |
| 对比选择与展示 | — | `CompareView.test`、`App.test` |
| 错误/空状态 | `test_chat_api`(空消息) | `ChatPanel.test`、`CompareView.test`、`App.test` |

验收命令（非常驻）：后端 `pytest -q`；前端 `cd frontend && npm test`、`npm run build`。启动命令写入 README（`uvicorn app.main:app --port 8000`、`npm run dev`）。

## 10. 任务拆解与依赖图

```
[1 后端: 契约+数据层] ──► [2 后端: 意图/推荐/对比纯逻辑] ──► [3 后端: Chat SSE+LLM兜底+main] ──► [4 后端: phones/compare 路由+全量pytest] ─┐
        │                                                                                                                                ├──► [9 测试: 验收测试+README]
        └──► [5 前端: 脚手架+types+SSE客户端] ──► [6 前端: 聊天流式 UI]  ─┐                                                               │
                                              └──► [7 前端: 卡片/托盘/对比/状态] ──► [8 前端: App集成+响应式+集成测试] ───────────────────┘
```

并行关系：`5` 可与 `2/3/4` 并行；`6` 与 `7` 并行；`8` 待 `6、7` 完成；`9` 待 `4、8` 完成。只读角色（架构师/产品经理）不领任务；文档落盘（`docs/api-contract.md`、`README.md`）均由具备写权限的角色承担。

## 11. 关键决策与风险

1. **不做自动放宽**：硬预算永不突破，无结果只给澄清建议，避免「为了提高数量忽略预算」。
2. **不做跨轮意图继承**：同一问句在任何会话下结果确定，便于验收复现；`session` 仅用于会话标识。
3. **旗舰门槛数值化**：把「旗舰影像」转成 `camera ≥ 85` 的硬门槛，使「预算 1000 + 旗舰影像」稳定无匹配并可计算放宽建议。
4. **对比在聊天中轻量支持**：`compare` 事件复用于例 4，规则与 HTTP 接口共用 `compare_service`，不增加前端负担。
5. **前端组件按目录切分**：`chat/`、`hooks/`、`components/` 互不依赖，可无冲突并行。
6. **风险**：`pytest` 导入 `app` 需 `pytest.ini` 设置 `pythonpath = .`（任务 1 已纳入）；`tsc --noEmit` 需在 tsconfig 中声明 vitest/jest-dom 类型（任务 5 已纳入）。

---

# 第二部分：plan.json（等待确认后派发）


---

### 待你确认的要点

1. **契约先行**：任务 1 由后端工程师落盘 `docs/api-contract.md`，前后端共同依赖它，避免字段名漂移。
2. **规则口径**：预算一律当硬上限；「旗舰影像」= photo 场景 + `camera_score ≥ 85` 门槛，种子数据保证「预算 1000 + 旗舰影像」必然无匹配并给出可点击的放宽建议。
3. **不做自动放宽与跨轮意图继承**，保证示例问句结果确定、可测试。
4. **任务共 9 个**：后端 1–4（串行）、前端 5–8（5 之后 6/7 并行，8 集成）、测试工程师 9 负责 README 与端到端验收；只读角色不承担写文件任务。

确认后即可按 `plan.json` 派发执行。
