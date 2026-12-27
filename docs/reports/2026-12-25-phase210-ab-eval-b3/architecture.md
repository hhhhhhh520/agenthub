# 手机选购助手 PhonePick — 架构方案（architecture.md 草案）

> 角色：架构师（只读）。本方案不写代码文件；`architecture.md` 内容如下，确认后由执行角色按任务计划落盘，其中接口契约会作为任务 1 的 `docs/api-contract.md` 先于前后端实现落盘，供前端与后端共同依赖。

## 1. 目标与范围

从零实现中文「手机选购助手」Web 应用：自然语言输入预算/品牌/场景 → 规则推荐（可选 LLM 润色，异常自动降级）→ SSE 流式回答 → 手机卡片多选 → 结构化对比。后端 Python 3 + FastAPI + SQLite，前端 React 18 + Vite + TypeScript，测试 pytest / Vitest。不读改写任何现有源码，不写密钥，不依赖付费 API。

## 2. 技术栈与关键决策

| 层 | 选型 | 理由 |
|---|---|---|
| 后端 | Python 3 + FastAPI + Pydantic v2 + 标准库 `sqlite3` | 规格指定；无 ORM 减少依赖；同步生成器即可满足 SSE 流式，测试用 `TestClient` 缓冲解析，避免异步复杂度 |
| 前端 | React 18 + Vite 5 + TypeScript + Vitest 2 + Testing Library + jsdom | 规格指定；`vite.config.ts` 内置 test 配置；`/api` 代理到 `127.0.0.1:8000` 规避 CORS 与 SSE 跨域问题（同时后端开 CORS 兜底） |
| 契约 | `docs/api-contract.md`（自研，非 OpenAPI 生成） | Schema-First：先定路径、字段名、SSE 事件格式，前后端各自独立实现与 mock 测试 |
| LLM | 默认关闭的 `LLMEnhancer` 协议 + `DisabledLLM` | 仅增强 `content` 文案；未配置/超时/异常一律回退模板，接口绝不 503 |

关键决策：
1. **推荐全规则化**：意图解析、硬过滤、加权排序、理由生成、对比构建均为纯 Python 纯函数（不读 env、不触网、不查库），保证规则兜底完整且可单测。
2. **预算永不自动放宽**：无结果时返回 `question(kind=no_match)` + 可被解析器再次解析的 `options` 文案（点击即作为新消息发送，下一轮能返回结果）。
3. **对比意图进入聊天**：规格示例 4「对比手机 A 和手机 B」在 `/api/chat` 内识别并额外发出 `compare` 事件（规格允许「至少包括」）；结构化对比计算集中在 `app/compare.py`，REST `/api/compare` 与聊天共用。
4. **会话继承白名单**：仅继承 budget / brands / scenarios / want_count；不继承旗舰约束（否则「放宽旗舰要求」类选项会被旧约束卡死）。
5. **影像评分不归一化**：`camera_score` 本身即 0–100 分，直接使用；其余量纲按全量目录 min–max 归一化，保证分数稳定、可解释。

## 3. 目录结构

```
project/
├── EVAL_SPEC.md                 # 只读，不修改
├── README.md                    # 启动/测试/数据/规则说明（任务10）
├── requirements.txt             # fastapi, uvicorn[standard], pydantic>=2, pytest, httpx
├── pytest.ini                   # pythonpath = . ; testpaths = tests
├── docs/api-contract.md         # 跨栈契约（任务1）
├── data/phonepick.db            # 运行时生成（可用 PHONEPICK_DB_PATH 覆盖；测试用 tmp 路径）
├── app/
│   ├── __init__.py  config.py  db.py  models.py  repository.py
│   ├── seed/phones.json         # 26 条样例数据（任务2）
│   ├── intent.py  recommender.py  compare.py        # 规则引擎（任务3）
│   ├── content.py  llm.py                           # 文案与降级（任务4）
│   ├── sse.py  main.py                              # SSE 工具 + app 装配（任务5）
│   └── api/__init__.py  api/chat.py                 # 聊天（任务5）
│       api/phones.py  api/compare.py                # 查询/对比（任务6，并扩展 main.py）
├── tests/
│   ├── conftest.py  test_data.py  test_repository.py
│   ├── test_intent.py  test_recommend.py  test_compare_builder.py
│   ├── test_content.py  test_llm_fallback.py
│   ├── test_chat_sse.py  test_chat_session.py
│   ├── test_phones_api.py  test_compare_api.py  test_app_smoke.py
│   └── test_acceptance_examples.py                  # 任务10
└── frontend/
    ├── package.json  package-lock.json  index.html  vite.config.ts  tsconfig.json  vitest.setup.ts
    └── src/
        ├── main.tsx  vite-env.d.ts  App.tsx  styles.css  types.ts
        ├── api/client.ts
        ├── components/PhoneCard.tsx  PhoneList.tsx  CompareView.tsx
        ├── components/ChatPanel.tsx  MessageBubble.tsx
        ├── hooks/useChat.ts
        └── __tests__/client.test.ts  PhoneCard.test.tsx  CompareView.test.tsx  ChatPanel.test.tsx  App.test.tsx
```

## 4. 模块边界（依赖单向，无环）

**后端**：`config`（env/路径/常量）→ `db`（建表、seed、连接）→ `repository`（phones/sessions/messages 读写，会话 ID 生成 `sess_`+uuid）；`models` 为全量 Pydantic 模型（任务 2 一次写全，后续不修改）；`intent` ← `recommender` ← `compare` 互相独立（recommender 依赖 intent 的类型，compare 仅依赖 models）；`content` 依赖 models；`llm` 独立；`api/*` 编排以上模块；`main` 仅装配 lifespan(`db.init_db`)、CORS、路由、health。

**前端**：`types.ts`（镜像契约）← `api/client.ts`（唯一网络出口）← `hooks/useChat.ts`（唯一状态机）← `App.tsx` 装配；`PhoneCard/PhoneList/CompareView/ChatPanel/MessageBubble` 均为受控展示组件，不直接访问网络，便于 mock 测试。

**测试隔离约定**：`tests/conftest.py` 提供 autouse fixture，把 `PHONEPICK_DB_PATH` 指向 `tmp_path` 并 `db.init_db()`；API 测试统一 `with TestClient(app) as client:`（触发 lifespan）；后端测试用 `client.post(...)` 后解析 `r.text` 的 SSE 文本。

## 5. 核心数据契约

### 5.1 Phone（14 字段）

`id:str`（小写 slug，如 `xiaomi-14`）、`brand:str`（中文品牌）、`name:str`、`price:int`（元）、`chipset:str`、`antutu_score:int`、`camera_score:int`（0–100）、`battery_mah:int`、`charging_w:int`、`screen_size:float`（英寸）、`weight_g:int`、`tags:str[]`、`summary:str`。

`PhoneRecommendation = Phone + { score:number(0–100, 1 位小数), reason:string, matched_scenarios:string[], highlights:string[] }`

### 5.2 样例数据（26 条，任务 2 可按约束微调）

| id | 品牌 | 名称 | 价 | 跑分(万) | 影像 | 电池 | 充电 | 屏 | 重 |
|---|---|---|---|---|---|---|---|---|---|
| redmi-14c | 红米 | 红米 14C | 599 | 35 | 45 | 5160 | 18 | 6.88 | 211 |
| honor-play9t | 荣耀 | 荣耀 Play 9T | 999 | 45 | 58 | 6000 | 35 | 6.77 | 197 |
| redmi-note13 | 红米 | 红米 Note 13 | 999 | 42 | 72 | 5000 | 33 | 6.67 | 173 |
| iqoo-z9x | iQOO | iQOO Z9x | 1149 | 58 | 62 | 6000 | 44 | 6.72 | 199 |
| honor-x50 | 荣耀 | 荣耀 X50 | 1399 | 57 | 70 | 5800 | 35 | 6.78 | 185 |
| redmi-note13-pro | 红米 | 红米 Note 13 Pro | 1499 | 64 | 82 | 5100 | 67 | 6.67 | 187 |
| realme-neo6-se | realme | 真我 Neo6 SE | 1599 | 145 | 65 | 5500 | 100 | 6.78 | 191 |
| redmi-k70e | 红米 | 红米 K70E | 1999 | 135 | 70 | 5500 | 90 | 6.67 | 198 |
| redmi-note13-pro-plus | 红米 | 红米 Note 13 Pro+ | 1999 | 72 | 84 | 5000 | 120 | 6.67 | 199 |
| iqoo-z9-turbo | iQOO | iQOO Z9 Turbo | 1999 | 160 | 76 | 6000 | 80 | 6.78 | 195 |
| oneplus-ace3v | 一加 | 一加 Ace 3V | 1999 | 144 | 74 | 5500 | 100 | 6.74 | 200 |
| xiaomi-civi3 | 小米 | 小米 Civi 3 | 2299 | 95 | 85 | 4500 | 67 | 6.55 | 174 |
| redmi-k70 | 红米 | 红米 K70 | 2499 | 158 | 82 | 5000 | 120 | 6.67 | 209 |
| vivo-s19 | vivo | vivo S19 | 2499 | 78 | 87 | 6000 | 80 | 6.78 | 193 |
| oneplus-ace3 | 一加 | 一加 Ace 3 | 2599 | 157 | 83 | 5500 | 100 | 6.78 | 207 |
| oppo-reno12 | OPPO | OPPO Reno12 | 2799 | 102 | 86 | 5000 | 80 | 6.7 | 179 |
| xiaomi-13 | 小米 | 小米 13 | 2899 | 156 | 88 | 4500 | 67 | 6.36 | 189 |
| redmi-k70-pro | 红米 | 红米 K70 Pro | 3299 | 205 | 85 | 5000 | 120 | 6.67 | 209 |
| realme-gt5-pro | realme | 真我 GT5 Pro | 3498 | 204 | 86 | 5400 | 100 | 6.78 | 218 |
| iqoo-12 | iQOO | iQOO 12 | 3999 | 212 | 89 | 5000 | 120 | 6.78 | 203 |
| xiaomi-14 | 小米 | 小米 14 | 3999 | 206 | 92 | 4610 | 90 | 6.36 | 188 |
| vivo-x100 | vivo | vivo X100 | 3999 | 215 | 95 | 5000 | 120 | 6.78 | 202 |
| oppo-find-x7 | OPPO | OPPO Find X7 | 3999 | 214 | 93 | 5000 | 100 | 6.78 | 202 |
| honor-magic6 | 荣耀 | 荣耀 Magic6 | 4399 | 208 | 91 | 5450 | 66 | 6.78 | 206 |
| huawei-pura70 | 华为 | 华为 Pura 70 | 5499 | 100 | 94 | 4900 | 66 | 6.6 | 207 |
| iphone-15 | 苹果 | iPhone 15 | 5999 | 145 | 90 | 3349 | 20| iphone-15 | 苹果 | iPhone 15 | 5999 | 145 | 90 | 3349 | 20 | 6.1 | 171 |

数据约束：id 唯一且为小写 slug；`brand` 只能是 {小米, 红米, iQOO, 一加, 荣耀, 华为, 苹果, vivo, OPPO, realme}；26 条数据都要有 `summary`，并且每条都带至少 1 个场景 tag，tag 只能从 {游戏, 拍照, 续航, 轻薄, 性价比} 中选取；在全量数据的归一化基准下，各场景都要有数据：游戏由 antutu 决定，拍照由 camera_score 决定，续航由 battery_mah+charging_w 决定，轻薄由 weight_g 决定。在 3000 元价位段，拍照场景的前三名都要满足 camera_score ≥ 82；在全目录中，weight_g 最小为 171g、最大为 218g，camera_score 覆盖 45–95，antutu_score 覆盖 35–215（单位：万）。

## 5.3 后端模型（`app/models.py`，任务 2 一次写全，后续不修改）

- `Phone`、`PhoneRecommendation`（见 5.1）
- `Intent`：`budget: int|None`、`brands: list[str]|None`（None 表示不限）、`scenarios: list[str]`、`want_count: int`、`compare_request: list[str]|None`、`flags: {require_flagship_camera: bool}`、`raw_message: str`
- `QuestionPayload`：`kind: "no_match"|"clarify"`、`message: str`、`options: list[str]`
- `CompareRow`：`key: str`、`label: str`、`unit: str|None`、`better: "higher"|"lower"|"none"`、`values: dict[str,str|int|float]`、`best_ids: list[str]`
- `CompareTable`：`items: list[Phone]`、`rows: list[CompareRow]`、`extras: list[{label, values}]`、`note: str`
- `PhoneListResponse`：`items: list[PhoneRecommendation]`、`total: int`
- `ChatRequest`：`message: str`（1–500 字符）、`session_id: str|None`

## 6. HTTP 接口契约

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| POST | `/api/chat` | `{"message": str, "session_id"?: str}` | `200 text/event-stream`（见第 7 节）；`session_id` 未知时新建 |
| GET | `/api/phones` | query：`budget:int≥0?`、`brand:str?`（逗号分隔）、`scenario:str?`（游戏/拍照/续航/轻薄）、`limit:int 1–50=20` | `PhoneListResponse`；如果没有 `scenario`，返回按综合权重排序的结果；如果参数非法，返回 422 |
| POST | `/api/compare` | `{"ids": [str]}`，去重后 `2–4` 个 | `CompareTable`；id 未知 → `404 {"detail":"未找到以下手机: ..."}`；数量非法 → `422` |
| GET | `/api/health` | — | `{"status":"ok","phones":26}` |

`/api/compare` 的 rows 顺序固定：`price(元,lower)`、`chipset(无)`、`antutu_score(万,higher)`、`camera_score(分,higher)`、`battery_mah(mAh,higher)`、`charging_w(W,higher)`、`screen_size(英寸,none)`、`weight_g(g,lower)`；`best_ids` 为该行最优值对应的 id 列表（`better:"none"` 时为 `[]`）；`extras` 包含 `tags`、`summary`。

## 7. SSE 协议（`app/sse.py` + `app/api/chat.py`）

每帧格式：`event: <name>\nid: <seq>\ndata: <json>\n\n`；响应头 `Cache-Control: no-cache`、`X-Accel-Buffering: no`；媒体类型 `text/event-stream; charset=utf-8`。

| event | data |
|---|---|
| `session` | `{"session_id": str, "resumed": bool}` |
| `intent` | `{"budget": int\|null, "brands": str[]\|null, "scenarios": str[], "want_count": int, "compare_request": str[]\|null, "flags": {"require_flagship_camera": bool}}` |
| `question` | `{"kind": "no_match"\|"clarify", "message": str, "options": str[]}`（没有推荐结果或信息不足时发出；预算不匹配只发 `question`） |
| `phones` | `{"items": PhoneRecommendation[], "total": int, "filters": {"budget": int\|null, "brands": str[]\|null, "scenarios": str[]}}` |
| `compare` | `CompareTable`（当消息被识别为对比意图时发出；当某个名称无法匹配时，`items` 只包含已匹配的，`missing` 信息写入 `note`；如果完全无法匹配，则发送 `question(kind:"clarify", options:[现有手机名称示例...])`） |
| `content` | `{"text": str, "source": "rule"\|"llm"}`（1–n 帧，按句/段切分，前端增量拼接；`source:"llm"` 失败时已发出的帧保留，后续按规则补齐或不再发） |
| `done` | `{"session_id": str, "ok": bool}` |

顺序：`session` → `intent` →（`question`）→（`phones`）→（`compare`）→ `content`×n → `done`。任何内部异常都被捕获，并降级为规则文案，仍然发送 `content` + `done`，绝不 5xx。对比意图也照常走 `phones` 推荐流程（如果不带预算或场景，则给出综合推荐），并额外发送 `compare`。

## 8. 规则引擎（任务 3/4，全部为纯函数，不读取环境变量、不访问网络、不查询数据库）

**意图解析 `parse_intent(message, session_ctx) -> Intent`**
- 预算：`预算\s*(\d+(?:\.\d+)?)\s*(万|k|K|千)?`、`(\d{3,6})\s*(元|块)(以内|以下)?`、`不超过|最多|上限\s*(\d+)`；`万`→×10000，`k/千`→×1000；多个数字时取最小上限作为 `budget`。没有匹配到则 `budget=None`。
- 品牌别名表为：`小米→小米`、`红米/redmi→红米`、`iqoo/爱酷→iQOO`、`一加/oneplus→一加`、`荣耀/honor→荣耀`、`华为→华为`、`苹果/iphone/apple→苹果`、`vivo→vivo`、`oppo→OPPO`、`realme/真我→realme`；按别名长度从长到短匹配，扫描全部命中项；只要提及「小米或红米」，`brands` 就是 `{小米, 红米}`。
- 场景关键词及其归一名称：游戏 = 游戏/手游/打游戏/吃鸡/原神/王者/高帧；拍照 = 拍照/影像/摄影/自拍/人像/长焦/拍视频/相机；续航 = 续航/电池/电量/充电/快充/待机；轻薄 = 轻薄/轻便/手感/重量/小屏/便携。`旗舰\s*(影像|拍照)` 或 `(影像|拍照)\s*旗舰` → `flags.require_flagship_camera=True`，同时 `scenarios` 含「拍照」。
- 数量：`(\d+)\s*(款|台|部)` 限制为 1–10；否则默认 3。
- 对比：`对比\s*(.+?)\s*(?:和|与|跟|、|vs|VS)\s*(.+?)\s*$`，去掉「手机」「的」「吧」「呢」等后缀 → `compare_request=[a,b]`，预算/品牌/场景仍按常规解析。
- 会话继承（白名单，仅 budget/brands/scenarios/want_count，flags 不继承）：消息中未出现则沿用 session 值。修正语：「不要/去掉/不考虑/排除」+ 品牌别名 → 从 `brands` 移除（若移除后为空 → `brands=None`）；包含「放宽」→ 清空 `flags.require_flagship_camera`。

**推荐 `recommend(phones, intent) -> RecommendationResult`**
1. 硬过滤：`price <= budget`（如果 `budget` 不为 `None`）；`brand in brands`（如果 `brands` 不为 `None`）；如果 `require_flagship_camera` 成立，则要求 `camera_score >= 85`。
2. 排序：全量目录按指标做 min–max 归一化（`antutu_score`、`camera_score/100`、`battery_mah`、`charging_w`、`weight_g` 取反）；场景权重表如下（多场景时逐项取平均，未命中任何场景时使用综合）：
   - 游戏：antutu .70、camera .10、battery .10、charging .05、weight .05
   - 拍照：camera .70（直接使用 `camera_score/100`）、antutu .10、battery .10、charging .05、weight .05
   - 续航：battery .55、charging .35、camera .05、antutu .05
   - 轻薄：weight .65、camera .15、battery .10、charging .10
   - 综合：antutu .35、camera .30、battery .20、charging .10、weight .05
   `score = round(100*Σ w_i·norm_i, 1)`；按 `score` 降序排序，如果得分相同，则按价格升序、再按 id 升序排列；取前 `want_count` 条；为每条生成 `reason`（模板会使用主场景最强项的实测值，例如「影像 92 分，拍照出色」）与 `highlights`。
3. 如果过滤后为空，或者硬过滤起点为空 → `no_match`：绝不自动放宽。给出 `question(kind="no_match")` 和最多 3 条可重新解析的 `options`，例如 `预算提高至 1500，推荐 3 款`、`去掉品牌限制，拍照，预算 3000`、`放宽旗舰要求，拍照，预算 1000`（根据当前 `intent` 生成，并确保下一轮能解析成功）。特殊情况：如果只是预算内没有该品牌，options 会提示该品牌的最低价格。

**对比 `build_comparison(phones, all_phones)`**：按第 6 节的 rows 生成；`best_ids` 根据 `better` 比较 `values`（`higher` 取最大值，`lower` 取最小值，`none` 为空）；`note` 为「共对比 n 款，绿色为该项最优」。聊天内的 `compare_request` 会按「精确 id → 名称包含（忽略大小写与空格）→ 品牌+关键词」的顺序解析名称。

**文案 `content.render_content(intent, recs, question, compare) -> list[str]`**（纯规则模板；会分句切分，便于流式发送）。**LLM 增强 `llm.py`**：`LLMEnhancer.enhance(prompt) -> str|None`；默认 `DisabledLLM`（`PHONEPICK_LLM_ENABLED` 未开启时直接返回 `None`）；启用时，超时时间为 3s、捕获所有异常、没有可用 key 就跳过；只要结果为 `None` 或抛出异常，就一律回退到 `render_content`，响应中的 `source` 字段相应标注为 `rule`。**测试通过 monkeypatch `app.api.chat.get_llm_enhancer` 注入假实现**，因此测试不依赖网络或密钥。

## 9. 前端状态与交互契约

- `types.ts` 镜像第 5–7 节的全部类型（`Phone`、`PhoneRecommendation`、`CompareRow`、`CompareTable`、`ChatEvent` 联合类型、`IntentView`）。
- `api/client.ts`：`parseSSE(stream, onEvent)`（fetch + `ReadableStream` reader，`TextDecoder({stream:true})`，按 `\n\n` 切帧，解析 `event:`/`data:`，多行 data 用 `\n` 拼接，跨 chunk 缓冲）；`sendChat(message, sessionId, onEvent, signal?)`；`fetchPhones(params)`；`postCompare(ids)`；`ApiError{status, detail}`（通过检查 `response.ok` 抛出）。
- `useChat(sessionId?)`：状态包括 `messages[{role:"user"|"assistant", text, streaming}]`、`intent`、`recommendations`、`question`、`compare`、`isStreaming`、`error`、`sessionId`；`send(text)` 会先清空本轮的 `recommendations`/`compare`/`question`，随后把各个事件归位：`content` 会追加到当前 assistant 消息，`session` 会保存 `session_id`，`error` 会保留输入内容，并提供 `retry()`。
- `App` 布局：Header「PhonePick 手机选购助手」；桌面宽度 ≥768px 时使用双栏 grid（左侧为聊天面板，右侧为结果区：上方的卡片网格和底部固定的对比栏），宽度小于 768px 时改为单栏上下堆叠；卡片网格使用 `repeat(auto-fill, minmax(260px, 1fr))`。
- 状态：空状态显示示例问句（4 条，点击后直接发送）；加载状态显示「正在思考…」和流式光标，发送按钮禁用；错误状态显示红色提示和「重试」按钮；`question` 渲染为高亮提示气泡和 options 按钮（点击后发送该文案）；无结果不显示空卡片。
- 卡片：`PhoneCard` 展示名称、品牌、价格、芯片/跑分（万）、影像分、电池 mAh/充电 W、屏幕/重量、tags、`reason`（推荐理由）、`highlights`；右上角勾选框，已选时高亮并显示「已选」。
- 对比：勾选数 ≥2 时，底部栏显示「对比所选 (n)」→ `postCompare(ids)` → 显示 `CompareView` 表格（列头为手机名，以及价格、芯片、跑分、影像、续航、充电、屏幕、重量；`best_ids` 单元格高亮标记「最优」；`extras` 的摘要区；「清空选择」「关闭」）。聊天返回的 `compare` 事件会直接用 `CompareTable` 填入同一视图。

## 10. 测试矩阵（与任务一一对应）

后端：`test_data.py`（数据共 26 条、14 个字段、id 唯一、品牌和 tag 取值合法、场景覆盖）、`test_repository.py`（建库幂等、seed、会话读写）、`test_intent.py`（预算/品牌/场景/数量/旗舰/对比/继承/排除/放宽）、`test_recommend.py`（≤预算、品牌过滤、四场景排序、权重优先级、旗舰无结果、空结果 options、全场景边界）、`test_compare_builder.py`（8 行、best_ids、extras）、`test_content.py`（模板含预算/场景/理由）、`test_llm_fallback.py`（DisabledLLM、抛异常降级、假 LLM 成功 → llm）、`test_chat_sse.py`（事件顺序、预算 3000 全 ≤3000、无结果 question、LLM 不可用仍 200）、`test_chat_session.py`（生成 session、第二轮继承、放宽/排除修正）、`test_phones_api.py`、`test_compare_api.py`（404/422）、`test_app_smoke.py`（health、CORS、lifespan）。

前端：`client.test.ts`（跨 chunk 的 SSE 解析、事件回调、HTTP 错误 → ApiError、`postCompare`）、`PhoneCard.test.tsx`（字段渲染、勾选回调、已选态）、`CompareView.test.tsx`（行渲染、最优高亮、空/关闭/清空）、`ChatPanel.test.tsx`（发送清空输入、流式追加、发送中禁用、question options 点击、错误+重试、空态示例）、`App.test.tsx`（初始空态、发送后卡片渲染、流式、错误态）、`AppCompare.test.tsx`（选两张 → 对比按钮启用 → 显示 CompareView；一张时禁用；清空）。

集成（任务 11）：`tests/test_acceptance_examples.py` 对 4 条示例问句端到端断言（3000 拍照+续航全 ≤3000 且 `content` 含理由；小米/红米预算 2500 仅两品牌；预算 1000 旗舰影像 → `question` 含「无匹配」与放宽选项；对比 → `compare` 事件 8 行）；`README.md` 写启动、测试、数据、规则（解析/权重/硬预算/无结果策略/LLM 降级）、SSE 事件、契约文件位置。

## 11. 任务拆解摘要（11 个任务，2 条并行链）

- T1 契约文档（后端工程师写，`docs/api-contract.md`，无测试）→ 前后端共同前置依赖。
- 后端链：T2 骨架/数据/模型/仓储 → T3 规则引擎（intent/recommender/compare）→ T4 文案与 LLM 降级 → T5 聊天 SSE → T6 查询与对比 API（扩展 `app/main.py`）→ T11。
- 前端链（与 T2–T6 并行）：T7 工程骨架 + client + 最小 App → T8 卡片组件 → T9 聊天流与 App 装配、样式 → T10 对比视图与 App 对比接线 → T11。
- T11（测试工程师）：集成验收测试 + README，依赖 T6、T10，跑全量 `pytest -q`、`npm test`、`npm run build`。

两条链各自串行，链间文件无交集；所有任务 `acceptance_commands` 为单次退出型命令，无 `uvicorn`/`npm run dev`。

```json
{
  "techStack": "后端：Python 3 + FastAPI + Pydantic v2 + SQLite（标准库 sqlite3），测试 pytest + httpx TestClient；前端：React 18 + Vite 5 + TypeScript，测试 Vitest + Testing Library + jsdom",
  "requirements": [
    { "id": "req-contract", "summary": "共享接口契约文档：接口路径、请求/响应字段、SSE 事件格式，前后端共同依赖", "kind": "contract" },
    { "id": "req-data", "summary": "26 条样例手机数据、SQLite 建库/seed/仓储、Pydantic 模型与后端工程配置", "kind": "backend" },
    { "id": "req-rules", "summary": "意图解析、硬预算/品牌/旗舰过滤、四场景加权排序、无结果策略、对比构建（纯规则）", "kind": "backend" },
    { "id": "req-llm-fallback", "summary": "规则文案模板与可选 LLM 增强，LLM 不可用自动降级不 503", "kind": "backend" },
    { "id": "req-chat-api", "summary": "POST /api/chat SSE 流式事件（session/intent/question/phones/compare/content/done）与会话持久化", "kind": "backend" },
    { "id": "req-query-compare-api", "summary": "GET /api/phones 过滤与排序、POST /api/compare 结构化对比、健康检查", "kind": "backend" },
    { "id": "req-frontend-skeleton", "summary": "前端 Vite+React+TS 工程骨架、共享类型、SSE 解析与 API 客户端", "kind": "frontend" },
    { "id": "req-phone-cards", "summary": "手机卡片组件：名称、价格、关键参数、推荐理由、勾选态", "kind": "frontend" },
    { "id": "req-chat-ui", "summary": "中文聊天界面、流式渲染、空/加载/错误状态、响应式布局", "kind": "frontend" },
    { "id": "req-compare-ui", "summary": "多选手机进入对比视图、最优值高亮", "kind": "frontend" },
    { "id": "req-acceptance-docs", "summary": "示例问句端到端验收测试与根目录 README（启动/测试/数据/规则说明）", "kind": "tests" }
  ],
  "tasks": [
    {
      "id": 1,
      "requirementIds": ["req-contract"],
      "description": "编写 docs/api-contract.md：完整定义 Phone/PhoneRecommendation/Intent/QuestionPayload/CompareRow/CompareTable/PhoneListResponse/ChatRequest 字段与类型；POST /api/chat SSE 事件表（session/intent/question/phones/compare/content/done 的 data JSON 与顺序）、GET /api/phones 查询参数与响应、POST /api/compare 请求/响应/错误码(404/422)、GET /api/health；对比 rows 的 8 个 key/label/unit/better 与 best_ids 规则；前端 types.ts 需镜像的类型清单；跨 chunk SSE 帧格式与解析约定。纯文档任务，不写代码与测试。",
      "assignedAgent": "后端工程师",
      "dependencies": [],
      "declared_files": ["docs/api-contract.md"],
      "allowed_scopes": [],
      "tests": "not-required",
      "testsReason": "纯契约文档任务，无代码与测试",
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": []
    },
    {
      "id": 2,
      "requirementIds": ["req-data"],
      "description": "后端骨架与数据层：根目录 requirements.txt（fastapi、uvicorn[standard]、pydantic>=2、pytest、httpx）、pytest.ini（pythonpath=.、testpaths=tests）；app/config.py 读取 PHONEPICK_DB_PATH（默认 data/phonepick.db）与 seed 路径；app/models.py 按 docs/api-contract.md 一次写全所有模型（Phone 14 字段、PhoneRecommendation、Intent、QuestionPayload、CompareRow、CompareTable、PhoneListResponse、ChatRequest、ChatResponse 相关）；app/db.py 提供 init_db()（建 phones/sessions/messages 表，幂等）与基于 JSON 的 seed（phones 空表时插入）；app/repository.py 提供 list_phones/get_phones_by_ids/create_or_get_session/get_session/update_session/save_message；app/seed/phones.json 写入契约 5.2 的 26 条数据（字段齐全、id 唯一、摘要中文、tags 仅用 游戏/拍照/续航/轻薄/性价比，且游戏/拍照/续航/轻薄场景均有数据）。tests/conftest.py 提供 autouse fixture 将 PHONEPICK_DB_PATH 指向 tmp_path 并调用 init_db（从 app 包更新 env 后重载配置，或通过配置函数注入）。测试：test_data.py 断言 26 条、14 字段、id 唯一、品牌/tag 合法、场景覆盖；test_repository.py 断言 init_db 幂等、seed 26 条、按 id 查询、会话创建与更新。验收：pytest -q tests/test_data.py tests/test_repository.py。",
      "assignedAgent": "后端工程师",
      "dependencies": [1],
      "declared_files": [
        "requirements.txt",
        "pytest.ini",
        "app/__init__.py",
        "app/config.py",
        "app/models.py",
        "app/db.py",
        "app/repository.py",
        "app/seed/phones.json",
        "tests/conftest.py",
        "tests/test_data.py",
        "tests/test_repository.py"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q", "tests/test_data.py", "tests/test_repository.py"], "timeoutMs": 120000, "required": true }
      ]
    },
    {
      "id": 3,
      "requirementIds": ["req-rules"],
      "description": "纯规则引擎（不读 env、不触网、不查库，不修改 models.py）：app/intent.py 实现 parse_intent(message, session_ctx=None)->Intent：预算（预算X、X元/块、X千/Xk、不超过/最多/上限、X万）、品牌别名表（小米/红米/redmi/iQOO/一加/荣耀/华为/苹果/iPhone/vivo/OPPO/realme/真我，最长优先，支持「或」多品牌）、场景关键词（游戏/拍照/续航/轻薄）、「旗舰影像/旗舰拍照」置 flags.require_flagship_camera、数量「N 款/台/部」限 1–10 默认 3、对比句式「对比 A 和/与/跟/、/vs B」、会话白名单继承（budget/brands/scenarios/want_count，不继承 flags）、「不要/去掉/不考虑/排除+品牌」移除品牌、「放宽」清空旗舰标记。app/recommender.py 实现 filter_phones（price<=budget、brand in brands、旗舰 camera_score>=85）、场景权重表（游戏 antutu.70/camera.10/battery.10/charging.05/weight.05；拍照 camera.70/antutu.10/battery.10/charging.05/weight.05；续航 battery.55/charging.35/camera.05/antutu.05；轻薄 weight.65/camera.15/battery.10/charging.10；综合 antutu.35/camera.30/battery.20/charging.10/weight.05），全量目录 min–max 归一化（weight 取反，camera_score/100 直接使用），多场景权重取平均，score=round(100*Σw*norm,1)，排序 score 降序→price 升序→id 升序，取 want_count，reason/highlights/matched_scenarios 生成；无结果返回 question(kind=no_match, message, options≤3 且可被 parse_intent 重新解析，绝不自动放宽预算)。app/compare.py 实现 build_comparison(phones)->CompareTable（8 个固定行：price/元/lower、chipset/none、antutu_score/万/higher、camera_score/分/higher、battery_mah/mAh/higher、charging_w/W/higher、screen_size/英寸/none、weight_g/g/lower；best_ids；extras 含 tags 与 summary；note）。测试：test_intent.py（各类预算/品牌/场景/数量/旗舰 flag/对比/继承/排除/放宽）；test_recommend.py（结果全部 ≤ 预算、品牌过滤仅目标品牌、游戏按跑分/拍照按影像/续航按电池+充电排序、游戏场景下跑分高者优先于影像高者、旗舰+1000 预算无结果返回 no_match 且 options 能解析、score 范围 0–100）；test_compare_builder.py（8 行、best_ids 正确、extras、note）。验收：pytest -q tests/test_intent.py tests/test_recommend.py tests/test_compare_builder.py。",
      "assignedAgent": "后端工程师",
      "dependencies": [2],
      "declared_files": [
        "app/intent.py",
        "app/recommender.py",
        "app/compare.py",
        "tests/test_intent.py",
        "tests/test_recommend.py",
        "tests/test_compare_builder.py"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q", "tests/test_intent.py", "tests/test_recommend.py", "tests/test_compare_builder.py"], "timeoutMs": 120000, "required": true }
      ]
    },
    {
      "id": 4,
      "requirementIds": ["req-llm-fallback"],
      "description": "文案与 LLM 降级（不修改 models.py）：app/content.py 实现 render_content(intent, recommendations, question, compare)->list[str]（纯规则模板，按句切分 1–n 段；有结果时说明预算/品牌/场景与每款理由；无结果时说明无匹配原因与放宽建议；对比时概述最优项）；build_prompt(intent, recommendations, compare)->str。app/llm.py 定义 LLMEnhancer 协议/基类、DisabledLLM（enhance 返回 None）、get_llm_enhancer()：仅当 PHONEPICK_LLM_ENABLED 为真时构造可选的 HttpLLMEnhancer（3 秒超时、无 key 时直接返回 None、捕获一切异常返回 None），默认 DisabledLLM；不写入任何密钥。测试：test_content.py 断言文案含预算数字、场景词、推荐理由（含手机名与价格）及无结果文案/options；test_llm_fallback.py 断言默认 DisabledLLM 下 get_llm_enhancer().enhance 返回 None、抛异常/超时被吞掉并回退规则文案、monkeypatch 注入成功假 LLM 时文案采用 LLM 输出且 source 标记正确。验收：pytest -q tests/test_content.py tests/test_llm_fallback.py。",
      "assignedAgent": "后端工程师",
      "dependencies": [3],
      "declared_files": [
        "app/content.py",
        "app/llm.py",
        "tests/test_content.py",
        "tests/test_llm_fallback.py"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q", "tests/test_content.py", "tests/test_llm_fallback.py"], "timeoutMs": 120000, "required": true }
      ]
    },
    {
      "id": 5,
      "requirementIds": ["req-chat-api"],
      "description": "聊天 SSE 与 App 装配：app/sse.py 提供 format_sse(event, data, seq)->str（event/id/data 帧，json ensure_ascii=False）与 StreamingResponse 辅助；app/api/__init__.py；app/api/chat.py 实现 POST /api/chat：校验 ChatRequest，解析 session（无/未知则新建，resumed 标记），保存用户消息；按顺序生成 SSE：session→intent→（question）→（phones）→（compare，当 compare_request 存在时按 id/名称包含/品牌+关键词解析并调用 build_comparison，解析不到则 question(kind=clarify)）→content×n（优先 get_llm_enhancer().enhance，返回 None/异常则 render_content，source 相应标注 rule/llm）→done；全程 try/except 兜底，任何内部错误输出规则 content 与 done，不返回 5xx；会话上下文更新（budget/brands/scenarios/want_count 白名单）并保存 assistant 消息；LLM 通过 app.api.chat.get_llm_enhancer 间接调用（便于 monkeypatch）。app/main.py 创建 FastAPI app、lifespan 调用 db.init_db、CORSMiddleware（allow localhost:5173/127.0.0.1:5173 及 "*" 方法/头）、挂载 chat 路由（本任务不引用尚未存在的 phones/compare 路由）。测试：test_chat_sse.py 用 with TestClient(app) 断言 200、content-type text/event-stream、事件顺序 session/intent/phones/content/done、「预算 3000，喜欢拍照和续航，推荐 3 款」所有 phones ≤3000 且 content 含理由、无结果场景出现 question 且 options 非空、monkeypatch get_llm_enhancer 抛异常仍 200 且 source=rule；test_chat_session.py 断言无 session_id 生成 sess_ 前缀、带 session_id 第二轮继承预算、放宽/排除修正生效。验收：pytest -q tests/test_chat_sse.py tests/test_chat_session.py。",
      "assignedAgent": "后端工程师",
      "dependencies": [4],
      "declared_files": [
        "app/sse.py",
        "app/api/__init__.py",
        "app/api/chat.py",
        "app/main.py",
        "tests/test_chat_sse.py",
        "tests/test_chat_session.py"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q", "tests/test_chat_sse.py", "tests/test_chat_session.py"], "timeoutMs": 120000, "required": true }
      ]
    },
    {
      "id": 6,
      "requirementIds": ["req-query-compare-api", "req-data"],
      "description": "查询与对比 REST API：app/api/phones.py 实现 GET /api/phones（budget:int≥0 可选、brand 逗号分隔多品牌可选、scenario ∈ 游戏/拍照/续航/轻薄 可选、limit 1–50 默认 20；非法参数 422；调用 referee/recommender 的过滤与排序，返回 PhoneListResponse{items: PhoneRecommendation[], total}，reason 为场景或综合理由）；app/api/compare.py 实现 POST /api/compare（ids 去重后 2–4 个，否则 422；存在未知 id 返回 404 {"detail":"未找到以下手机: ..."}；调用 build_comparison 返回 CompareTable）；扩展 app/main.py 挂载 phones/compare 路由并保持已有 chat 路由、lifespan、CORS 不变，GET /api/health 返回 {"status":"ok","phones":<条数>}。测试：test_phones_api.py（budget 过滤全部 ≤budget、brand 单品牌与逗号多品牌、scenario 排序首位满足对应指标最优、limit 生效、非法参数 422、无匹配返回空 items）；test_compare_api.py（2 个 id 返回 8 行 rows 且 best_ids 正确、extras 含 tags/summary、未知 id 404、1 个 id 422）；test_app_smoke.py（health 返回 26、CORS 预检含 access-control-allow-origin、lifespan 后数据就绪）。验收：pytest -q tests/test_phones_api.py tests/test_compare_api.py tests/test_app_smoke.py，并跑全量 pytest -q。",
      "assignedAgent": "后端工程师",
      "dependencies": [5],
      "declared_files": [
        "app/api/phones.py",
        "app/api/compare.py",
        "app/main.py",
        "tests/test_phones_api.py",
        "tests/test_compare_api.py",
        "tests/test_app_smoke.py"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q", "tests/test_phones_api.py", "tests/test_compare_api.py", "tests/test_app_smoke.py"], "timeoutMs": 120000, "required": true },
        { "cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true }
      ]
    },
    {
      "id": 7,
      "requirementIds": ["req-frontend-skeleton"],
      "description": "前端工程骨架与 API 客户端（只实现契约，不依赖后端运行）：frontend/package.json（scripts：dev=vite、build=tsc --noEmit && vite build、test=vitest run；deps react/react-dom；devDeps vite、@vitejs/plugin-react、typescript、vitest、jsdom、@testing-library/react、@testing-library/jest-dom、@testing-library/user-event、@types/react、@types/react-dom、@types/node）、frontend/index.html（root 挂载点、lang=zh-CN、title PhonePick 手机选购助手）、frontend/vite.config.ts（react 插件；server.proxy '/api'→'http://127.0.0.1:8000'；test: environment jsdom、globals false、setupFiles ['./vitest.setup.ts']）、frontend/tsconfig.json（strict、jsx react-jsx、moduleResolution bundler、include src）、frontend/vitest.setup.ts（import '@testing-library/jest-dom/vitest'）；src/main.tsx 挂载 App；src/vite-env.d.ts；src/types.ts 按 docs/api-contract.md 镜像 Phone、PhoneRecommendation、IntentView、QuestionPayload、CompareRow、CompareTable、ChatEvent 各事件 data 类型与联合类型、ApiError；src/api/client.ts 实现 parseSSE(stream, onEvent)（TextDecoder 流式、跨 chunk 缓冲、按空行切帧、解析 event:/data: 多行、忽略注释/空帧）、sendChat(message, sessionId, onEvent, signal?)、fetchPhones(params)、postCompare(ids)、ApiError（非 2xx 时读取 detail 抛出）；src/App.tsx 为最小占位组件（标题 + 「正在加载」文案），不引入未创建的模块；src/__tests__/client.test.ts 用构造 ReadableStream 分块喂入含跨 chunk 的 SSE 文本断言 onEvent 收到正确 event/data、sendChat mock fetch 返回事件流、postCompare 解析响应、HTTP 500 抛 ApiError。验收：npm test -- src/__tests__/client.test.ts 与 npm run build（cwd=frontend）。",
      "assignedAgent": "前端工程师",
      "dependencies": [1],
      "declared_files": [
        "frontend/package.json",
        "frontend/index.html",
        "frontend/vite.config.ts",
        "frontend/tsconfig.json",
        "frontend/vitest.setup.ts",
        "frontend/src/main.tsx",
        "frontend/src/vite-env.d.ts",
        "frontend/src/types.ts",
        "frontend/src/api/client.ts",
        "frontend/src/__tests__/client.test.ts",
        "frontend/src/App.tsx"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": "frontend", "command": "npm", "args": ["test", "--", "src/__tests__/client.test.ts"], "timeoutMs": 180000, "required": true },
        { "cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 180000, "required": true }
      ]
    },
    {
      "id": 8,
      "requirementIds": ["req-phone-cards"],
      "description": "手机卡片与列表组件：src/components/PhoneCard.tsx 接收 {phone: PhoneRecommendation, selected: boolean, onToggle(id): void}，展示名称、品牌、价格（¥ 千分位）、芯片、安兔兔跑分（万）、影像评分、电池 mAh / 充电 W、屏幕英寸 / 重量 g、tags 标签、推荐理由 reason、highlights；右上角复选框（accessible label 含手机名），选中时加 selected 样式与「已选」标记；src/components/PhoneList.tsx 接收 {items, selectedIds: Set<string>, onToggle}，空数组返回空状态提示「暂无可推荐的手机」，否则卡片网格（class phone-grid）；组件使用全局 class（样式在任务 9 的 styles.css 定义），不直接调用网络。src/__tests__/PhoneCard.test.tsx 渲染样例推荐数据断言名称/价格/参数/理由可见、点击复选框触发 onToggle(id)、selected=true 显示已选态、PhoneList 空数组显示空状态且多卡片渲染。验收：npm test -- src/__tests__/PhoneCard.test.tsx（cwd=frontend）。",
      "assignedAgent": "前端工程师",
      "dependencies": [7],
      "declared_files": [
        "frontend/src/components/PhoneCard.tsx",
        "frontend/src/components/PhoneList.tsx",
        "frontend/src/__tests__/PhoneCard.test.tsx"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": "frontend", "command": "npm", "args": ["test", "--", "src/__tests__/PhoneCard.test.tsx"], "timeoutMs": 180000, "required": true }
      ]
    },
    {
      "id": 9,
      "requirementIds": ["req-chat-ui", "req-frontend-skeleton"],
      "description": "聊天流式界面、App 装配与全局样式：src/hooks/useChat.ts 管理 messages（user/assistant，assistant 含 streaming 标记）、intent、recommendations、question、compare、isStreaming、error、sessionId；send(text) 清空本轮 recommendations/compare/question、压入用户消息与流式 assistant 占位，调用 sendChat 把 session/intent/content/phones/question/compare/done 事件归位（content 追加到当前 assistant 消息），异常设置 error 保留输入供 retry()；src/components/MessageBubble.tsx 渲染消息（用户/助手、流式光标、question 提示与 options 按钮点击回调 onOption）；src/components/ChatPanel.tsx 接收 chat 控制器 props：输入框 + 发送按钮（空文本或 isStreaming 时禁用）、消息列表、空状态（引导语与 4 条示例问句按钮，点击即发送）、加载状态「正在思考…」、错误气泡与「重试」按钮、清空对话按钮；src/App.tsx 替换占位：Header「PhonePick 手机选购助手」、桌面双栏（左聊天面板、右结果面板=PhoneList 卡片网格，此任务不含对比接线）<768px 单栏堆叠，塞入 useChat，处理 phones/question/compare 事件（compare 事件先渲染简单文本提示，任务 10 接入 CompareView）；src/styles.css 全局样式与响应式（CSS 变量、聊天区滚动、卡片网格 repeat(auto-fill,minmax(260px,1fr))、@media max-width:768px 单栏、按钮/输入/错误/空态样式、.selected 高亮、流式光标动画）。src/__tests__/ChatPanel.test.tsx mock src/api/client：输入并发送→输入框清空且出现用户消息、流式 content 逐块追加到助手消息、发送中按钮禁用并显示正在思考、options 按钮点击触发新发送、sendChat 拒绝时显示错误态并可点击重试、初始空态显示示例问句；src/__tests__/App.test.tsx mock sendChat 用异步事件序列驱动完整 App：初始空态、发送后渲染手机卡片、错误态显示重试、点击示例问句触发发送。验收：npm test（全量）与 npm run build（cwd=frontend）。",
      "assignedAgent": "前端工程师",
      "dependencies": [8],
      "declared_files": [
        "frontend/src/hooks/useChat.ts",
        "frontend/src/components/ChatPanel.tsx",
        "frontend/src/components/MessageBubble.tsx",
        "frontend/src/App.tsx",
        "frontend/src/styles.css",
        "frontend/src/__tests__/ChatPanel.test.tsx",
        "frontend/src/__tests__/App.test.tsx"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 180000, "required": true },
        { "cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 180000, "required": true }
      ]
    },
    {
      "id": 10,
      "requirementIds": ["req-compare-ui"],
      "description": "对比视图与 App 对比接线：src/components/CompareView.tsx 接收 {table: CompareTable, onClear(): void, onClose(): void}，渲染对比表格（首列指标名含单位，其余列手机名称+价格；rows 的 8 项；values 中 best_ids 命中单元格加 .best 样式并标注「最优」；按 better 显示更高/更低提示；extras 区渲染 tags 与 summary；note 文案；「清空选择」「关闭」按钮；table 为空或 items<2 时显示提示）；src/App.tsx 扩展：维护 selectedIds（Set），传给 PhoneList 的 selectedIds/onToggle；选中≥2 时底部对比栏显示「对比所选 (n)」按钮（<2 禁用并提示「至少选择 2 款手机」），点击调用 postCompare(ids) 设置 compareTable；选中 1 款或清空时更新；聊天 compare 事件直接设置 compareTable；CompareView 显示时渲染在结果面板顶部（或作为覆盖面板），onClear 清空 selectedIds 与 compareTable，onClose 仅隐藏；处理 postCompare 失败显示错误提示。src/__tests__/CompareView.test.tsx 断言 8 行渲染、best_ids 单元格高亮与「最优」标记、extras/note 展示、清空/关闭回调、空数据提示；src/__tests__/AppCompare.test.tsx mock client：发送后渲染 3 张卡片→未选时按钮禁用→勾选 2 张按钮可用显示数量→点击调用 postCompare 并渲染 CompareView→清空后对比视图消失；postCompare 拒绝显示错误。验收：npm test（全量）与 npm run build（cwd=frontend）。",
      "assignedAgent": "前端工程师",
      "dependencies": [9],
      "declared_files": [
        "frontend/src/components/CompareView.tsx",
        "frontend/src/__tests__/CompareView.test.tsx",
        "frontend/src/__tests__/AppCompare.test.tsx",
        "frontend/src/App.tsx"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 180000, "required": true },
        { "cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 180000, "required": true }
      ]
    },
    {
      "id": 11,
      "requirementIds": ["req-acceptance-docs", "req-rules", "req-chat-api", "req-compare-ui"],
      "description": "端到端验收测试与 README：tests/test_acceptance_examples.py 使用 TestClient（with 语句触发 lifespan，依赖 tests/conftest.py 的临时库）对 4 条示例问句做端到端断言：①「预算 3000，喜欢拍照和续航，推荐 3 款」→ session/intent/phones/content/done 顺序、phones.items 全部 price≤3000 且非空、content 文本包含推荐理由（含手机名与价格）；②「只考虑小米或红米，预算 2500」→ phones.items 的 brand 仅 ∈ {小米,红米} 且 price≤2500；③「预算 1000，想要旗舰影像」→ 出现 question(kind=no_match) 且 message 含无匹配/放宽语义、options 非空且至少一条可被 parse_intent 解析后在该预算下得到结果或改变约束；④「对比小米 14 和 iPhone 15」→ 出现 compare 事件且 rows 为 8 项、items 含两款；另加 GET /api/phones 与 POST /api/compare 的冒烟断言。README.md（根目录）：项目简介、技术栈、目录结构、环境要求、后端启动（python -m venv、pip install -r requirements.txt、uvicorn app.main:app --port 8000）、前端启动（cd frontend、npm install、npm run dev，/api 代理说明）、测试与验收命令（pytest -q；cd frontend && npm test；npm run build）、样例数据来源（内置 26 条，data/phonepick.db 运行时生成，PHONEPICK_DB_PATH 可覆盖）与字段说明、意图解析规则、场景权重表、硬预算与无结果策略、LLM 可选增强与降级说明（不写入密钥）、SSE 事件表、docs/api-contract.md 位置、已知限制。验收：根目录 pytest -q；frontend 目录 npm test 与 npm run build。",
      "assignedAgent": "测试工程师",
      "dependencies": [6, 10],
      "declared_files": [
        "tests/test_acceptance_examples.py",
        "README.md"
      ],
      "allowed_scopes": [],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 180000, "required": true },
        { "cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 180000, "required": true },
        { "cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 180000, "required": true }
      ]
    }
  ]
}
```

**请确认以下两点后我会按此计划推进（或转交编排执行）：**
1. 任务 1 的契约文档由后端工程师落盘，前端任务 7 与后端任务 2 都只依赖该文档，双方并行且无文件重叠。
2. 对比意图在 `/api/chat` 中额外发出 `compare` 事件（规格要求事件「至少包括」所列类型）；若你希望严格只发 6 种事件，可改为仅走 `content` 文本提示，由前端单独调 `/api/compare`，其余设计不变。
