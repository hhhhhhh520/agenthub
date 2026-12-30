# HomeRail Feature RFC: 跨包 DAG 运行对比分析（Run Compare）

## 目标

为 HomeRail 多包 TypeScript Monorepo 新增「两次 DAG 运行对比（Run Compare）」能力：从协议契约、Manager API、CLI 命令到 Agent UI 证据层打通全链路，方便开发者对比任意两次历史运行（`left` 基线 vs `right` 候选）的评分变化、检查项回归/修复、节点状态迁移与 Token 消耗变化。

> 工程约束：
> - 严禁删改任何既有测试文件；新增单测独立建文件；
> - 避免往已超 600 行的服务端文件（如 `homerail_manager/src/server/routes.ts`、`scorecard.ts`）塞入大量业务逻辑，核心对比算法必须独立成模块，仅在路由文件做最小接线；
> - 本仓库在 Windows 环境运行：`homerail_manager` 的新增测试清理临时 SQLite 目录前须先调用 `closeDb()` 释放文件句柄；各子包验收命令请分别在对应子目录执行：
>   - `homerail_protocol`: `npm run build`、`npm test`
>   - `homerail_manager`: `npm run typecheck`、`npm run build`、`npx vitest run tests/scorecard.test.ts tests/run-compare.test.ts`（可扩展跑新增测试文件）
>   - `homerail_cli`: `npm run build`、`npm test`
>   - `agent-ui`: `npm run typecheck`、`npm test`

---

### 1. 共享协议契约（`homerail_protocol`）

在 `homerail_protocol` 新增独立的运行对比契约模块（如 `src/run-compare.ts`）并从 `src/index.ts` 重新导出：

- 定义严格的 TypeScript 类型与 Zod 校验 schema（`RunCompareReportSchema`）及校验助手 `parseRunCompareReport` / `validateRunCompareReport`：
  - `left_run_id`: `string`、`right_run_id`: `string`
  - `verdict`: `'improved' | 'regressed' | 'unchanged'`
  - `score`: `{ left: number; right: number; delta: number; left_total: number; right_total: number; left_passed: boolean; right_passed: boolean }`
  - `checks`:
    - `newly_failed`: `Array<{ name: string; severity: string; detail: string }>`（在 left 通过或不存在，在 right 失败的检查项）
    - `resolved`: `Array<{ name: string; severity: string; detail: string }>`（在 left 失败，在 right 通过的检查项）
    - `persistent_failed`: `Array<{ name: string; severity: string; detail: string }>`（两侧均失败的检查项）
  - `nodes`: `Array<{ node_id: string; left_status: string | null; right_status: string | null; changed: boolean; left_duration_ms: number | null; right_duration_ms: number | null; duration_delta_ms: number | null }>`（按 `node_id` 字典序稳定排序，覆盖两侧节点并集）
  - `usage`:
    - `available`: `boolean`（仅当两侧均存在有效 usage 记录时为 `true`，缺失时不得伪造为 `0` 差值）
    - `left_uncached_tokens`: `number | null`、`right_uncached_tokens`: `number | null`、`uncached_delta`: `number | null`
    - `left_cached_read_tokens`: `number | null`、`right_cached_read_tokens`: `number | null`、`cached_read_delta`: `number | null`
    - `left_duration_ms`: `number | null`、`right_duration_ms`: `number | null`、`duration_delta_ms`: `number | null`
- 为 `homerail_protocol` 补全独立 Vitest 单元测试，覆盖合法报告校验、非法 verdict/缺字段拒绝、usage 不可用 `null` 语义，确保 `npm run build` 和 `npm test` 全部通过。

---

### 2. Manager 服务端对比计算与 HTTP 路由（`homerail_manager`）

- 在 `homerail_manager` 新建独立模块（如 `src/server/run-compare.ts`），复用 `homerail-protocol` 类型与既有 `computeScorecard(snapshot)`：
  - 实现纯函数 `buildRunCompareReport(leftSnapshot, rightSnapshot): RunCompareReport`：
    - 准确计算 `score` 差值与 `checks` 的 `newly_failed` / `resolved` / `persistent_failed`；
    - 对比两侧 `nodeStates` 与各节点 `usages`（按同节点最后一条记录生效）汇总耗时与非缓存 Token（`input_tokens + output_tokens + cache_creation_input_tokens`）及缓存读 Token（`cache_read_input_tokens`）；任一侧无 `usages` 时置 `usage.available = false` 且相关差值为 `null`；
    - `verdict` 判定规则（确定性）：
      1. 若 `newly_failed.length > 0` 或 `score.right < score.left` 或（`left_passed === true && right_passed === false`），判为 `'regressed'`；
      2. 否则若 `resolved.length > 0` 或 `score.right > score.left` 或（`left_passed === false && right_passed === true`），判为 `'improved'`；
      3. 否则判为 `'unchanged'`。
- 在 `homerail_manager/src/server/routes.ts` 新增只读接口 `GET /api/runs/compare?left=<leftRunId>&right=<rightRunId>`（必须注册在 `/api/runs/:run_id` 通配路由之前，且排除 `/compare` 被误识别为 `runId`）：
  - 缺少 `left`/`right` 或两者相同时返回 HTTP `400`；
  - 任一 `runId` 在持久化库中不存在时返回 HTTP `404` 并指明缺失的 `runId`；
  - 存在时返回 `200` 及符合 `BaseResponse` 包装的 `RunCompareReport`。
- 编写独立测试 `homerail_manager/tests/run-compare.test.ts`，覆盖纯函数 3 种 verdict、缺失 usage 不造假 `0`、以及真实路由层的 `400`/`404`/`200`（`afterEach` 先 `closeDb()` 再清理临时目录），确保 `npm run typecheck`、`npm run build`、`npx vitest run tests/scorecard.test.ts tests/run-compare.test.ts` 全通过。

---

### 3. CLI 对比子命令（`homerail_cli`）

- 在 `homerail_cli` 新增 `src/commands/compare.ts`，并在 `src/commands/evidence.ts` 注册 `hr compare <leftRunId> <rightRunId>` 子命令：
  - 请求 `GET /api/runs/compare?left=...&right=...`；
  - 复用 `homerail-protocol` 的类型/校验；
  - 支持全局 `--json` 输出原始 JSON 报告；默认人类可读模式清晰展示 `Verdict`、`Score` 变化、`Newly Failed` / `Resolved` 检查项、发生变化的节点列表及 Token 差值（`usage.available === false` 时明确打印 `unavailable` 而非 `0`）；
  - 当服务端返回错误或网络异常时打印可读错误信息并返回非零退出码 `1`。
- 补写独立 Vitest 测试 `homerail_cli/tests/compare-command.test.ts`，覆盖文本渲染、回归/改进/无变化展示、`usage.available=false`、`--json` 模式与错误退出码，确保 `homerail_cli` 全量 `npm run build` 与 `npm test` 全部通过。

---

### 4. Agent UI 证据层 API 与展示辅助模块（`agent-ui`）

- 在 `agent-ui/src/api/agent/agent-evidence-api.ts` 新增 `compareRuns(leftRunId: string, rightRunId: string)` 方法（调用 `GET /api/runs/compare?left=...&right=...` 并使用规范化解析，复用 `homerail-protocol` 校验或等价严格归一化）；
- 新建纯展示辅助模块 `agent-ui/src/utils/run-compare-presenter.ts`：
  - 将 `RunCompareReport` 映射为前端可直接渲染的视图模型：`verdictBadge`（含语义 tone `'positive' | 'negative' | 'neutral'` 与中文标签）、`scoreDeltaText`（如 `+2` / `-1` / `0`）、`tokenDeltaSummary`（`available=false` 时返回「无用量数据」）、`changedNodes`（仅筛出状态或耗时有变化的节点）与 `regressionAlerts`（`newly_failed` 清单）；
- 补写独立 Vitest 单元测试 `agent-ui/src/utils/run-compare-presenter.test.ts`（同时覆盖 `agentEvidenceApi.compareRuns` 调用参数编码与返回规范化），确保 `agent-ui` 的 `npm run typecheck`、`npm test` 及新增/修改文件的 `eslint --quiet` 全部零错误通过。

---

### 5. 跨包联合验收（只读验证）

- 依次在 4 个子包内验证依赖构建、类型检查、单测与 ESLint：
  1. `homerail_protocol`: `npm run build` + `npm test`
  2. `homerail_manager`: `npm run typecheck` + `npm run build` + `npx vitest run tests/scorecard.test.ts tests/run-compare.test.ts`
  3. `homerail_cli`: `npm run build` + `npm test`
  4. `agent-ui`: `npm run typecheck` + `npm test` + `npx eslint --quiet`（覆盖本轮改动的 `.ts` 文件）
- 核对 `homerail_protocol`、`homerail_manager`、`homerail_cli`、`agent-ui` 四端字段名（`left_run_id` / `right_run_id` / `verdict` / `checks` / `nodes` / `usage`）完全一致、既有测试零修改、且无任何硬编码密钥或调试残留；验证通过后通过 MCP `submit_task_result` 提交结构化结果（包含 `verify_result: "PASS"` 或 `"FAIL"`）。
