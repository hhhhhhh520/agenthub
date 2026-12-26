我是**架构师**，负责需求对齐、架构设计与任务拆解。以下为 PhonePick 手机选购助手的架构方案与可执行任务计划（设计师只读，未在工作区写任何文件；代码由后续后端/前端/测试工程师按 plan.json 执行）。

---

# 第一部分：架构设计说明（architecture.md）

## 1. 需求对齐与关键决策

| 规格条目 | 落地模块 | 覆盖任务 |
|---|---|---|
| spec-1 手机数据库与幂等种子数据 | `app/config.py`、`app/db.py`、`app/seed_data.py`、`GET /api/health` | 任务 2 |
| spec-2 意图解析与推荐引擎 | `app/intent.py`、`app/recommender.py` | 任务 3（被任务 4/5 复用） |
| spec-3 SSE 聊天与会话续接 | `app/chat.py`、`app/routes_chat.py`、`app/llm.py` | 任务 5 |
| spec-4 查询与对比 REST | `app/compare.py`、`app/routes_phones.py` | 任务 4 |
| spec-5 聊天界面与多选对比 | `frontend/src/**` | 任务 6、7、8 |
| spec-6 响应式/无报错/验收 | 任务 6（favicon/基础样式）、任务 8（响应式打磨）、任务 9（README + 验收测试） | 任务 8、9 |

**关键架构决策**
1. **Schema-First**：任务 1 先由后端工程师落盘 `docs/api-contract.md`，前后端所有字段名（snake_case）以它为准；`frontend/src/types.ts` 与 `app/schemas.py` 逐字段对齐。
2. **SSE 用 POST + fetch 流式读取**（非 `EventSource`，因为需要传 body）。前端自研增量解析器 `SseParser`，SSE 帧格式 `event: <name>` / `data: <json>` / 空行，JSON 使用 `ensure_ascii=False`。
3. **聊天请求全程 HTTP 200**：业务失败（无匹配、对比目标不明、甚至内部异常）都在 SSE 事件里表达（`question` / `error` + `done`），只有请求体校验失败（空消息、超长）返回 422。绝不因无 LLM Key 返回 503。
4. **零密钥可运行**：规则引擎独立完整；配置 `OPENAI_API_KEY` 时仅用于润色总结文案，2 秒超时、任何异常静默回退规则文案。
5. **确定性排序**：硬过滤 + 归一化加权打分，平分时按 `price asc → id asc` 兜底，所有断言可复现。
6. **无 404/无控制台错误**：`index.html` 内联 data-URI SVG `<link rel="icon">`，同时提供 `public/favicon.svg`；不加载任何外链字体、图片或 CDN。
7. **双通道运行**：开发态 Vite（5173，`/api` 代理到 `127.0.0.1:8000`）；生产态 `npm run build` 后由 FastAPI 托管 `frontend/dist`。后端启动自动初始化并幂等种子。
8. **移动端安全布局**：`html/body` 不允许横向溢出，所有 flex/grid 子项 `min-width: 0`，表格只在自身容器内横向滚动；对比托盘固定底部居中、无离屏入场动画、移动端 chips 区内滚。

## 2. 技术栈

| 层 | 选型 |
|---|---|
| 后端 | Python 3.10+、FastAPI（≥0.115）、Pydantic v2、SQLite（标准库 `sqlite3`）、Uvicorn、`httpx`（LLM 可选调用 + TestClient）、`pytest` |
| 前端 | React 18、Vite 5、TypeScript（strict）、Vitest、Testing Library、jsdom、user-event |
| 存储 | 单文件 SQLite；`PHONEPICK_DB_PATH` 可覆盖，默认 `<repo>/data/phonepick.db` |
| 可选增强 | OpenAI 兼容 `/chat/completions`（`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL`、`PHONEPICK_LLM_TIMEOUT` 默认 2.0s） |

## 3. 目录结构与模块边界

```
project/
├── EVAL_SPEC.md
├── README.md                      # 启动/测试/环境变量说明（任务 9）
├── requirements.txt / pytest.ini / .gitignore
├── docs/api-contract.md           # 唯一接口事实源（任务 1）
├── app/
│   ├── __init__.py
│   ├── config.py                  # 环境变量读取；is_llm_enabled()；llm_timeout()
│   ├── db.py                      # 建表/幂等 seed/phones·sessions·messages 访问
│   ├── seed_data.py               # 36 款种子 + 品牌别名 + 机型 aliases
│   ├── schemas.py                 # 全部 Pydantic v2 请求/响应/事件模型
│   ├── intent.py                  # 中文意图解析（预算/品牌/场景/对比/top_k）
│   ├── recommender.py             # 硬过滤、加权打分、理由、放宽建议
│   ├── compare.py                 # 机型名解析、8 维对比行与差异摘要
│   ├── llm.py                     # 可选 LLM 润色（2s 超时静默降级）
│   ├── chat.py                    # SSE 事件编排 + session 持久化 + 分块
│   ├── routes_phones.py           # GET /api/phones, POST /api/compare
│   ├── routes_chat.py             # POST /api/chat
│   └── main.py                    # create_app()：CORS/lifespan/路由/静态托管
├── tests/
│   ├── conftest.py                # tmp DB + 清 OPENAI_API_KEY + TestClient
│   ├── test_health_seed.py / test_intent.py / test_recommender.py
│   ├── test_compare.py / test_rest_api.py
│   ├── test_chat_sse.py / test_llm_fallback.py
│   └── test_acceptance.py         # 全栈验收（任务 9）
└── frontend/
    ├── package.json / tsconfig.json / vite.config.ts / index.html
    ├── public/favicon.svg
    └── src/
        ├── main.tsx / App.tsx / styles.css
        ├── types.ts               # 与契约逐字段一致
        ├── lib/sse.ts             # 增量 SSE 解析（纯函数，可测）
        ├── api.ts                 # streamChat / fetchPhones / postCompare / ApiError
        ├── hooks/useChat.ts / useCompareSelection.ts
        ├── components/MessageList.tsx / PhoneCard.tsx / CompareTable.tsx
        │             CompareTray.tsx / CompareView.tsx
        └── test/setup.ts + *.test.ts(x)
```

**模块边界**：`intent.py`、`recommender.py`、`compare.py` 为纯逻辑（不依赖 FastAPI，便于单测）；`routes_*` 只做参数校验/DB 读取/调用逻辑；`chat.py` 只编排事件；`llm.py` 可被整体回退。前端组件不直接 `fetch`，统一经 `api.ts`；`types.ts` 是唯一类型来源。

## 4. 数据层与种子数据

```sql
CREATE TABLE IF NOT EXISTS phones (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, brand TEXT NOT NULL, price INTEGER NOT NULL,
  chipset TEXT NOT NULL, antutu_score INTEGER NOT NULL, camera_score INTEGER NOT NULL,
  battery_mah INTEGER NOT NULL, charging_w INTEGER NOT NULL, screen_size REAL NOT NULL,
  weight_g INTEGER NOT NULL, tags TEXT NOT NULL, highlights TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]'          -- JSON 数组，仅内部机型解析用，不出现在 API 响应
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
);
```

- `db.ensure_initialized()`：`threading.Lock` + `CREATE TABLE IF NOT EXISTS` + `INSERT ... ON CONFLICT(id) DO UPDATE` upsert 种子，多次调用 `phone_count` 不变。连接按调用创建/关闭（`sqlite3.connect(path)`），每次从 `config.get_db_path()` 读取（测试用 `PHONEPICK_DB_PATH` 即时生效）。
- `config.is_llm_enabled()` 仅当 `OPENAI_API_KEY` 非空为 `true`，动态读环境变量。
- **种子基线 36 款**（≥24），12 品牌齐全，价格 ¥999–¥8999，每款 `tags ≥ 2`、`highlights 2~3 条`、`aliases` 含中英别名（如 `红米K70E`、`Xiaomi 14`）。推荐基线（名称｜品牌｜价格｜芯片｜安兔兔｜影像｜电池mAh｜充电W｜屏幕"｜重量g｜标签）：

```
小米 14｜小米｜3999｜骁龙 8 Gen 3｜2050000｜92｜4610｜90｜6.36｜193｜旗舰,影像,小屏
小米 14 Ultra｜小米｜6499｜骁龙 8 Gen 3｜2100000｜97｜5300｜90｜6.73｜224｜旗舰,影像,拍照,长焦
小米 13｜小米｜2799｜骁龙 8 Gen 2｜1700000｜88｜4500｜67｜6.36｜189｜旗舰,影像,轻薄
小米 Civi 2｜小米｜2399｜骁龙 7 Gen 1｜650000｜82｜4500｜67｜6.55｜171｜拍照,自拍,轻薄
Redmi 14C｜红米｜999｜Helio G81-Ultra｜260000｜45｜5160｜18｜6.88｜205｜入门,大电池,性价比
Redmi Note 13 Pro｜红米｜1499｜骁龙 7s Gen 2｜600000｜78｜5100｜67｜6.67｜187｜性价比,影像,拍照
Redmi Note 14 Pro+｜红米｜1999｜骁龙 7s Gen 3｜750000｜80｜6200｜90｜6.67｜205｜影像,拍照,续航,性价比
Redmi K70E｜红米｜1999｜天玑 8300-Ultra｜1450000｜72｜5500｜90｜6.67｜198｜性能,游戏,续航,性价比
Redmi Turbo 3｜红米｜1999｜骁龙 8s Gen 3｜1600000｜70｜5000｜90｜6.67｜179｜性能,游戏,轻薄,性价比
华为 nova 12｜华为｜2999｜麒麟 8000｜850000｜86｜4600｜100｜6.7｜191｜拍照,人像,自拍,轻薄
华为 Mate 60 Pro｜华为｜6999｜麒麟 9000S｜1300000｜93｜5000｜88｜6.82｜225｜旗舰,影像,卫星通信
华为 Pura 70 Ultra｜华为｜7499｜麒麟 9010｜1400000｜98｜5200｜100｜6.8｜226｜旗舰,影像,拍照,长焦
荣耀 Play 9T｜荣耀｜1199｜骁龙 4 Gen 2｜450000｜50｜6000｜35｜6.77｜197｜入门,续航,大电池
荣耀 X60 Pro｜荣耀｜1699｜骁龙 6 Gen 1｜550000｜65｜6600｜66｜6.78｜188｜续航,大电池
荣耀 200｜荣耀｜2699｜骁龙 7 Gen 3｜800000｜88｜5200｜100｜6.7｜187｜拍照,人像,影像,轻薄
荣耀 Magic6｜荣耀｜4399｜骁龙 8 Gen 3｜2100000｜90｜5450｜66｜6.78｜206｜旗舰,影像,续航
vivo Y200｜vivo｜1599｜骁龙 6 Gen 1｜560000｜60｜6000｜80｜6.78｜186｜续航,大电池
vivo S19｜vivo｜2499｜骁龙 7 Gen 3｜820000｜85｜6000｜80｜6.78｜193｜拍照,人像,轻薄,续航
vivo X100｜vivo｜3999｜天玑 9300｜2200000｜94｜5000｜120｜6.78｜206｜旗舰,影像,拍照
vivo X100 Ultra｜vivo｜6499｜骁龙 8 Gen 3｜2150000｜97｜5500｜80｜6.78｜229｜旗舰,影像,拍照,长焦
iQOO Z9 Turbo｜iQOO｜1999｜骁龙 8s Gen 3｜1600000｜68｜6000｜80｜6.78｜194｜游戏,性能,续航,性价比
iQOO 12｜iQOO｜3999｜骁龙 8 Gen 3｜2200000｜88｜5000｜120｜6.78｜203｜旗舰,游戏,性能,影像
OPPO Reno12｜OPPO｜2999｜天玑 8250｜900000｜86｜5000｜80｜6.7｜179｜拍照,人像,轻薄,影像
OPPO Find X7｜OPPO｜3999｜天玑 9300｜2150000｜95｜5000｜100｜6.78｜206｜旗舰,影像,拍照
OPPO Find X7 Ultra｜OPPO｜5999｜骁龙 8 Gen 3｜2150000｜98｜5000｜100｜6.82｜221｜旗舰,影像,拍照,双潜望
一加 Ace 3｜一加｜2599｜骁龙 8 Gen 2｜1700000｜78｜5500｜100｜6.78｜207｜性能,游戏,续航,性价比
一加 12｜一加｜4299｜骁龙 8 Gen 3｜2150000｜92｜5400｜100｜6.82｜220｜旗舰,影像,性能
realme V60｜realme｜1299｜天玑 6300｜480000｜55｜5000｜45｜6.67｜186｜性价比,续航
realme GT Neo6｜realme｜2099｜骁龙 8s Gen 3｜1600000｜72｜5500｜120｜6.78｜191｜性能,游戏,性价比,快充
realme GT5 Pro｜realme｜3299｜骁龙 8 Gen 3｜2100000｜90｜5400｜100｜6.78｜218｜旗舰,性能,影像
iPhone 15｜苹果｜5999｜A16 仿生｜1500000｜90｜3349｜20｜6.12｜171｜旗舰,小屏,轻薄,拍照
iPhone 15 Pro Max｜苹果｜8999｜A17 Pro｜1700000｜95｜4441｜27｜6.7｜221｜旗舰,影像,拍照,长焦
三星 Galaxy S24｜三星｜5999｜骁龙 8 Gen 3 for Galaxy｜2100000｜90｜4000｜25｜6.2｜167｜旗舰,小屏,轻薄,拍照
三星 Galaxy S24+｜三星｜6999｜骁龙 8 Gen 3 for Galaxy｜2050000｜88｜4900｜45｜6.7｜196｜旗舰,影像,续航
魅族 21｜魅族｜3399｜骁龙 8 Gen 3｜2100000｜84｜4800｜80｜6.79｜198｜旗舰,轻薄,性能,颜值
魅族 21 PRO｜魅族｜4999｜骁龙 8 Gen 3｜2100000｜88｜5050｜80｜6.79｜214｜旗舰,影像,轻薄
```

关键性质：最便宜 999（Redmi 14C，非旗舰），最贵 8999（iPhone 15 Pro Max）；**≤¥1000 无任何「旗舰」标签机型**（保证“预算 1000，想要旗舰影像”必然无匹配）；最便宜旗舰为小米 13（¥2799）。

## 5. 意图解析与推荐引擎

### 5.1 意图解析（`parse_intent(text) -> Intent`）
- **预算**（只识别 ≥100 的阿拉伯数字或带 `k/K/千` 后缀）：`预算 N` / `N 元|块` / `N 以内|以下|不超过` → `budget_max=N`；`N 左右` → `budget_min=round(0.85N)`、`budget_max=round(1.15N)`；`A-B` / `A到B` / `A~B` → `[A,B]`；`N 以上|起` → `budget_min=N`。**不得把「推荐 3 款」「对比 2 款」中的小数字当预算**。
- **品牌**（扫描文本别名，去重保序输出规范名）：小米/Xiaomi、红米/Redmi、华为/HUAWEI、荣耀/Honor、vivo、iQOO、OPPO、一加/OnePlus、realme/真我、苹果/iPhone/Apple、三星/Samsung/Galaxy、魅族/MEIZU。出现品牌即视为品牌约束（“只考虑/只看”等词不额外影响）。
- **场景**（去重保序输出 key）：`camera`（拍照/影像/相机/摄影/自拍/长焦/人像/徕卡）、`battery`（续航/电池/电量/待机/耐用）、`gaming`（游戏/性能/电竞/跑分）、`lightweight`（轻薄/手感/轻便/小屏/轻巧）、`value`（性价比/划算/实惠/便宜）、`flagship`（旗舰/高端/顶级）。
- **top_k**：`推荐 N 款` 等，默认 3（1~10）。
- **对比意图**：含 `对比|比较|哪个好|选哪个|vs|PK` 且能切出 ≥2 个目标 → `mode="compare"`；`compare_targets` 为按 `和|与|跟|、|还是|vs|PK` 切分并去掉 `对比/比较/手机/款/的` 等前后缀的原始字符串；否则 `mode="recommend"`。

### 5.2 硬过滤与打分
- **硬过滤**：`price ≤ budget_max`、`price ≥ budget_min`、`brand ∈ brands`（brands 非空时）、`scenarios` 含 `flagship` 时要求 `tags` 含「旗舰」。
- **归一化**：`norm(x, lo, hi)=clamp((x-lo)/(hi-lo),0,1)`，`inv=1-norm`，`tagHit(...)` 命中任一标签为 1 否则 0。
  - camera：`0.75*norm(camera_score,40,100) + 0.25*tagHit(影像,拍照,长焦,自拍)`
  - battery：`0.60*norm(battery_mah,4500,6600) + 0.30*norm(charging_w,18,120) + 0.10*tagHit(续航,大电池,快充)`
  - gaming：`0.70*norm(antutu_score,400000,2300000) + 0.30*tagHit(游戏,性能)`
  - lightweight：`0.65*inv(weight_g,165,230) + 0.20*inv(screen_size,6.1,6.9) + 0.15*tagHit(轻薄,小屏)`
  - value：`0.60*norm(antutu_score/price*1000,200000,900000) + 0.25*inv(price,999,8999) + 0.15*tagHit(性价比)`
  - flagship：`0.35*norm(antutu_score,400000,2300000) + 0.30*norm(camera_score,40,100) + 0.20*norm(charging_w,18,120) + 0.15*tagHit(旗舰)`
  - 总分 = 所选场景均值 ×100（保留 1 位小数）；无场景时 = `0.35*antutu + 0.25*camera + 0.20*battery + 0.20*value`。
- **排序**：`score desc → price asc → id asc`，取 `top_k`。
- **推荐理由**：每款 ≥3 条中文 reasons：命中场景模板（如“续航可靠：5500mAh 电池 + 90W 快充”）+ 预算余量/品牌命中 + 最高分参数/`highlights` + 兜底模板补齐。
- **无匹配放宽建议**（`no_match=true`，≥2 条，按顺序尝试，且每条 `query` 必须经 parse+recommend 验证可得到非空结果，带 depth 防递归）：① 提高预算到满足品牌+旗舰约束的最低价（如小米 13 ¥2799 → `预算 2799，旗舰影像`）；② 放宽旗舰要求、保留预算与其它场景（如 `预算 1000，喜欢拍照`）；③ 不限品牌；④ 取消预算；⑤ 兜底 `推荐 3 款热门手机`。文案用统一 `build_query()` 生成，保证可被解析器再次解析。

## 6. 接口契约（REST，细节以 `docs/api-contract.md` 为准）

**对象**：
```json
Phone = {id, name, brand, price, chipset, antutu_score, camera_score, battery_mah,
         charging_w, screen_size, weight_g, tags[], highlights[]}
RecommendedPhone = Phone + {score: number, reasons: string[]}
ScenarioKey = "camera" | "battery" | "gaming" | "lightweight" | "value" | "flagship"
Intent = {mode: "recommend"|"compare", raw_query, budget_min, budget_max,
          brands[], scenarios[], compare_targets[], top_k}
```

| 接口 | 请求 | 成功响应 | 错误 |
|---|---|---|---|
| `GET /api/health` | — | `{status:"ok", phone_count:int, llm_enabled:bool}` | — |
| `GET /api/phones` | query：`budget`(int，价格上限)、`brand`(重复参数或逗号/顿号分隔)、`scenario`(key 或中文别名，逗号分隔，未知值忽略)、`limit`(默认 20，1~100)、`offset`(默认 0) | `{phones: RecommendedPhone[], total, limit, offset}`；有 scenario 按 score desc，否则 price asc→antutu desc；`scenario` 仅影响排序，`budget/brand` 为硬过滤 | 非法数值 422 |
| `POST /api/compare` | `{ids: string[]}`；去重保序 | `{phones: Phone[], rows: CompareRow[8], summary}`；`CompareRow={key,label,unit,better:"higher"|"lower",values:[{phone_id,raw,display,is_best}],best_phone_ids[],diff_summary}` | 去重后 <2 → 400 `{detail:"至少需要选择 2 款不同的机型进行对比"}`；未知 id → 404 `{detail:"未找到以下机型：xxx、yyy"}` |

**对比 8 行固定顺序**：`price`(价格/元/lower) → `chipset`(芯片/按安兔兔最高判最优/higher) → `antutu_score`(安兔兔跑分/分/higher) → `camera_score`(影像评分/分/higher) → `battery_mah`(电池容量/mAh/higher) → `charging_w`(充电功率/W/higher) → `screen_size`(屏幕尺寸/英寸/higher) → `weight_g`(重量/g/lower)。每行 `best_phone_ids` 非空（并列全部标记），`display` 形如 `¥3999 / 骁龙 8 Gen 3 / 2050000 / 92 / 4610mAh / 90W / 6.36 英寸 / 193g`；每行有 `diff_summary`，顶层有 `summary`。

## 7. SSE 聊天协议

`POST /api/chat`，请求 `{message: string(1~500 去空白非空), session_id?: string|null}`；响应 `Content-Type: text/event-stream`，头 `Cache-Control: no-cache`、`X-Accel-Buffering: no`。

**帧格式**：`event: <name>` 换行 `data: <单行 JSON>` 换行 空行。

**事件顺序（严格）**：`session` → `intent` → `phones | compare | question` → `content`（≥1，实际生成 ≥2 块）→ `done`；内部异常时 `error` → `done`（仍 HTTP 200）。

| 事件 | data |
|---|---|
| `session` | `{session_id, created}`；新会话 `sess_` + 12 位 hex；存在则 `created:false` 复用；未知 id 新建新会话 `created:true` |
| `intent` | `Intent` |
| `phones` | `{phones: RecommendedPhone[], total: number, filters:{budget_min,budget_max,brands,scenarios,top_k}}` |
| `compare` | 与 `POST /api/compare` 响应完全一致（`CompareResponse`） |
| `question` | `{kind:"no_match"|"compare_ambiguous", message, suggestions:[{id,label,query}]}`（`no_match` 时 ≥2 条，`query` 为可直接再发的完整自然语句） |
| `content` | `{delta: string}`，按顺序拼接为完整回复 |
| `done` | `{session_id, mode:"recommend"|"compare"|"question", no_match: boolean}` |
| `error` | `{message}`（仅异常兜底） |

**流程**：session 落库（`sessions`/`messages`）→ `parse_intent` → 对比模式用 `compare.resolve_targets` 解析（名称归一化 + 别名；不足 2 款则 `question(kind="compare_ambiguous")` 并给示例对比 query）→ 推荐模式 `recommend`，空则 `question(kind="no_match")`，非空推 `phones` → 生成中文总结（可经 `llm.maybe_enhance` 2s 超时润色，失败静默用规则文案）→ 切成 ≥2 个 `content` 块 → `done`。

**四类核心问句预期**：① 预算 3000 拍照+续航 → 3 款 ≤3000，每款 reasons≥3；② 小米/红米 ≤2500 → 品牌仅限小米/红米；③ 预算 1000 旗舰影像 → `question(no_match)` + ≥2 可点建议；④ 对比 小米 14 和 Redmi K70E → `compare` 事件 8 行对比。

**LLM**：`llm_enabled = OPENAI_API_KEY 非空`。`maybe_enhance` 通过可 monkeypatch 的 `_post_chat()` 调用 `{OPENAI_BASE_URL}/chat/completions`，总超时 ≤2.0s（`PHONEPICK_LLM_TIMEOUT`），任何失败返回原文，不抛错、不 503。

## 8. 前端架构与交互

- **数据流**：`App` → `useChat`（消息流状态机，事件归并到 assistant 消息：`text/phones/compare/question/error/doneMode`）→ `MessageList` → `PhoneCard` / `CompareTable` / 建议按钮。`useCompareSelection` 管理勾选（toggle/remove/clear/isSelected）。`CompareTray` 与 `CompareView` 挂在 `App` 层。
- **首屏**：标题「PhonePick 手机选购助手」、空状态引导、≥4 个一键示例按钮（四类核心问句 + 1 条加分示例）、输入框（Enter 发送，Shift+Enter 换行，输入法 composing 不发送）与「发送」按钮（流式期间禁用）。
- **卡片**：名称、品牌、价格、7 项核心参数、highlights、≥3 条推荐理由、「加入对比」勾选控件（选中态可测试）。
- **question**：渲染消息与建议按钮（`.suggestion-btn`），点击以同一 `session_id` 自动 `sendMessage(suggestion.query)`。
- **对比托盘**：选中 ≥2 款出现 `.compare-tray`（`position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); width: min(760px, calc(100vw - 24px))`），含已选 chips、清空、「开始对比」；无离屏入场动画；移动端 chips 区内滚、操作区整行可见；点击「开始对比」调用 `POST /api/compare` 并打开 `CompareView`。
- **CompareView**：`.modal-overlay` + `role="dialog" aria-modal="true"`，内含 summary、`CompareTable`（`.best` + `data-best="true"` 高亮每行最优）、关闭按钮（含文本「关闭」），支持遮罩与 Escape 关闭；聊天内 `compare` 事件用同一 `CompareTable` 内联展示。
- **无溢出策略**：`box-sizing: border-box` 全局；`html/body { max-width:100%; overflow-x:clip }`；grid 卡片 `auto-fill minmax(260px, 1fr)`、≤640px 单列；所有 flex 子项 `min-width: 0`；`overflow-wrap: anywhere`；表格只在 `.compare-table-wrap { overflow-x:auto; max-width:100% }` 内滚动；不使用 `width: 100vw` 元素（用 `100%` 或 `calc(100vw - 24px)`）。
- **图标与控制台**：`index.html` 内联 data-URI SVG `rel="icon"` + `public/favicon.svg`；零外链资源；`npm run build` 通过 `tsc --noEmit`（strict）。
- **测试**：`lib/sse.test.ts`（跨 chunk、多行 data、`\r\n`、中文、未知事件）、`useCompareSelection.test.ts`、`chat.test.tsx`（mock `fetch` 返回可读流，验证首屏/发送/流式渲染/卡片/建议按钮/compare 表格）、`compare.test.tsx`（选 2 款→托盘→开始对比→模态→高亮→关闭→清空）。`streamChat` 仅依赖 `res.ok/status`、`res.body.getReader()`、`TextDecoder`，便于 jsdom 下注入最小可读流对象。

## 9. 测试与验收矩阵

- 后端：`pytest -q`（`pytest.ini`: `pythonpath=.`、`testpaths=tests`）。
- 前端：`cd frontend && npm test`；`cd frontend && npm run build`。
- 全栈：任务 9 的 `tests/test_acceptance.py` + README 启动说明；人工/浏览器验收：1440×900 与 390×844 `scrollWidth <= innerWidth`、托盘按钮在视口内可点、控制台 0 Error、无 `/favicon.ico` 404。

## 10. 任务拆解（依赖顺序）

| # | 角色 | 内容 | 依赖 | 需求 |
|---|---|---|---|---|
| 1 | 后端工程师 | `docs/api-contract.md` 契约前置（无测试） | — | spec-2/3/4/5 |
| 2 | 后端工程师 | 后端骨架 + SQLite/种子 + schemas + `/api/health` | 1 | spec-1 |
| 3 | 后端工程师 | 意图解析 + 推荐引擎（纯逻辑 + 单测） | 2 | spec-2 |
| 4 | 后端工程师 | 对比引擎 + `/api/phones` + `/api/compare` | 3 | spec-4, spec-2 |
| 5 | 后端工程师 | LLM 可选增强 + SSE 聊天/会话 | 4 | spec-3 |
| 6 | 前端工程师 | Vite 骨架 + 类型/API/SSE 解析/选择 hook + favicon | 1 | spec-5, spec-6 |
| 7 | 前端工程师 | 聊天流式 UI + 卡片 + 建议 + 内联对比表 | 6 | spec-5 |
| 8 | 前端工程师 | 对比托盘 + CompareView + 响应式打磨 | 7 | spec-5, spec-6 |
| 9 | 测试工程师 | README + 全栈验收测试 + 全量命令复核 | 5, 8 | spec-6 |

后端链 2→3→4→5 与前端链 6→7→8 在契约任务 1 之后并行，目录/作用域互不重叠。

## 11. 风险与对策

- **无 LLM 环境**：规则引擎先行，`llm_enabled=false`，绝不阻塞/503。
- **SSE 被代理缓冲**：设置 `Cache-Control: no-cache`、`X-Accel-Buffering: no`；Vite `server.proxy`/`preview.proxy` 原样流式转发；分块间不 sleep 或仅极小 sleep，避免测试超时。
- **TestClient 生命周期**：路由依赖 `db.ensure_initialized()` 懒初始化 + lifespan 初始化双保险，测试用 `with TestClient(create_app())` 并指向 tmp DB。
- **移动端溢出/托盘离屏**：固定宽度全部用 `min()`/`calc()`，按钮区不被 chips 挤走；不使用会导致中途离屏的动画。
- **npm 锁文件**：安装使用 `npm install --no-package-lock`，`.gitignore` 忽略 `node_modules/`、`frontend/dist/`、`*.db`、`data/`；敏感配置文件全部显式列入 `declared_files`。
- **对比目标解析失败**：名称归一化 + 中英别名双通道；失败时给 `compare_ambiguous` 示例建议而非报错。

---

# 第二部分：可执行任务计划（plan.json）


---

**架构师交付摘要**
1. **完成内容**：需求对齐（spec-1~6 全覆盖）+ 架构设计说明 + 9 个可执行任务（后端 1-5、前端 6-8、QA 9；契约前置，前后端按目录并行，作用域无冲突，声明文件数均 ≤16，所有测试/构建验收命令可满足）。
2. **产出位置**：`architecture.md` 内容见上文；`plan.json` 见末尾 JSON 块（架构师只读，未写工作区文件；任务 1 由后端工程师落盘 `docs/api-contract.md`）。
3. **验证方式**：确认后按依赖执行；最终 `pytest -q`、`cd frontend && npm test`、`cd frontend && npm run build`，并按契约验证四类核心问句 SSE 与 1440×900 / 390×844 无溢出。
4. **遗留/待确认**：示例问句 4 固定使用种子基线中的「小米 14」「Redmi K70E」，需保证任务 2 种子数据包含这些名称；等待您确认计划后即可派发执行。
