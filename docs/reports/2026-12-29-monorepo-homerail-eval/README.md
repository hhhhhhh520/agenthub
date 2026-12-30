# 多包 TypeScript Monorepo 实战验收报告（HomeRail · Phase 2.11 + 编排协议现代化，2026-12-29）

> **一句话诚实总评：这是 AgentHub 首次针对真实多包 TypeScript Monorepo（HomeRail，6 子包 / 506 Git 追踪文件）开展的 Phase 2.11 #1/#2/#3 与编排协议现代化（`d6de952`）端到端真机实战验收。在 `master @ 661f82f` 基线、全 OpenCode Go 单模型阵容（`opencode-go/deepseek-v4.1-flash`）、0 人工代码修补条件下，全链路用时 15 分 39 秒（跳过 PM 复述直达架构拆解 178.9s + `explicit-intent-direct` 9ms 直通 + 执行 759.7s）直达 `phase=done`：6/6 任务全部 1 次启动通过 Proof 且 100% 走 MCP `submit_task_result`（含 `verify-*` 新字段 `verifyResult: "PASS"`），`git-shared` 快速模式 1.8s 初始化，外部 MCP 7/7 干净退出 0 孤儿进程，项目自带 `eslint`/`typecheck` 硬门禁自动生效，合入前独立只读 AI 审阅官（106s）真实捕获 1 个会导致 Manager 进程崩溃的未捕获异常漏洞（已活服务实测复现）。合入独立分支 `agenthub/homerail-run-compare`（13 文件，+2,528/-1，既有测试 0 改动）后，4 包独立构建/测试/ESLint 与真实 HTTP + `hr compare` CLI 端到端 8/8 断言全绿。更重要的是，本轮实战当场挖出 2 个合成单测未暴露的高危 P0 真 Bug（`git-shared` 在 Windows CRLF 仓库 Accept/Rollback 误报假冲突；U14 `copyTreeSafely` 跳过 Monorepo `file:../` 跨包 Junction）及 2 项 P2 体验缺口，并已于当日全量根治与补齐 Windows 真 Git / 真 Junction 回归单测。仍声明边界：本次为 500 文件级单模型 Monorepo 实测，不据此宣称可零介入改造超大型多团队单体库或三平台等价。**

- **评测代码基线**：`master @ 661f82f`（含 Phase 2.11 #1/#2/#3、运行统计重构、上半身交互瘦身与 `d6de952` 编排路由/协议现代化）
- **独立沙盘**：`D:\agenthub-eval-monorepo-homerail-20261229\`（独立 `eval.db`、`workspaces/`、`logs/`、本地探针外部 MCP `ext-mcp/monorepo-probe-mcp.mjs` 与独立 `project/` 克隆，已移除 `origin`；原仓库 `D:\my project\homerail` 零改动，主库 `dev.db` 零污染）
- **目标多包仓库**：HomeRail 6 包 TypeScript Monorepo（`homerail_protocol` / `homerail_manager` / `homerail_node` / `homerail_worker` / `homerail_cli` / `agent-ui`，`HEAD=6f8700b` 克隆后新增 `.agenthub/{workspace.json,mcp.json}` 与 `FEATURE_RFC.md` 为基线 commit `4cc4a32`，共 **506 个 Git 追踪文件**，工作区 100% 干净；安装依赖后既有基线测试：`homerail_protocol` 93/93、`homerail_cli` 173/173、`agent-ui` 52/52 + `vue-tsc` + `eslint` 全绿，`homerail_manager` 构建/类型检查全绿且纯逻辑测试绿）
- **需求规格**：[`FEATURE_RFC.md`](FEATURE_RFC.md)（跨 4 包 DAG 运行对比分析 `Run Compare` RFC，SHA-256 `D84AE69E5762E80E0E89BB354228B5E726CBC2EC9DC340303D117193A2123772`）
- **会话与阵容**：会话 `7b7c1553-7cbf-416e-95f0-127ee9245615`（`permissionMode=auto`，端口 `3115`）；核心 4 角色入群（架构师 / 前端工程师 / 后端工程师 / 测试工程师），全员统一 `platform=opencode`、`model=opencode-go/deepseek-v4.1-flash`
- **对照**：[B4-Go 全栈绿地终验](../2026-12-26-phase210-ab-eval-b4-go/README.md) · [面试助手存量老库硬改造压测](../2026-12-28-brownfield-interview-eval/README.md)

---

## 1. 核心指标总览

| 指标 | 实测结果 |
|---|---|
| 到达 `phase=done` | **是**（0 人工代码修补，0 次重试，0 次「继续执行」） |
| 总墙钟耗时 | **15 分 39 秒**（Turn 1 跳过 PM 直达架构拆解 178.9s + Turn 2 执行 759.7s） |
| 路由与直通实证（`decisionTrace`） | **3 条转移、0 纠正、0 升级**：① `idle → align_arch`（跳过无歧义 PM 复述）；② `align_arch → exec`（`explicit-intent-direct` **9ms** 直通）；③ `exec → done` |
| 大仓快速模式（Phase 2.11 #3） | 自动命中 `workspaceMode: "git-shared"`（`trackedFileCount: 506`），**1.8 秒**完成全仓隔离初始化 |
| 外部 MCP 透传（Phase 2.11 #1） | `.agenthub/mcp.json` 挂载本地探针 MCP，**7/7 进程成功启动并收到隔离 `${WORK_DIR}`，7/7 退出码 `0`，0 孤儿进程**；`copyFiles`（`.eval-local.json`）写入 4/4 任务工作树且 0 污染 diff |
| 项目自带 Lint/Typecheck 门禁（Phase 2.11 #2） | 自动追加 `npm run typecheck`（`homerail_protocol`、`homerail_cli`）与 `npx eslint --quiet <3 改动文件>`（`agent-ui`），全部 `exit=0` |
| 独立只读 AI 审阅官（Phase 2.11 #2） | 对 `homerail_manager`（+1,097/-1）发起 `POST .../review`（106s），跨文件追踪 `routes.ts → store.ts → http.ts` 捕获 **1 个真实进程崩溃级安全漏洞**（`?left=..` 未捕获 `_safeRunId` 异常）+ 1 个部分节点缺耗时聚合边界 |
| 任务一次通过率与 MCP 通道 | **6/6（100%）一次通过 Proof**，**6/6（100%）走 MCP `submit_task_result`**（`verify-47c57b5b` 输出 `verifyResult: "PASS"`） |
| Accept 前工作区污染 | **0 污染**（`HEAD=4cc4a32`，`dirtyCount=0`） |
| 独立分支交付 | `agenthub/homerail-run-compare`（`9d828b3`），13 文件（+2,528 / -1），`main` 原封不动停在 `4cc4a32`，**既有测试 0 字节改动** |
| 独立 4 包验证 + 真实 HTTP/CLI E2E | `homerail_protocol` **102/102**、`homerail_manager` **24/24**、`homerail_cli` **190/190**、`agent-ui` **64/64 + `vue-tsc` + `eslint`**；真启动 Manager HTTP + 编译后 `hr compare` CLI **8/8 断言全绿**（且活服务复现审阅官 DoS 发现） |
| ACP 运行账本用量（6 attempts） | 非缓存输入 **280,275** / 输出 **48,385** / 非缓存合计 **328,660** / 缓存读取 **4,166,656** / 总计 **4,521,918** tokens |

---

## 2. 执行明细（UTC，2026-12-30）

| 任务 / 阶段 | 负责角色 | 耗时 | 交付与验证结果 |
|---|---|---:|---|
| Turn 1（跳过 PM 直进架构拆解） | 架构师 | 178.9s | 一次编译 6 任务 DAG，架构方案 10,922 字落盘 `architecture.md` |
| Turn 2 批准按钮「批准并开始执行」 | `explicit-intent-direct` | 0.009s | 0 延迟直通执行，`git-shared` 1.8s 初始化 |
| Task 1 `1d6a55be`（`homerail_protocol`） | 后端工程师 | 82.5s | 1 次 Proof PASS（MCP），3 文件，`build` + `test` 102/102 + 自动 `typecheck` |
| Task 2 `c15ec5aa`（`homerail_manager`，并行） | 后端工程师 | 190.2s | 1 次 Proof PASS（MCP），3 文件（拆分独立 `run-compare.ts`，`routes.ts` 仅薄接线），`typecheck` + `build` + 24/24 |
| Task 3 `5892e66e`（`homerail_cli`，并行） | 后端工程师 | 83.1s | 1 次 Proof PASS（MCP），4 文件，`build` + `test` 190/190 + 自动 `typecheck` |
| Task 4 `19c66a19`（`agent-ui`，并行） | 前端工程师 | 118.7s | 1 次 Proof PASS（MCP），3 文件，`vue-tsc` + 64/64 + 自动 `eslint --quiet` |
| Task 5 `7e744807`（架构师手拆联合验收） | 测试工程师 | 139.9s | 1 次 Proof PASS（MCP，`verifyResult: "PASS"`） |
| Task 6 `verify-47c57b5b`（系统自动验证） | 测试工程师 | 138.5s | 1 次 Proof PASS（MCP，`verifyResult: "PASS"`）→ **`phase=done`** |

---

## 3. 实战暴露的 4 项真缺陷与当日根治追踪

| # | 级别 | 位置与根因 | 实证现象 | 根治与回归锁定 |
|---|---|---|---|---|
| **1** | **P0** | `src/lib/u14/actions.ts`（`acceptTask` / `rollbackTask` 冲突预检） | `git-shared` 模式直接共享源 `.git` LF 对象库（`index.ts` 为 514 字节），而 Windows `core.autocrlf=true` 检出的 `projectDir` 磁盘文件为 CRLF（532 字节，差 18 个 `\r`），导致 100% 干净工作区 Accept 必定误报 `ACCEPT_CONFLICT: file_modified` | 新增 `buffersEqualForConflictCheck()`：仅在 `workspaceMode === 'git-shared'` 且非二进制（无 `0x00`）时做无编码失真的字节级 CRLF→LF 归一化比对；真实内容变更与二进制差异仍 fail-closed；同步覆盖 Accept 与 Rollback，并补 Windows 真 Git `core.autocrlf=true` 回归测试（`tests/phase211-fast-git-worktree.test.ts`） |
| **2** | **P0** | `src/lib/u14/node-modules.ts`（`copyTreeSafely`） | Windows 上 `npm ci` 对 `"homerail-protocol": "file:../homerail_protocol"` 创建指向原 `projectDir\homerail_protocol` 的绝对 Junction，`isWithinRoot` 将其静默跳过，导致下游 3 个子包 worktree 全部丢失本地包链接（本轮靠 Agent 在 4 个工作树里各重跑 `npm install` 才救回） | 扩展 `copyTreeSafely` 识别指向 `node_modules` 外但严格落于 `srcWorkspaceRoot` 内的同仓 sibling 链接，将其按相对路径重映射到 `destWorkspaceRoot/<rel>` 创建新 Windows Junction / POSIX 相对 symlink；逃逸出仓库外部的链接继续严格阻断；同时覆盖项目复制与依赖复用，补齐真 Windows Junction 回归测试（`tests/phase211-external-mcp-and-monorepo.test.ts`） |
| **3** | **P2** | `src/lib/contracts/diff-review-audit.ts` | CLI 命令文件 `homerail_cli/src/commands/compare.ts` 正常用 `console.log` 输出结果，被误报 `warn: DEBUG_LEFTOVER` | 将 `SCRIPT_PATH_RE` 扩展为 `CLI_OR_SCRIPT_PATH_RE` 放宽 `scripts/`、`cli/`、`commands/`、`bin/` 及 `cli.{ts,js,mjs,cjs}` 的 `console.log`，同时继续严抓 `debugger`/`pdb.set_trace` 及非 CLI 源码 `console.log`（`tests/phase211-lint-gate-and-reviewer.test.ts`） |
| **4** | **P2** | `src/lib/contracts/spec-requirements.ts` & `src/lib/services/architect-plan-prompts.ts` | RFC 含 `### 5. 跨包联合验收（只读验证）` 时被派生为需求导致架构师手拆 `7e744807`（140s），随后系统又自动追加 `verify-47c57b5b`（139s），连跑两轮相同验证 | `META_SECTION_RE` 跳过纯只读验收/联合验收/验收标准小节（仍完整保留「测试」「单元测试」等功能测试小节），并在架构师提示中明确告知系统自动追加 `verify-*` 勿重复拆空验证任务（`tests/spec-requirements.test.ts`） |

---

## 4. 诚实边界声明

1. 本次为 506 文件、6 子包 TypeScript Monorepo + 单模型（`opencode-go/deepseek-v4.1-flash`）的跨 4 包实战验证，未涵盖三平台混编或超大型多团队单体库。
2. `homerail_manager` 原仓 8 个既有测试文件在 Windows 下因 `afterEach` 未先 `closeDb()` 删临时目录本就报 `EPERM`，本次按 RFC 边界零修改既有测试，独立验证覆盖全量 `typecheck`、`build`、`scorecard.test.ts`、新增 `run-compare.test.ts` 及活服务 HTTP + `hr compare` 联调。
3. 评测沙盘完整保留于 `D:\agenthub-eval-monorepo-homerail-20261229\`；原仓 `D:\my project\homerail` 零改动，本报告不含任何密钥或个人隐私。
