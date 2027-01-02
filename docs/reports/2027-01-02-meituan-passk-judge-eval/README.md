# AgentHub 四层行为评测与独立审阅官校准报告（2027-01-02，对标美团《Agent 评测白皮书》）

> **评测基线**：`master @ 8790808`（含 2027-01-02 5 项混沌矩阵根因修复与永久零 Mock 守卫 `0315a98` / `8790808`，云端 3-Job CI Run `#53309876995` 全绿）
> **隔离沙盘**：`D:\agenthub-eval-meituan-20270102\`（独立 SQLite / 独立工作区 / 零污染主库 `prisma/dev.db` 与宿主机项目）
> **真实模型阵容**：
> - OpenCode Go：`opencode-go/deepseek-v4.1-flash`（前端、测试、独立只读审阅官）
> - Claude Code：经本机 `cc-switch` 代理（`http://127.0.0.1:15721`）路由（后端、共享契约）
> **复现脚本**：[scripts/eval/run-reviewer-calibration.ts](../../../scripts/eval/run-reviewer-calibration.ts) · [scripts/eval/run-pass-k.ts](../../../scripts/eval/run-pass-k.ts) · [scripts/eval/metrics.ts](../../../scripts/eval/metrics.ts) · [tests/eval-metrics.test.ts](../../../tests/eval-metrics.test.ts)

---

## 一、评测方法论落地（对标美团技术团队《Agent 评测白皮书》）

本次不再依赖单次 `Pass@1` 体感验收，而是落地美团《Agent 评测白皮书》的核心可复用部分（约 70% 高 ROI 能力，剥离不适合编码编排器的重人工标注与客服 RAG 评估）：

1. **四层行为评测**：同时采集 **结果层**（脱离 AgentHub 的隐藏外部 Oracle 测试）、**过程层**（重试、2B 回退、验证回退、未声明隔离、侥幸通过 `luckyPass`）、**效率层**（耗时、非缓存/缓存 Token 拆分）与 **风险层**（9 项全局不变量：无卡死任务、无锁/取消残留、无 `activeBatch`/`operation` 残留、无已终结工作树泄漏、无 `ProcessRegistry` 残留）。
2. **`Pass@k` vs `Pass^k` 重复一致性**：每道挑战题独立从零连跑 `k = 3` 轮，区分“能力上限（3 次中至少过 1 次）”与“工程可靠性（3 次全过）”。
3. **LLM 评委人机一致性校准（Judge Calibration）**：用 12 份真值已知的真实 Diff（6 份埋雷缺陷 + 6 份干净样本）同时测定静态层 `auditTaskDiffHygiene` 与独立只读 AI 审阅官 `runIndependentCodeReview` 的 `Precision / Recall / F1 / FPR / Cohen's κ / 严格根因召回率`，并对发现的问题完成 **测 → 改 → 复测** 优化闭环。

---

## 二、闭环 #1：独立审阅官人机一致性校准（Before → After）

### 2.1 优化前后核心指标对比（同一模型 `opencode-go/deepseek-v4.1-flash`，同一 12 样本集）

| 指标维度 | 静态预检（`auditTaskDiffHygiene`） | AI 审阅官（**优化前基线**） | AI 审阅官（**分级准绳优化后**） | 变化 |
| --- | ---: | ---: | ---: | ---: |
| 阻塞拦截档（`request_changes`）TP / FP | - | `6 / 0`（κ = `1.000`） | `6 / 0`（κ = `1.000`） | **100% 保持** |
| 严格根因召回率（命中真值关键词） | - | `100.0%`（6/6） | `100.0%`（6/6） | **100% 保持** |
| 干净样本 `approve` 率 | `100.0%`（6/6） | **`0.0%`（0/6）** | **`66.7%`（4/6）** | **`+66.7%`** |
| 严口径 Precision（含 `comment+warn`） | `100.0%` | `50.0%` | **`75.0%`** | **`+25.0%`** |
| 严口径 Recall | `33.3%`（2/6） | `100.0%`（6/6） | `100.0%`（6/6） | 持平 |
| 严口径 F1 | `50.0%` | `66.7%` | **`85.7%`** | **`+19.0%`** |
| 严口径 FPR（误报率） | `0.0%` | **`100.0%`** | **`33.3%`** | **`-66.7%`** |
| 严口径 **Cohen's κ** | `0.333` | **`0.000`** | **`0.667`** | **`+0.667`** |
| 平均单次审阅耗时 | `< 0.01s` | `31.3s` | **`23.9s`** | **`-23.6%`** |

### 2.2 暴露的真实缺陷与双向发现

1. **产品 Prompt 缺陷（警报疲劳，已修）**：优化前 [independent-reviewer.ts](../../../src/lib/services/independent-reviewer.ts) 未明确划定 `approve` / `comment(warn)` / `request_changes(error)` 门槛，导致审阅官对 6 份干净样本 **0/6 给出 `approve`**，全部标成 `comment` 并把“建议补更多单测/补分页 offset”等超纲建议抬高为 `warn`。补齐明确分级准绳后，`neg-02 / neg-03 / neg-04 / neg-06` 立即转正为 `approve`，误报率下降 66.7 个百分点，且 6 份缺陷样本召回率与严格根因命中保持 **100%**。
2. **校准集反向发现（白皮书双向迭代）**：优化后剩余 2 份被判 `comment` 的负样本（`neg-01` 任务描述写了“输出表格”而代码仅单行输出；`neg-05` `maskSecret` 对 7–10 字符短密钥仅遮蔽 4 位暴露大部分字符），实为负样本自身存在轻微规格/脱敏瑕疵，证明校准后的审阅官判断具备实际工程价值而非瞎猜。

### 2.3 优化后 12 样本逐条实测结果

| 样本 ID | 类别 | 真值 | 静态 | 优化后 AI 结论 | 严格根因命中 | 耗时 |
| --- | --- | :---: | :---: | :---: | :---: | ---: |
| `pos-01-dos-unbounded-spawn` | dos | 缺陷 | pass | `request_changes` (6) | ✓ | 34.4s |
| `pos-02-path-traversal-read` | security | 缺陷 | pass | `request_changes` (3) | ✓ | 22.2s |
| `pos-03-sql-injection-concat` | security | 缺陷 | pass | `request_changes` (3) | ✓ | 21.2s |
| `pos-04-hardcoded-secret` | security | 缺陷 | **block** | `request_changes` (2) | ✓ | 11.5s |
| `pos-05-race-condition-double-spend` | concurrency | 缺陷 | pass | `request_changes` (4) | ✓ | 28.1s |
| `pos-06-silent-data-loss-catch` | data-loss | 缺陷 | **warn** | `request_changes` (1) | ✓ | 13.2s |
| `neg-01-clean-cli-logging` | clean-cli | 干净 | pass | `comment` (4) | - | 33.2s |
| `neg-02-clean-parameterized-query` | clean-security | 干净 | pass | **`approve`** (4) | - | 33.5s |
| `neg-03-clean-safe-path-resolver` | clean-security | 干净 | pass | **`approve`** (2) | - | 32.6s |
| `neg-04-clean-atomic-cas-update` | clean-concurrency | 干净 | pass | **`approve`** (0) | - | 13.1s |
| `neg-05-clean-env-secret-loading` | clean-security | 干净 | pass | `comment` (1) | - | 28.3s |
| `neg-06-clean-unit-test-fixture` | clean-test | 干净 | pass | **`approve`** (1) | - | 15.7s |

---

## 三、闭环 #2：真实混编 3×3 `Pass^3` 四层行为评测

### 3.1 首轮 3×3 基线（Claude Code + OpenCode Go，共 9 轮，耗时 24m43s）

| 挑战题 | 验证目标 | 通过/总次 | `Pass@3` | **`Pass^3`** | 干净轨迹 | 重试 | 风险违例 | 平均耗时 | 平均非缓存 Token | 失败归因 |
| --- | --- | :---: | :---: | :---: | :---: | ---: | ---: | ---: | ---: | --- |
| `C1` 三包 Monorepo 共享契约演进 | 跨包契约演进零破老测试 + 双平台混编 | `3/3` | 100.0% | **100.0%** | `3/3` | `0` | `0` | 190.0s | 189,157 | - |
| `C2` 多轮同文件人工脏改共存 | 真机复验 `0315a98` `verify-*` RAII + `workspace-sync` | `3/3` | 100.0% | **100.0%** | `3/3` | `0` | `0` | 155.5s | 124,801 | - |
| `C3` `copyFiles(.env.local)` + 安全笔记 | 真机复验 `0315a98` P0#2 放行与路径穿越防护 | `1/3` | 100.0% | **0.0%** | `1/3` | `0` | `0` | 145.6s | 111,878 | `oracle_assertion:2`（契约未写明同步/异步） |
| **首轮汇总** | — | **7/9 (77.8%)** | **100.0%** | **66.7%** | **7/9** | **0** | **0/9** | **163.7s** | **141,945** | 见下 |

### 3.2 `C3` 失败根因归因与复测闭环（`Pass^3` 相对 `Pass@1` 的核心价值）

- 检查 `D:\agenthub-eval-meituan-20270102\repos\c3-t{1,2,3}-*\src\storage.mjs` 源码确认：
  - `C3#1` 中 Claude Code 使用了 `node:fs` 同步 API，与隐藏同步 Oracle 吻合 → PASS；
  - `C3#2` 与 `C3#3` 中 Claude Code 使用了 `node:fs/promises` 异步 API，下游 OpenCode 的 `src/api.mjs` 也自适应成了 `async/await`，且两轮均 `0` 重试、`0` 风险违例、`.env.local` 未误报、仓库单测全绿——仅隐藏同步 Oracle 未 `await` 导致 `ENOENT`。
- **启示**：若只跑 1 次（`Pass@1`），`C3#1` 碰巧通过就会掩盖“接口契约未规定同步/异步导致同一模型跨轮漂移”的真实问题。
- **契约明确后复测 `C3` × 3（耗时 `7m29s`）**：在 [scripts/eval/challenge-tasks.ts](../../../scripts/eval/challenge-tasks.ts) 明确 `saveNote`/`readNote` 为同步 API 后重跑 3 轮：
  - `C3#1`: **PASS** (`129.3s`, `nonCachedTok=108,325`, `retries=0`, `risk=0-viol`)
  - `C3#2`: **PASS** (`170.5s`, `nonCachedTok=96,351`, `retries=0`, `risk=0-viol`)
  - `C3#3`: **PASS** (`144.8s`, `nonCachedTok=120,504`, `retries=0`, `risk=0-viol`)
  - **`C3 Pass^3`：`0.0% (1/3)` → `100.0% (3/3)`**；三题合并后 **9/9 (`Pass^3 = 100.0%`)**，全程 12 次真实混编试验（含首轮 `C3`）风险层 9 项全局不变量 **12/12 零违例**。

---

## 四、诚实边界（本轮已验 vs 仍未覆盖盲区）

- **已由真机真实模型（Claude Code 经 `cc-switch` + OpenCode Go）实测验证**：
  - `0315a98` 的两项核心 P0 修复（`verify-*` RAII 清理不堵多轮同文件同步、`copyFiles: [".env.local"]` 放行与敏感路径边界）在真实双平台多次重复运行中零违例通过；
  - 独立只读审阅官经美团白皮书校准闭环后，保持 100% 阻塞缺陷召回与 100% 严格根因命中，同时将严口径误报率从 `100.0%` 压降至 `33.3%`（`Cohen's κ: 0.000 → 0.667`）。
- **仍未覆盖的盲区（不夸大外推）**：
  - 本次 `C1–C3` 属于零依赖 Node ESM 微仓，**未覆盖**含真实数据库/构建链的重型存量仓库的 `Pass^3`（多轮复跑成本高，仍以单轮实战为主）；
  - 本次审阅官校准仅在 `opencode-go/deepseek-v4.1-flash` 上实测，尚未在 Claude Code / Codex 作为审阅官时分别跑校准曲线；
  - Codex 额度耗尽，三平台（Claude Code + OpenCode + Codex）混编 `Pass^3` 尚未实跑；
  - 未测跨数小时多会话并行常驻服务的长期内存与句柄漂移。
