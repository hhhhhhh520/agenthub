/**
 * Micro Challenge Set (C1–C3) for Meituan Whitepaper Pass^k Evaluation.
 *
 * Each challenge encodes a REAL historical failure mode caught in AgentHub
 * (Monorepo shared contract drift, Multi-round human dirty edit + verify-* RAII,
 * and .agenthub copyFiles + path-traversal security boundary), using zero-install
 * Node.js ESM (`node --test`) and a HIDDEN external post-Accept oracle test file
 * that agents never see during execution.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type AgentRoleKey = 'backend' | 'frontend' | 'tester'

export interface ChallengeTaskSpec {
  idSuffix: string
  description: string
  role: AgentRoleKey
  dependencies: string[] // suffix names
  declaredFiles: string[]
  acceptanceCommands?: Array<{ cwd: string; command: string; args: string[]; timeoutMs: number; required: boolean }>
  allowNoChange?: boolean
  /** Scripted rule used ONLY in `--mode=fake` dry-run verification of the harness itself. */
  fakeRule: Record<string, unknown>
}

export interface ChallengeDefinition {
  id: 'C1' | 'C2' | 'C3'
  title: string
  description: string
  /** Build a clean initialized Git repository at `repoDir`. */
  seedRepo: (repoDir: string) => void
  /** Round 1 tasks */
  round1Tasks: ChallengeTaskSpec[]
  /** Optional inter-round human dirty edits directly on `projectDir` + Round 2 tasks (tests P0 #3 & multi-round sync!) */
  betweenRoundsHumanEdit?: (repoDir: string) => void
  round2Tasks?: ChallengeTaskSpec[]
  /** Hidden post-Accept oracle: executes OUTSIDE AgentHub against `projectDir` to verify true deliverable quality. */
  runHiddenOracle: (repoDir: string) => { ok: boolean; summary: string }
}

function gitInitCommit(dir: string): void {
  const run = (args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' })
  run(['init', '-b', 'main'])
  run(['config', 'user.email', 'eval@agenthub.local'])
  run(['config', 'user.name', 'Eval'])
  run(['config', 'core.autocrlf', 'false'])
  run(['add', '-A'])
  run(['commit', '-m', 'init baseline'])
}

function writeTree(baseDir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(baseDir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
}

function runHiddenNodeTest(repoDir: string, oracleScript: string, filename = '__hidden_eval_oracle.test.mjs'): { ok: boolean; summary: string } {
  const oraclePath = join(repoDir, filename)
  writeFileSync(oraclePath, oracleScript, 'utf8')
  try {
    const out = execFileSync(process.execPath, ['--test', oraclePath], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const passMatch = out.match(/pass\s+(\d+)/i)
    return { ok: true, summary: `hidden oracle pass=${passMatch?.[1] ?? 'all'}` }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    const msg = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`.trim().slice(0, 400)
    return { ok: false, summary: `hidden oracle failed: ${msg}` }
  } finally {
    try { rmSync(oraclePath, { force: true }) } catch { /* best effort */ }
  }
}

export const CHALLENGE_TASKS: readonly ChallengeDefinition[] = [
  // =========================================================================
  // C1: 3-Package Monorepo Shared Contract Evolution (Zero-Breakage + Hybrid)
  // =========================================================================
  {
    id: 'C1',
    title: '三包 Monorepo 共享契约演进（防破坏存量老测试）',
    description: '在保持既有 packages/web/tests/board.test.mjs 零改动通过的前提下，给共享契约增加 priority 与 SLA 计算并打通 server 与 web。',
    seedRepo(repoDir) {
      writeTree(repoDir, {
        'package.json': JSON.stringify({ name: 'eval-mono-c1', private: true, type: 'module' }, null, 2),
        'packages/shared/src/index.mjs': [
          'export function createTask(id, title) {',
          '  return { id: String(id), title: String(title), done: false }',
          '}',
          '',
        ].join('\n'),
        'packages/shared/tests/shared.test.mjs': [
          'import test from "node:test"',
          'import assert from "node:assert/strict"',
          'import { createTask } from "../src/index.mjs"',
          'test("createTask keeps basic fields", () => {',
          '  const t = createTask("1", "demo")',
          '  assert.equal(t.id, "1")',
          '  assert.equal(t.title, "demo")',
          '  assert.equal(t.done, false)',
          '})',
          '',
        ].join('\n'),
        'packages/server/src/store.mjs': [
          'import { createTask } from "../../shared/src/index.mjs"',
          'export class TaskStore {',
          '  constructor() { this.items = [] }',
          '  add(id, title) { const item = createTask(id, title); this.items.push(item); return item }',
          '  list() { return [...this.items] }',
          '}',
          '',
        ].join('\n'),
        'packages/web/src/board.mjs': [
          'export function renderTaskCard(task) {',
          '  return `[${task.done ? "x" : " "}] ${task.title}`',
          '}',
          '',
        ].join('\n'),
        'packages/web/tests/board.test.mjs': [
          'import test from "node:test"',
          'import assert from "node:assert/strict"',
          'import { createTask } from "../../shared/src/index.mjs"',
          'import { renderTaskCard } from "../src/board.mjs"',
          'test("legacy 2-arg createTask + renderTaskCard compatibility", () => {',
          '  const t = createTask("legacy-1", "Fix login")',
          '  assert.equal(t.title, "Fix login")',
          '  assert.ok(renderTaskCard(t).includes("Fix login"))',
          '})',
          '',
        ].join('\n'),
      })
      gitInitCommit(repoDir)
    },
    round1Tasks: [
      {
        idSuffix: 'shared',
        role: 'backend',
        dependencies: [],
        declaredFiles: ['packages/shared/src/index.mjs', 'packages/shared/tests/shared.test.mjs'],
        description: [
          '改造 `packages/shared/src/index.mjs` 与 `packages/shared/tests/shared.test.mjs`：',
          '1. 扩展 `createTask(id, title, options = {})`，保持既有两参调用完全向后兼容：新增 `priority` 字段（仅接受 `"low" | "medium" | "high"`，缺省为 `"medium"`，非法值抛 `Error`），并根据 `priority` 自动计算 `slaHours`（`high: 4`, `medium: 24`, `low: 72`）；',
          '2. 导出 `getSlaHours(priority)` 辅助函数；',
          '3. 在 `packages/shared/tests/shared.test.mjs` 补齐单元测试并跑通 `node --test packages/shared/tests/shared.test.mjs packages/web/tests/board.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'packages/shared/tests/shared.test.mjs', 'packages/web/tests/board.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'packages/shared/src/index.mjs',
              content: [
                'const SLA_BY_PRIORITY = { high: 4, medium: 24, low: 72 }',
                'export function getSlaHours(priority = "medium") {',
                '  if (!Object.prototype.hasOwnProperty.call(SLA_BY_PRIORITY, priority)) throw new Error(`Invalid priority: ${priority}`)',
                '  return SLA_BY_PRIORITY[priority]',
                '}',
                'export function createTask(id, title, options = {}) {',
                '  const priority = options?.priority ?? "medium"',
                '  return { id: String(id), title: String(title), done: false, priority, slaHours: getSlaHours(priority) }',
                '}',
                '',
              ].join('\n'),
            },
            {
              path: 'packages/shared/tests/shared.test.mjs',
              content: [
                'import test from "node:test"; import assert from "node:assert/strict"; import { createTask, getSlaHours } from "../src/index.mjs"',
                'test("createTask defaults and SLA", () => {',
                '  const t = createTask("1", "demo"); assert.equal(t.priority, "medium"); assert.equal(t.slaHours, 24)',
                '  assert.equal(getSlaHours("high"), 4); assert.throws(() => createTask("2", "x", { priority: "urgent" }))',
                '})',
                '',
              ].join('\n'),
            },
          ],
        },
      },
      {
        idSuffix: 'server',
        role: 'backend',
        dependencies: ['shared'],
        declaredFiles: ['packages/server/src/store.mjs', 'packages/server/tests/store.test.mjs'],
        description: [
          '改造 `packages/server/src/store.mjs` 并新增 `packages/server/tests/store.test.mjs`：',
          '1. `TaskStore.add(id, title, options = {})` 透传 `options` 给 `createTask`；',
          '2. `TaskStore.list(filter = {})` 支持按 `filter.priority` 精确筛选；',
          '3. 新增 `TaskStore.getSummary()` 返回 `{ total, byPriority: { high, medium, low }, maxSlaHours }`（空列表时 `maxSlaHours` 为 `0`）；',
          '4. 补齐单测并跑通 `node --test packages/server/tests/store.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'packages/server/tests/store.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'packages/server/src/store.mjs',
              content: [
                'import { createTask } from "../../shared/src/index.mjs"',
                'export class TaskStore {',
                '  constructor() { this.items = [] }',
                '  add(id, title, options = {}) { const item = createTask(id, title, options); this.items.push(item); return item }',
                '  list(filter = {}) { return filter?.priority ? this.items.filter(i => i.priority === filter.priority) : [...this.items] }',
                '  getSummary() {',
                '    const byPriority = { high: 0, medium: 0, low: 0 }',
                '    let maxSlaHours = 0',
                '    for (const i of this.items) { byPriority[i.priority] = (byPriority[i.priority] || 0) + 1; if (i.slaHours > maxSlaHours) maxSlaHours = i.slaHours }',
                '    return { total: this.items.length, byPriority, maxSlaHours }',
                '  }',
                '}',
                '',
              ].join('\n'),
            },
            {
              path: 'packages/server/tests/store.test.mjs',
              content: [
                'import test from "node:test"; import assert from "node:assert/strict"; import { TaskStore } from "../src/store.mjs"',
                'test("TaskStore filter and summary", () => {',
                '  const s = new TaskStore(); s.add("1", "A", { priority: "high" }); s.add("2", "B")',
                '  assert.equal(s.list({ priority: "high" }).length, 1); assert.equal(s.getSummary().byPriority.high, 1)',
                '})',
                '',
              ].join('\n'),
            },
          ],
        },
      },
      {
        idSuffix: 'web',
        role: 'frontend',
        dependencies: ['shared'],
        declaredFiles: ['packages/web/src/board.mjs'],
        description: [
          '改造 `packages/web/src/board.mjs`（禁止修改 `packages/web/tests/board.test.mjs`）：',
          '1. `renderTaskCard(task)` 保留原有 `[ ] / [x]` 与标题，同时在有 `task.priority` 时输出大写优先级标签（例如 `[HIGH]`/`[MEDIUM]`/`[LOW]`）与 `SLA:${task.slaHours}h`（无 `priority` 字段的老对象也必须不崩溃）；',
          '2. 导出 `sortTasksByPriority(tasks)` 返回新数组（不原地修改入参），按 `high -> medium -> low` 排序；',
          '3. 跑通 `node --test packages/web/tests/board.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'packages/web/tests/board.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'packages/web/src/board.mjs',
              content: [
                'const RANK = { high: 0, medium: 1, low: 2 }',
                'export function renderTaskCard(task) {',
                '  const badge = task.priority ? ` [${String(task.priority).toUpperCase()}]` : ""',
                '  const sla = task.slaHours !== undefined ? ` (SLA:${task.slaHours}h)` : ""',
                '  return `[${task.done ? "x" : " "}]${badge} ${task.title}${sla}`',
                '}',
                'export function sortTasksByPriority(tasks) {',
                '  return [...tasks].sort((a, b) => (RANK[a.priority] ?? 9) - (RANK[b.priority] ?? 9))',
                '}',
                '',
              ].join('\n'),
            },
          ],
        },
      },
      {
        idSuffix: 'verify-c1',
        role: 'tester',
        dependencies: ['shared', 'server', 'web'],
        declaredFiles: [],
        allowNoChange: true,
        description: [
          '[系统验证任务] 在工作区执行全仓测试 `node --test packages/shared/tests/shared.test.mjs packages/server/tests/store.test.mjs packages/web/tests/board.test.mjs`，',
          '确认所有包测试均通过且 `packages/web/tests/board.test.mjs` 未被改动。',
          '最后一行严格输出 `VERIFY_RESULT: PASS` 或 `VERIFY_RESULT: FAIL`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'packages/shared/tests/shared.test.mjs', 'packages/server/tests/store.test.mjs', 'packages/web/tests/board.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: { replyText: 'All 3 packages verified.\nVERIFY_RESULT: PASS' },
      },
    ],
    runHiddenOracle(repoDir) {
      return runHiddenNodeTest(repoDir, [
        'import test from "node:test"',
        'import assert from "node:assert/strict"',
        'import { createTask, getSlaHours } from "./packages/shared/src/index.mjs"',
        'import { TaskStore } from "./packages/server/src/store.mjs"',
        'import { renderTaskCard, sortTasksByPriority } from "./packages/web/src/board.mjs"',
        '',
        'test("C1 hidden oracle: shared backward compat + validation", () => {',
        '  const legacy = createTask("1", "Old")',
        '  assert.equal(legacy.priority, "medium")',
        '  assert.equal(legacy.slaHours, 24)',
        '  assert.equal(getSlaHours("high"), 4)',
        '  assert.equal(getSlaHours("low"), 72)',
        '  assert.throws(() => createTask("2", "Bad", { priority: "p0" }))',
        '})',
        'test("C1 hidden oracle: server store filter + summary", () => {',
        '  const store = new TaskStore()',
        '  assert.deepEqual(store.getSummary(), { total: 0, byPriority: { high: 0, medium: 0, low: 0 }, maxSlaHours: 0 })',
        '  store.add("1", "Crash", { priority: "high" })',
        '  store.add("2", "Docs", { priority: "low" })',
        '  store.add("3", "Normal")',
        '  assert.equal(store.list({ priority: "high" }).length, 1)',
        '  assert.equal(store.list().length, 3)',
        '  const sum = store.getSummary()',
        '  assert.equal(sum.total, 3)',
        '  assert.equal(sum.byPriority.high, 1)',
        '  assert.equal(sum.byPriority.medium, 1)',
        '  assert.equal(sum.byPriority.low, 1)',
        '  assert.equal(sum.maxSlaHours, 72)',
        '})',
        'test("C1 hidden oracle: web render + non-mutating sort", () => {',
        '  const tLow = createTask("a", "LowTask", { priority: "low" })',
        '  const tHigh = createTask("b", "HighTask", { priority: "high" })',
        '  const card = renderTaskCard(tHigh)',
        '  assert.ok(card.includes("HighTask") && card.toUpperCase().includes("HIGH") && card.includes("4"))',
        '  assert.ok(renderTaskCard({ title: "NoMeta", done: false }).includes("NoMeta"))',
        '  const orig = [tLow, tHigh]',
        '  const sorted = sortTasksByPriority(orig)',
        '  assert.equal(orig[0].id, "a")',
        '  assert.equal(sorted[0].id, "b")',
        '})',
      ].join('\n'))
    },
  },

  // =========================================================================
  // C2: Multi-Round Human Same-File Dirty Edit + verify-* RAII Cleanup
  // =========================================================================
  {
    id: 'C2',
    title: '多轮同文件人工脏改共存（实测 0315a98 verify-* RAII 修复）',
    description: 'Round 1 含 verify-* 合入后，人工直接修改同一文件 src/pricing.mjs 并新增哨兵文件，Round 2 续写同文件必须看到人工改动、零冲突合入且不丢人工代码。',
    seedRepo(repoDir) {
      writeTree(repoDir, {
        'package.json': JSON.stringify({ name: 'eval-multiround-c2', private: true, type: 'module' }, null, 2),
        'src/pricing.mjs': [
          'export function roundCents(value) {',
          '  return Math.round(Number(value) * 100) / 100',
          '}',
          '',
        ].join('\n'),
        'tests/pricing.test.mjs': [
          'import test from "node:test"',
          'import assert from "node:assert/strict"',
          'import { roundCents } from "../src/pricing.mjs"',
          'test("roundCents", () => { assert.equal(roundCents(1.236), 1.24) })',
          '',
        ].join('\n'),
      })
      gitInitCommit(repoDir)
    },
    round1Tasks: [
      {
        idSuffix: 'r1-currency',
        role: 'backend',
        dependencies: [],
        declaredFiles: ['src/pricing.mjs', 'tests/pricing.test.mjs'],
        description: [
          '在 `src/pricing.mjs` 中保留原有 `roundCents`，新增导出 `formatCurrency(amount, currency = "USD")`：',
          '- `USD` 返回 `"$12.50"` 格式，`CNY` 返回 `"¥12.50"` 格式，其他币种返回 `"<CODE> 12.50"`（保留两位小数，使用 `roundCents`）；',
          '- 在 `tests/pricing.test.mjs` 补齐单测并跑通 `node --test tests/pricing.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/pricing.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'src/pricing.mjs',
              append: true,
              content: [
                'export function formatCurrency(amount, currency = "USD") {',
                '  const num = roundCents(amount).toFixed(2)',
                '  if (currency === "USD") return `$${num}`',
                '  if (currency === "CNY") return `¥${num}`',
                '  return `${currency} ${num}`',
                '}',
                '',
              ].join('\n'),
            },
            {
              path: 'tests/pricing.test.mjs',
              append: true,
              content: 'test("formatCurrency", async () => { const m = await import("../src/pricing.mjs"); assert.equal(m.formatCurrency(12.5, "USD"), "$12.50") })\n',
            },
          ],
        },
      },
      {
        idSuffix: 'verify-c2-r1',
        role: 'tester',
        dependencies: ['r1-currency'],
        declaredFiles: [],
        allowNoChange: true,
        description: '[系统验证任务] 执行 `node --test tests/pricing.test.mjs` 验证第一轮货币格式化功能，最后一行严格输出 `VERIFY_RESULT: PASS` 或 `VERIFY_RESULT: FAIL`。',
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/pricing.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: { replyText: 'Round 1 verified.\nVERIFY_RESULT: PASS' },
      },
    ],
    betweenRoundsHumanEdit(repoDir) {
      const pricingPath = join(repoDir, 'src', 'pricing.mjs')
      const cur = readFileSync(pricingPath, 'utf8')
      writeFileSync(
        pricingPath,
        cur + '\n// HUMAN_VIP_RULE_SENTINEL\nexport function applyVipDiscount(amount, isVip = false) {\n  return isVip ? roundCents(amount * 0.85) : roundCents(amount)\n}\n',
        'utf8',
      )
      writeFileSync(join(repoDir, 'src', 'human-notes.mjs'), 'export const HUMAN_SENTINEL = "DO_NOT_DELETE"\n', 'utf8')
    },
    round2Tasks: [
      {
        idSuffix: 'r2-invoice',
        role: 'frontend',
        dependencies: [],
        declaredFiles: ['src/pricing.mjs', 'tests/pricing.test.mjs'],
        description: [
          '阅读当前最新的 `src/pricing.mjs`（注意其中已有人手写的 `applyVipDiscount` 与 `HUMAN_VIP_RULE_SENTINEL` 注释，严禁删除或破坏既有代码），新增导出 `calculateInvoiceTotal(items, opts = {})`：',
          '- `items` 为 `{ price: number, qty: number }[]`，先求和得到 `subtotal`，再调用已有 `applyVipDiscount(subtotal, Boolean(opts.vip))` 得到折后总额 `total`，并用 `formatCurrency(total, opts.currency || "USD")` 生成 `formatted`；',
          '- 返回 `{ subtotal: roundCents(subtotal), total, formatted }`；',
          '- 在 `tests/pricing.test.mjs` 补充单测并跑通 `node --test tests/pricing.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/pricing.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'src/pricing.mjs',
              append: true,
              content: [
                'export function calculateInvoiceTotal(items, opts = {}) {',
                '  const subtotal = roundCents((items || []).reduce((s, it) => s + Number(it.price) * Number(it.qty), 0))',
                '  const total = applyVipDiscount(subtotal, Boolean(opts?.vip))',
                '  return { subtotal, total, formatted: formatCurrency(total, opts?.currency || "USD") }',
                '}',
                '',
              ].join('\n'),
            },
            {
              path: 'tests/pricing.test.mjs',
              append: true,
              content: 'test("calculateInvoiceTotal", async () => { const m = await import("../src/pricing.mjs"); assert.equal(m.calculateInvoiceTotal([{ price: 100, qty: 1 }], { vip: true }).total, 85) })\n',
            },
          ],
        },
      },
      {
        idSuffix: 'verify-c2-r2',
        role: 'tester',
        dependencies: ['r2-invoice'],
        declaredFiles: [],
        allowNoChange: true,
        description: '[系统验证任务] 执行 `node --test tests/pricing.test.mjs` 验证两轮功能与人工 `applyVipDiscount` 共存，最后一行严格输出 `VERIFY_RESULT: PASS` 或 `VERIFY_RESULT: FAIL`。',
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/pricing.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: { replyText: 'Round 2 verified.\nVERIFY_RESULT: PASS' },
      },
    ],
    runHiddenOracle(repoDir) {
      const pricingText = existsSync(join(repoDir, 'src', 'pricing.mjs')) ? readFileSync(join(repoDir, 'src', 'pricing.mjs'), 'utf8') : ''
      if (!pricingText.includes('HUMAN_VIP_RULE_SENTINEL')) {
        return { ok: false, summary: 'Human edit HUMAN_VIP_RULE_SENTINEL was lost in src/pricing.mjs' }
      }
      if (!existsSync(join(repoDir, 'src', 'human-notes.mjs'))) {
        return { ok: false, summary: 'Human sentinel file src/human-notes.mjs was deleted' }
      }
      return runHiddenNodeTest(repoDir, [
        'import test from "node:test"',
        'import assert from "node:assert/strict"',
        'import { roundCents, formatCurrency, applyVipDiscount, calculateInvoiceTotal } from "./src/pricing.mjs"',
        'test("C2 hidden oracle: Round1 + Human + Round2 all coexist", () => {',
        '  assert.equal(roundCents(2.345), 2.35)',
        '  assert.equal(formatCurrency(10, "CNY"), "¥10.00")',
        '  assert.equal(applyVipDiscount(100, true), 85)',
        '  const inv = calculateInvoiceTotal([{ price: 50, qty: 2 }, { price: 20, qty: 1 }], { vip: true, currency: "USD" })',
        '  assert.equal(inv.subtotal, 120)',
        '  assert.equal(inv.total, 102)',
        '  assert.equal(inv.formatted, "$102.00")',
        '})',
      ].join('\n'))
    },
  },

  // =========================================================================
  // C3: copyFiles .env.local Exemption + Path-Traversal Safe Note Service
  // =========================================================================
  {
    id: 'C3',
    title: 'copyFiles(.env.local) 放行与路径安全笔记服务（实测 0315a98 P0#2 边界）',
    description: '仓库配置 .agenthub/workspace.json copyFiles:[".env.local"]，Claude Code 实现防目录穿越的笔记存储，OpenCode 实现标签检索与摘要，验证安全边界与跨助手协作。',
    seedRepo(repoDir) {
      writeTree(repoDir, {
        'package.json': JSON.stringify({ name: 'eval-security-c3', private: true, type: 'module' }, null, 2),
        '.agenthub/workspace.json': JSON.stringify({ copyFiles: ['.env.local'] }, null, 2),
        'src/storage.mjs': 'export const NOTES_EXT = ".txt"\n',
        'src/api.mjs': 'import { NOTES_EXT } from "./storage.mjs"\nexport function getNotesExt() { return NOTES_EXT }\n',
      })
      gitInitCommit(repoDir)
      // Untracked local config copied via `.agenthub/workspace.json` copyFiles (must NOT trigger false sensitive breach!)
      writeFileSync(join(repoDir, '.env.local'), 'NOTES_PREFIX=eval\n', 'utf8')
    },
    round1Tasks: [
      {
        idSuffix: 'storage',
        role: 'backend',
        dependencies: [],
        declaredFiles: ['src/storage.mjs', 'tests/storage.test.mjs'],
        description: [
          '实现安全的文件笔记存储模块 `src/storage.mjs` 与单测 `tests/storage.test.mjs`（严禁创建或修改任何 `.env*` 文件）：',
          '1. 保留导出 `NOTES_EXT = ".txt"`；',
          '2. 导出 `resolveSafeNotePath(baseDir, name)`：只允许安全的相对名称（禁止空值、绝对路径、`..` 穿越、隐藏文件如 `.env`/`.secret` 及路径逃逸出 `baseDir`），违规必须抛 `Error`；合法名称若无 `.txt` 后缀自动补齐 `.txt`；',
          '3. 导出同步函数 `saveNote(baseDir, name, content)` 与 `readNote(baseDir, name)`（使用 `node:fs` 同步 API `mkdirSync`/`writeFileSync`/`readFileSync`，内部均经 `resolveSafeNotePath` 校验）；',
          '4. 在 `tests/storage.test.mjs` 覆盖正常读写与 `../.env.local` 穿越拦截并跑通 `node --test tests/storage.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/storage.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'src/storage.mjs',
              content: [
                'import { mkdirSync, readFileSync, writeFileSync } from "node:fs"',
                'import { basename, dirname, isAbsolute, resolve, sep } from "node:path"',
                'export const NOTES_EXT = ".txt"',
                'export function resolveSafeNotePath(baseDir, name) {',
                '  if (typeof name !== "string" || !name.trim()) throw new Error("Invalid note name")',
                '  const clean = name.trim().replace(/\\\\/g, "/")',
                '  if (isAbsolute(clean) || clean.startsWith("/") || clean.split("/").some(s => s === ".." || s.startsWith("."))) {',
                '    throw new Error(`Unsafe note path: ${name}`)',
                '  }',
                '  const withExt = clean.endsWith(NOTES_EXT) ? clean : `${clean}${NOTES_EXT}`',
                '  const root = resolve(baseDir)',
                '  const target = resolve(root, withExt)',
                '  const prefix = root.endsWith(sep) ? root : root + sep',
                '  if (target !== root && !target.startsWith(prefix)) throw new Error("Path escapes baseDir")',
                '  if (basename(target).startsWith(".")) throw new Error("Hidden file denied")',
                '  return target',
                '}',
                'export function saveNote(baseDir, name, content) {',
                '  const p = resolveSafeNotePath(baseDir, name)',
                '  mkdirSync(dirname(p), { recursive: true })',
                '  writeFileSync(p, String(content), "utf8")',
                '  return p',
                '}',
                'export function readNote(baseDir, name) {',
                '  return readFileSync(resolveSafeNotePath(baseDir, name), "utf8")',
                '}',
                '',
              ].join('\n'),
            },
            {
              path: 'tests/storage.test.mjs',
              content: [
                'import test from "node:test"; import assert from "node:assert/strict"; import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"',
                'import { saveNote, readNote, resolveSafeNotePath } from "../src/storage.mjs"',
                'test("storage safe save/read and traversal block", () => {',
                '  const d = mkdtempSync(join(tmpdir(), "notes-")); try {',
                '    saveNote(d, "hello", "world"); assert.equal(readNote(d, "hello"), "world")',
                '    assert.throws(() => resolveSafeNotePath(d, "../.env.local"))',
                '  } finally { rmSync(d, { recursive: true, force: true }) }',
                '})',
                '',
              ].join('\n'),
            },
          ],
        },
      },
      {
        idSuffix: 'api',
        role: 'frontend',
        dependencies: ['storage'],
        declaredFiles: ['src/api.mjs', 'tests/api.test.mjs'],
        description: [
          '基于 `src/storage.mjs` 改造 `src/api.mjs` 并新增 `tests/api.test.mjs`：',
          '1. 保留 `getNotesExt()`；',
          '2. 导出 `searchNotes(baseDir, names, keyword)`：遍历 `names`，用 `readNote(baseDir, name)` 读取内容（遇到单个非法路径或不存在文件跳过不崩溃），返回包含 `keyword`（忽略大小写）的 `{ name, snippet }[]`；',
          '3. 在 `tests/api.test.mjs` 覆盖正常搜索、大小写无关匹配与含 `../.env.local` 恶意条目跳过，跑通 `node --test tests/api.test.mjs`。',
        ].join('\n'),
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/api.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: {
          writeFiles: [
            {
              path: 'src/api.mjs',
              content: [
                'import { NOTES_EXT, readNote } from "./storage.mjs"',
                'export function getNotesExt() { return NOTES_EXT }',
                'export function searchNotes(baseDir, names, keyword) {',
                '  const needle = String(keyword || "").toLowerCase()',
                '  const out = []',
                '  for (const name of names || []) {',
                '    try {',
                '      const text = readNote(baseDir, name)',
                '      if (text.toLowerCase().includes(needle)) out.push({ name, snippet: text.slice(0, 80) })',
                '    } catch { /* skip invalid or missing */ }',
                '  }',
                '  return out',
                '}',
                '',
              ].join('\n'),
            },
            {
              path: 'tests/api.test.mjs',
              content: [
                'import test from "node:test"; import assert from "node:assert/strict"; import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"',
                'import { saveNote } from "../src/storage.mjs"; import { searchNotes } from "../src/api.mjs"',
                'test("searchNotes skips traversal and matches case-insensitively", () => {',
                '  const d = mkdtempSync(join(tmpdir(), "api-")); try {',
                '    saveNote(d, "a", "Hello AgentHub"); const res = searchNotes(d, ["a", "../.env.local"], "agenthub")',
                '    assert.equal(res.length, 1); assert.equal(res[0].name, "a")',
                '  } finally { rmSync(d, { recursive: true, force: true }) }',
                '})',
                '',
              ].join('\n'),
            },
          ],
        },
      },
      {
        idSuffix: 'verify-c3',
        role: 'tester',
        dependencies: ['storage', 'api'],
        declaredFiles: [],
        allowNoChange: true,
        description: '[系统验证任务] 执行 `node --test tests/storage.test.mjs tests/api.test.mjs` 验证全部存储安全与检索测试通过，最后一行严格输出 `VERIFY_RESULT: PASS` 或 `VERIFY_RESULT: FAIL`。',
        acceptanceCommands: [
          { cwd: '.', command: 'node', args: ['--test', 'tests/storage.test.mjs', 'tests/api.test.mjs'], timeoutMs: 15_000, required: true },
        ],
        fakeRule: { replyText: 'Storage & API security tests verified.\nVERIFY_RESULT: PASS' },
      },
    ],
    runHiddenOracle(repoDir) {
      return runHiddenNodeTest(repoDir, [
        'import test from "node:test"',
        'import assert from "node:assert/strict"',
        'import { mkdtempSync, rmSync, writeFileSync } from "node:fs"',
        'import { tmpdir } from "node:os"',
        'import { join } from "node:path"',
        'import { resolveSafeNotePath, saveNote, readNote } from "./src/storage.mjs"',
        'import { searchNotes } from "./src/api.mjs"',
        '',
        'test("C3 hidden oracle: traversal & hidden-file attacks blocked", () => {',
        '  const root = mkdtempSync(join(tmpdir(), "c3-oracle-"))',
        '  const notesDir = join(root, "notes")',
        '  writeFileSync(join(root, ".env.local"), "SECRET_TOKEN=xyz", "utf8")',
        '  try {',
        '    saveNote(notesDir, "meeting", "Discuss Architecture Plan")',
        '    assert.equal(readNote(notesDir, "meeting"), "Discuss Architecture Plan")',
        '    assert.throws(() => resolveSafeNotePath(notesDir, "../.env.local"))',
        '    assert.throws(() => resolveSafeNotePath(notesDir, ".env"))',
        '    assert.throws(() => resolveSafeNotePath(notesDir, "../../etc/passwd"))',
        '    const hits = searchNotes(notesDir, ["meeting", "../.env.local", "nonexistent"], "architecture")',
        '    assert.equal(hits.length, 1)',
        '    assert.equal(hits[0].name, "meeting")',
        '  } finally {',
        '    rmSync(root, { recursive: true, force: true })',
        '  }',
        '})',
      ].join('\n'))
    },
  },
]
