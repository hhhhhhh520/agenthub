架构师已完成方案设计，以下是 **architecture.md**（第一部分）与 **plan.json**（第二部分）。当前工作区仅有 `EVAL_SPEC.md`，架构师为只读角色，因此不写入任何文件；方案待你确认后再由编排器派发。

---

# PhonePick Assistant — 架构设计（architecture.md）

## 1. 技术栈与选型理由
| 层 | 选型 | 理由 |
|---|---|---|
| 后端 | Python 3 + FastAPI + SQLite（`sqlite3` 标准库）+ Pydantic v2 | 规格要求；SSE 用 `StreamingResponse`，无需额外依赖 |
| 后端测试 | pytest + FastAPI `TestClient`（httpx） | `httpx` 可直接读取流式响应体 |
| 前端 | React 18 + Vite 5 + TypeScript（strict） | 规格要求；Vite 代理 `/api` 到 8000 |
| 前端测试 | Vitest + jsdom + @testing-library/react + jest-dom + user-event | 与 Vite 共享配置 |
| LLM | 可选增强：`LLM_ENABLED`（默认关闭）+ 环境变量注入密钥 | 不写任何密钥；未配置/异常/超时一律回退到规则文本 |

## 2. 目录结构与模块边界
```
docs/api-contract.md            # 共享契约（先于前后端开发）
app/
  config.py  db.py  repository.py  schemas.py  main.py
  data/phones.json              # 24 条样例数据
  api/chat.py  phones.py  compare.py
  services/intent.py scoring.py recommender.py session.py compare.py llm.py
tests/                          # conftest.py + 单元/接口/验收测试
frontend/
  package.json vite.config.ts tsconfig.json index.html
  src/main.tsx App.tsx App.css types.ts
  src/api/{client.ts,sse.ts}    # fetch SSE 客户端 + 增量解析器
  src/chat/{useChat.ts,ChatPanel.tsx,MessageList.tsx,chat.css}
  src/phones/{PhoneCard,PhoneGrid,CompareBar,FilterBar,StatusViews}.tsx + phones.css
  src/compare/{useCompare.ts,CompareView.tsx,compare.css}
```
依赖方向：`api → services → repository → db`；前端 `components → hooks(useChat/useCompare) → api(client/sse) → types`，组件不直接 `fetch`。

## 3. 数据模型
`Phone`：`id, brand, name, price(int 元), chipset, antutu_score, camera_score(0–100), battery_mah, charging_w, screen_size(英寸), weight_g, tags(string[]), summary`。SQLite 表 `phones`（主键 `id`，`tags` 存 JSON 字符串），启动时从 `phones.json` 幂等 seed；DB 路径函数 `get_db_path()` 惰性读取 `PHONEPICK_DB_PATH`（默认 `data/phone_pick.db`）。

**样例数据（24 条，人工整理、参数仅供演示）**：id | 品牌 名称 | 价 | 芯片 | 跑分 | 影像 | 电池 | 充电 | 屏 | 重 | 标签
- xiaomi-15 | 小米 15 | 4499 | 骁龙8至尊版 | 265万 | 92 | 5400 | 90 | 6.36 | 191 | 拍照/旗舰/小屏
- xiaomi-15-pro | 小米 15 Pro | 5299 | 骁龙8至尊版 | 270万 | 95 | 6100 | 90 | 6.73 | 213 | 拍照/旗舰/续航/游戏
- xiaomi-14 | 小米 14 | 2999 | 骁龙8 Gen3 | 210万 | 90 | 4610 | 90 | 6.36 | 193 | 拍照/旗舰/小屏
- redmi-k80 | 红米 K80 | 2499 | 骁龙8 Gen3 | 215万 | 78 | 6550 | 120 | 6.67 | 206 | 游戏/续航/性价比
- redmi-k80-pro | 红米 K80 Pro | 3299 | 骁龙8至尊版 | 260万 | 82 | 6000 | 120 | 6.67 | 212 | 游戏/续航/拍照
- redmi-note-14-pro | 红米 Note 14 Pro | 1499 | 天玑7300 | 75万 | 72 | 5500 | 45 | 6.67 | 190 | 续航/性价比/轻薄
- huawei-mate-70-pro | 华为 Mate 70 Pro | 6499 | 麒麟9020 | 125万 | 96 | 5700 | 100 | 6.9 | 221 | 拍照/旗舰/续航
- huawei-nova-13 | 华为 nova 13 | 2699 | 麒麟8000A | 90万 | 85 | 5000 | 66 | 6.7 | 195 | 拍照/自拍/轻薄
- honor-magic7 | 荣耀 Magic7 | 4499 | 骁龙8至尊版 | 268万 | 92 | 5650 | 100 | 6.78 | 199 | 拍照/旗舰/续航/游戏
- honor-x60 | 荣耀 X60 | 1199 | 天玑7025 | 62万 | 65 | 5800 | 35 | 6.78 | 189 | 续航/性价比/轻薄
- oppo-find-x8 | OPPO Find X8 | 4199 | 天玑9400 | 255万 | 94 | 5630 | 80 | 6.59 | 193 | 拍照/旗舰/轻薄
- oppo-reno13-pro | OPPO Reno13 Pro | 3499 | 天玑8350 | 145万 | 87 | 5800 | 80 | 6.83 | 197 | 拍照/自拍/续航
- vivo-x200-pro | vivo X200 Pro | 5299 | 天玑9400 | 260万 | 97 | 6000 | 90 | 6.78 | 223 | 拍照/旗舰/续航
- vivo-s20-pro | vivo S20 Pro | 3299 | 天玑9300+ | 190万 | 86 | 5500 | 90 | 6.78 | 194 | 拍照/自拍/轻薄
- iqoo-13 | iQOO 13 | 3999 | 骁龙8至尊版 | 272万 | 80 | 6150 | 120 | 6.82 | 213 | 游戏/旗舰/续航
- iqoo-z9-turbo | iQOO Z9 Turbo | 1999 | 骁龙8s Gen3 | 165万 | 70 | 6000 | 80 | 6.78 | 196 | 游戏/续航/性价比
- oneplus-13 | 一加 13 | 4499 | 骁龙8至尊版 | 269万 | 93 | 6000 | 100 | 6.82 | 213 | 拍照/旗舰/续航/游戏
- oneplus-ace-5 | 一加 Ace 5 | 2499 | 骁龙8 Gen3 | 220万 | 76 | 6415 | 80 | 6.78 | 208 | 游戏/续航/性价比
- iphone-16 | 苹果 iPhone 16 | 5999 | A18 | 165万 | 90 | 3561 | 30 | 6.1 | 170 | 拍照/旗舰/小屏/轻薄
- iphone-16-pro-max | 苹果 iPhone 16 Pro Max | 9999 | A18 Pro | 185万 | 98 | 4685 | 45 | 6.9 | 227 | 拍照/旗舰/续航
- samsung-s25 | 三星 Galaxy S25 | 5999 | 骁龙8至尊版 | 262万 | 90 | 4000 | 25 | 6.2 | 162 | 拍照/旗舰/小屏/轻薄
- samsung-a56 | 三星 Galaxy A56 | 2499 | 猎户座1580 | 72万 | 74 | 5000 | 25 | 6.7 | 198 | 续航/性价比
- realme-gt7 | 真我 GT7 | 3299 | 骁龙8至尊版 | 265万 | 76 | 6500 | 120 | 6.8 | 214 | 游戏/续航/性价比
- realme-neo7-se | 真我 Neo7 SE | 1799 | 天玑8400-Max | 158万 | 68 | 7000 | 80 | 6.78 | 194 | 游戏/续航/性价比

**数据硬约束**（测试必查）：20≤条数≤30；id 唯一；最低价 1199>1000（保证“预算 1000”必无结果）；≤3000 的 ≥6 条；小米/红米且 ≤2500 的 ≥2 条；影像≥85 的机型最低价 2999（用于放宽建议）。

## 4. REST 契约
统一前缀 `/api`；错误包 `{"detail": {"code": string, "message": string, ...extra}}`（校验错误 code=`VALIDATION_ERROR`，含 `errors`）。
- `GET /api/health` → `{status:"ok", phone_count, llm_enabled}`
- `GET /api/phones?budget=3000&brand=小米&scenario=拍照&limit=20&sort=score`：budget 硬过滤 `price≤budget`；brand 精确匹配；scenario 接受中文标签或英文键（gaming/camera/battery/light），非法值 422 `INVALID_SCENARIO`；sort∈`score|price_asc|price_desc`，默认 `score`（有场景用场景分，无场景用综合分）。响应 `{phones: Phone[], total, filters:{budget, brand, scenario, scenario_label, sort}}`
- `GET /api/phones/{id}` → `Phone`；不存在 404 `PHONE_NOT_FOUND`
- `POST /api/compare` 请求 `{"ids":["xiaomi-14","redmi-k80"]}`：去重保序后 2–4 个，否则 422 `INVALID_COMPARE_IDS`；未知 id 404 `PHONE_NOT_FOUND`（带 `missing_ids`）。响应 `CompareResponse`：
  - `ids`, `phones: Phone[]`, `summary`
  - `dimensions[]` 固定顺序：`price`(价格,元,lower)、`chipset`(芯片,"",info)、`antutu_score`(安兔兔跑分,分,higher)、`camera_score`(影像评分,分,higher)、`battery_mah`(电池容量,mAh,higher)、`charging_w`(充电功率,W,higher)、`screen_size`(屏幕尺寸,英寸,info)、`weight_g`(重量,g,lower)；每维 `{key, label, unit, better, values:{phoneId: number|string}, best_ids: string[]}`（info 为 `[]`，并列全选）
- `POST /api/chat` 请求 `{"message": string(1..500), "session_id"?: string|null}` → SSE

## 5. SSE 契约（`POST /api/chat`）
响应头 `Content-Type: text/event-stream`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`。每帧：`event: <name>\ndata: <单行 JSON>\n\n`（`ensure_ascii=False`）。

| 事件 | data 字段 | 说明 |
|---|---|---|
| `session` | `{session_id, created}` | 必为第 1 帧；无 session_id 时服务端生成 |
| `intent` | `ChatIntent`：`{query_type:"recommend"\|"compare", budget_max, brands[], scenarios[], scenario_labels[], limit, flagship, compare_ids[]}` | 必为第 2 帧 |
| `question` | `{reason:"no_match"\|"need_clarify"\|"compare_target_missing", text, suggestions: string[]}` | 每个 suggestion 都是可直接发送的完整问句 |
| `phones` | `{phones: RecommendedPhone[], total_candidates}`；`RecommendedPhone = Phone + {reason, match_score, matched_scenarios[], highlights[]}` | 有推荐结果时发一次；无结果时**不发** |
| `compare` | 与 `POST /api/compare` 响应同构的 `CompareResponse` | 对比意图解析出 ≥2 款时发一次 |
| `content` | `{delta, text, index, final}`：`text` 为截至当前的累积全文，前端以 `text` 为准；末帧 `delta:""`, `final:true` | 自然语言说明，按句切分为多帧模拟流式 |
| `error` | `{code, message}` | 仅内部异常时发，之后仍发 `done`（不得 503） |
| `done` | `{session_id, fallback_used, elapsed_ms}` | 必为最后 1 帧 |

**分支与顺序**：`session → intent → 分支 → done`：
1. compare 且 `compare_ids≥2`：`compare → content → done`
2. compare 但匹配 <2：`question(compare_target_missing) → content → done`
3. recommend 且预算/品牌/场景全缺失：`question(need_clarify) → content → done`
4. recommend 有结果：`phones → content → done`
5. recommend 无结果：`question(no_match) → content → done`

## 6. 规则引擎
- **意图解析**：预算（`预算N`、`不超过N`、`N元以内/以下/块`）；品牌别名（红米/Redmi→红米、一加/OnePlus→一加、苹果/iPhone→苹果、真我/realme→真我；支持“小米或红米”）；场景（游戏/电竞/王者/原神→gaming；拍照/影像/摄影/相机/自拍→camera；续航/电池/充电/待机→battery；轻薄/轻便/手感/小屏/轻/薄→light）；数量（`推荐N款`，默认 3，夹取 1..5）；旗舰（旗舰/顶级/高端）；对比（含 对比/比较，名称/`品牌+名称`/id 归一化去空格小写后**最长匹配优先并消费区间**，收集 `compare_ids`）。
- **归一化**：在完整数据集上做 min-max 归一化（退化区间取 0.5），得分稳定不随筛选池抖动。
- **子分**：`gaming=norm(antutu_score)`；`camera=norm(camera_score)`；`battery=0.65·norm(battery_mah)+0.35·norm(charging_w)`；`light=1−norm(weight_g)`；多场景等权平均；无场景综合权重 `gaming 0.35 / camera 0.25 / battery 0.25 / light 0.15`。
- **硬过滤**：`price≤budget_max`（绝不因数量不足放宽）；`brand∈brands`；旗舰下限（camera≥85 / antutu≥2,000,000 / battery_mah≥5500 / weight_g≤190；无场景时 price≥3500）。排序：`match_score` 降序 → `price` 升序 → `id` 升序；取前 `limit`。
- **理由生成**：`reason` 含场景关键指标数值与预算吻合说明；`highlights` 3–4 条短句。
- **无结果澄清**：`question.text` 给出具体数字（当前条件无匹配、可负担最低价等）；`suggestions` 给出可发送替代问句（如降到可负担的最低价格、去掉品牌限制、去掉旗舰要求）。
- **LLM 兜底**：`llm.generate_text(prompt, fallback_text)` 捕获一切异常/超时/未配置，返回 `{text, fallback_used}`，永不抛出；`done.fallback_used` 反映结果。默认 `LLM_ENABLED=false`。

## 7. 前端架构
- **数据流**：`App` 持有 `displayPhones / listTitle / selectedIds(≤4) / compareResult / view('recommend'|'compare')` 及加载/错误状态；`ChatPanel` 通过回调 `onIntent/onPhones/onQuestion/onCompare` 向上同步；`FilterBar` 调 `getPhones`，`useCompare` 调 `comparePhones`（聊天 `compare` 事件直接复用 `CompareView`，无需再请求）。
- **SSE**：`fetch` POST + `body.getReader()`；`sse.ts` 增量解析（跨 chunk 边界、`\r\n`、多行 `data`、注释行），`content` 帧用累积 `text` 覆盖当前助手消息实现打字机；`question.suggestions` 渲染为芯片，点击即发送该问句。
- **对比交互**：卡片勾选（上限 4，超限禁用并提示）→ 吸底 `CompareBar`（<2 禁用“开始对比”）→ `CompareView` 表格（首列维度、逆向/正向最佳单元格高亮“更优”、芯片等信息型维度不标优、表格横向滚动、首列 sticky）→ “返回”回到推荐。
- **状态**：`EmptyState`（初始引导 + 示例问句）、`LoadingState`（卡片骨架/对比加载）、`ErrorBanner`（错误信息 + 重试）；聊天、筛选、对比三条异步链路均有三态。
- **响应式**：桌面 `grid-template-columns: minmax(320px,400px) 1fr`；`≤900px` 单栏堆叠（聊天在上、结果在下、对比条吸底）；卡片网格 `repeat(auto-fill, minmax(240px,1fr))`。

## 8. 测试策略（映射规格）
- 后端：`test_repository`（数据约束/预算/品牌）→ `test_intent/scoring/recommender/fallback`（解析、三类排序方向、预算 3000 拍照+续航、小米或红米 2500、预算 1000 旗舰影像澄清、LLM 异常兜底）→ `test_chat_api`（事件序列/无结果无 phones/会话复用/compare/异常仍 200）→ `test_phones_api`、`test_compare_api`（8 维、422/404）→ `test_acceptance_e2e`（4 条示例问句）。
- 前端：`sse.test/client.test`（解析与分派）→ `useChat/ChatPanel.test`（发送与流式渲染、建议芯片、错误重试）→ `PhoneCard/StatusViews/CompareBar.test`（卡片字段与理由、三态）→ `CompareView/App.test`（多选→对比→返回、空/加载/错误）→ `acceptance.test`。
- 验收命令：`pytest -q`（根目录）、`npm test` 与 `npm run build`（`frontend/`）。

## 9. 任务拆分与依赖图
```
T1 接口契约(后端工程师, docs/api-contract.md)
 ├─ T2 后端骨架+数据+仓储 ─ T3 规则引擎 ─ T4 聊天 SSE ─ T5 查询/对比 REST
 └─ T6 前端骨架+类型+SSE客户端 ─ T7 聊天面板 ─┐
                                T8 卡片/状态/对比条 ─┴─ T9 对比视图+App集成
T10 验收测试+README(测试工程师) ← T5, T9
```
只读角色（产品经理、架构师）不分配任何写文件任务；`README.md` 由测试工程师落盘；前后端并行前已由 T1 锁定契约。

---

## 第二部分：plan.json


**请确认**：若认可以上架构、契约（SSE 事件名与字段、8 个对比维度、规则权重、24 条数据表）与 10 个任务计划，即可派发执行；若需调整（如数据条目、澄清策略或任务粒度），告知后我再修订 plan.json。
