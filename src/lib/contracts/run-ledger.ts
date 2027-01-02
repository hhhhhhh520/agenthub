/**
 * Immutable per-session Run / Attempt telemetry ledger & budget guard (Stage B1).
 *
 * Pure L0 contract module (zero DB / subprocess / upper-layer dependencies).
 * Appends immutable JSONL records per task attempt so retries never overwrite
 * history, enabling duration/token/cost aggregation and fail-closed budget stops.
 *
 * Persistence path (v1, zero Prisma schema change):
 *   <AGENTHUB_WORKSPACE_ROOT>/runs/<sessionId>/attempts.jsonl
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getWorkspaceRoot } from './workspace-config'

export interface TaskAttemptUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  totalTokens?: number
  costUsd?: number
}

export type TaskAttemptOutcome =
  | 'completed'
  | 'proof_failed'
  | 'runtime_failed'
  | 'blocked_upstream'
  | 'sensitive_violation'
  | 'cancelled'

export type TaskAttemptStage = 'alignment' | 'execution'

export interface TaskAttemptRecord {
  version: 1
  attemptId: string
  runId: string
  sessionId: string
  taskId: string
  /** Optional lifecycle stage (`execution` when omitted for backward compatibility). */
  stage?: TaskAttemptStage
  taskDescription: string
  agentName: string
  platform?: string
  model?: string
  attemptNumber: number
  startedAt: string
  finishedAt: string
  durationMs: number
  outcome: TaskAttemptOutcome
  resultChannel?: 'mcp' | 'text'
  proofOk?: boolean
  failureFingerprint?: string
  usage?: TaskAttemptUsage
  error?: string
}

export interface SessionLedgerSummary {
  totalRuns: number
  totalAttempts: number
  alignmentAttempts: number
  alignmentDurationMs: number
  alignmentTokens: number
  completedAttempts: number
  failedAttempts: number
  blockedUpstreamAttempts: number
  uniqueTasks: number
  firstTryPassTasks: number
  totalDurationMs: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCachedReadTokens: number
  /** Non-cached input + output tokens (falls back to totalTokens - cachedReadTokens when breakdown is absent). */
  totalUncachedTokens: number
  totalTokens: number
  totalCostUsd: number
  byModel: Record<string, {
    attempts: number
    durationMs: number
    inputTokens: number
    outputTokens: number
    cachedReadTokens: number
    uncachedTokens: number
    totalTokens: number
    costUsd: number
  }>
  byTask: Record<string, { attempts: number; lastOutcome: TaskAttemptOutcome; durationMs: number; totalTokens: number }>
}

export interface SessionBudgetConfig {
  maxTokens?: number
  maxCostUsd?: number
  maxAttempts?: number
}

export interface SessionBudgetCheck {
  ok: boolean
  limits: SessionBudgetConfig
  totals: {
    attempts: number
    totalTokens: number
    totalCostUsd: number
  }
  exceededReasons: string[]
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function assertSafeSessionId(sessionId: string): void {
  if (!sessionId || !SAFE_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error(`Unsafe sessionId for run ledger: ${JSON.stringify(sessionId)}`)
  }
}

export function getSessionLedgerPath(sessionId: string, workspaceRoot?: string): string {
  assertSafeSessionId(sessionId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'runs', sessionId, 'attempts.jsonl')
}

export function normalizeUsage(raw?: Partial<TaskAttemptUsage> | null): TaskAttemptUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
  const inputTokens = num(raw.inputTokens)
  const outputTokens = num(raw.outputTokens)
  const cachedReadTokens = num(raw.cachedReadTokens)
  const explicitTotal = num(raw.totalTokens)
  const totalTokens = explicitTotal
    ?? (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined)
  const costUsd = num(raw.costUsd)
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedReadTokens === undefined
    && totalTokens === undefined
    && costUsd === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}

export function mergeUsage(
  a?: TaskAttemptUsage,
  b?: TaskAttemptUsage,
  opts?: { cumulativeCost?: boolean },
): TaskAttemptUsage | undefined {
  if (!a) return normalizeUsage(b)
  if (!b) return normalizeUsage(a)
  const sum = (x?: number, y?: number): number | undefined =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0)
  const effectiveTotal = (u: TaskAttemptUsage): number | undefined =>
    u.totalTokens ?? (u.inputTokens !== undefined || u.outputTokens !== undefined
      ? (u.inputTokens ?? 0) + (u.outputTokens ?? 0)
      : undefined)
  const inputTokens = sum(a.inputTokens, b.inputTokens)
  const outputTokens = sum(a.outputTokens, b.outputTokens)
  const cachedReadTokens = sum(a.cachedReadTokens, b.cachedReadTokens)
  const summedTotal = sum(effectiveTotal(a), effectiveTotal(b))
  const ioTotal = inputTokens !== undefined || outputTokens !== undefined
    ? (inputTokens ?? 0) + (outputTokens ?? 0)
    : undefined
  const totalTokens = summedTotal !== undefined && ioTotal !== undefined
    ? Math.max(summedTotal, ioTotal)
    : (summedTotal ?? ioTotal)
  const costUsd = opts?.cumulativeCost
    ? (a.costUsd === undefined && b.costUsd === undefined
        ? undefined
        : Math.max(a.costUsd ?? 0, b.costUsd ?? 0))
    : sum(a.costUsd, b.costUsd)
  return normalizeUsage({
    inputTokens,
    outputTokens,
    cachedReadTokens,
    totalTokens,
    costUsd,
  })
}

/** Append one immutable TaskAttemptRecord line to `<workspaceRoot>/runs/<sessionId>/attempts.jsonl`. */
export function appendTaskAttempt(record: TaskAttemptRecord, workspaceRoot?: string): { path: string } {
  const path = getSessionLedgerPath(record.sessionId, workspaceRoot)
  mkdirSync(dirname(path), { recursive: true })
  const normalized: TaskAttemptRecord = {
    ...record,
    version: 1,
    durationMs: Math.max(0, Math.round(record.durationMs)),
    usage: normalizeUsage(record.usage),
    error: record.error ? record.error.slice(0, 1000) : undefined,
    taskDescription: record.taskDescription.slice(0, 500),
  }
  appendFileSync(path, JSON.stringify(normalized) + '\n', 'utf8')
  return { path }
}

/** List session IDs that have a persisted `runs/<sessionId>/attempts.jsonl` ledger. */
export function listLedgerSessionIds(workspaceRoot?: string, limit = 500): string[] {
  const runsDir = join(workspaceRoot || getWorkspaceRoot(), 'runs')
  if (!existsSync(runsDir)) return []
  try {
    const entries = readdirSync(runsDir, { withFileTypes: true })
    const out: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (!SAFE_ID_RE.test(name) || name === '.' || name === '..') continue
      if (!existsSync(join(runsDir, name, 'attempts.jsonl'))) continue
      out.push(name)
      if (out.length >= limit) break
    }
    return out
  } catch {
    return []
  }
}

/** Read all immutable TaskAttemptRecord entries for a session (skips malformed lines gracefully). */
export function readSessionLedger(sessionId: string, workspaceRoot?: string): TaskAttemptRecord[] {
  if (!sessionId || !SAFE_ID_RE.test(sessionId)) return []
  const path = getSessionLedgerPath(sessionId, workspaceRoot)
  if (!existsSync(path)) return []
  try {
    const raw = readFileSync(path, 'utf8')
    const out: TaskAttemptRecord[] = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<TaskAttemptRecord>
        if (parsed && parsed.version === 1 && typeof parsed.taskId === 'string' && typeof parsed.outcome === 'string') {
          out.push(parsed as TaskAttemptRecord)
        }
      } catch {
        // Ignore truncated/corrupted trailing line after a crash
      }
    }
    return out
  } catch {
    return []
  }
}

export function formatLedgerModelKey(platform?: string | null, model?: string | null): string {
  const plat = (platform || '').trim() || 'unknown'
  const mod = (model || '').trim() || 'default'
  if (mod.toLowerCase().startsWith(`${plat.toLowerCase()}/`)) {
    return mod
  }
  return `${plat}/${mod}`
}

export function summarizeSessionLedger(records: TaskAttemptRecord[]): SessionLedgerSummary {
  const runIds = new Set<string>()
  const byModel: SessionLedgerSummary['byModel'] = {}
  const byTask: SessionLedgerSummary['byTask'] = {}
  const firstOutcomeByTask = new Map<string, TaskAttemptOutcome>()

  let executionAttempts = 0
  let alignmentAttempts = 0
  let alignmentDurationMs = 0
  let alignmentTokens = 0
  let completedAttempts = 0
  let failedAttempts = 0
  let blockedUpstreamAttempts = 0
  let totalDurationMs = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCachedReadTokens = 0
  let totalUncachedTokens = 0
  let totalTokens = 0
  let totalCostUsd = 0

  for (const r of records) {
    const isAlignment = r.stage === 'alignment'
    if (r.runId && !isAlignment) runIds.add(r.runId)

    const dur = Math.max(0, r.durationMs || 0)
    const inTok = r.usage?.inputTokens ?? 0
    const outTok = r.usage?.outputTokens ?? 0
    const cachedTok = r.usage?.cachedReadTokens ?? 0
    const totTok = r.usage?.totalTokens ?? (inTok + outTok)
    const uncachedTok = (r.usage?.inputTokens !== undefined || r.usage?.outputTokens !== undefined)
      ? (inTok + outTok)
      : Math.max(0, totTok - cachedTok)
    const cost = r.usage?.costUsd ?? 0

    totalDurationMs += dur
    totalInputTokens += inTok
    totalOutputTokens += outTok
    totalCachedReadTokens += cachedTok
    totalUncachedTokens += uncachedTok
    totalTokens += totTok
    totalCostUsd += cost

    const modelKey = formatLedgerModelKey(r.platform, r.model)
    const mEntry = byModel[modelKey] ?? {
      attempts: 0,
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      uncachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    }
    mEntry.attempts += 1
    mEntry.durationMs += dur
    mEntry.inputTokens += inTok
    mEntry.outputTokens += outTok
    mEntry.cachedReadTokens += cachedTok
    mEntry.uncachedTokens += uncachedTok
    mEntry.totalTokens += totTok
    mEntry.costUsd = Number((mEntry.costUsd + cost).toFixed(6))
    byModel[modelKey] = mEntry

    if (isAlignment) {
      alignmentAttempts += 1
      alignmentDurationMs += dur
      alignmentTokens += totTok
      continue
    }

    executionAttempts += 1
    if (!firstOutcomeByTask.has(r.taskId)) firstOutcomeByTask.set(r.taskId, r.outcome)

    if (r.outcome === 'completed') completedAttempts++
    else if (r.outcome === 'blocked_upstream') blockedUpstreamAttempts++
    else if (r.outcome !== 'cancelled') failedAttempts++

    const tEntry = byTask[r.taskId] ?? { attempts: 0, lastOutcome: r.outcome, durationMs: 0, totalTokens: 0 }
    tEntry.attempts += 1
    tEntry.lastOutcome = r.outcome
    tEntry.durationMs += dur
    tEntry.totalTokens += totTok
    byTask[r.taskId] = tEntry
  }

  let firstTryPassTasks = 0
  for (const outcome of firstOutcomeByTask.values()) {
    if (outcome === 'completed') firstTryPassTasks++
  }

  return {
    totalRuns: runIds.size,
    totalAttempts: executionAttempts,
    alignmentAttempts,
    alignmentDurationMs,
    alignmentTokens,
    completedAttempts,
    failedAttempts,
    blockedUpstreamAttempts,
    uniqueTasks: Object.keys(byTask).length,
    firstTryPassTasks,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    totalCachedReadTokens,
    totalUncachedTokens,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    byModel,
    byTask,
  }
}

function parsePositiveNumberEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim()
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export function getSessionBudgetConfig(): SessionBudgetConfig {
  return {
    maxTokens: parsePositiveNumberEnv('AGENTHUB_SESSION_MAX_TOKENS'),
    maxCostUsd: parsePositiveNumberEnv('AGENTHUB_SESSION_MAX_COST_USD'),
    maxAttempts: parsePositiveNumberEnv('AGENTHUB_SESSION_MAX_ATTEMPTS'),
  }
}

export function checkSessionBudget(
  records: TaskAttemptRecord[],
  limits: SessionBudgetConfig = getSessionBudgetConfig(),
): SessionBudgetCheck {
  const summary = summarizeSessionLedger(records)
  const exceededReasons: string[] = []
  if (limits.maxAttempts !== undefined && summary.totalAttempts >= limits.maxAttempts) {
    exceededReasons.push(`任务尝试总次数已达上限 (${summary.totalAttempts}/${limits.maxAttempts})`)
  }
  if (limits.maxTokens !== undefined && summary.totalTokens >= limits.maxTokens) {
    exceededReasons.push(`会话累计 Token 已达预算上限 (${summary.totalTokens}/${limits.maxTokens})`)
  }
  if (limits.maxCostUsd !== undefined && summary.totalCostUsd >= limits.maxCostUsd) {
    exceededReasons.push(`会话累计成本已达预算上限 ($${summary.totalCostUsd.toFixed(4)}/$${limits.maxCostUsd.toFixed(4)})`)
  }
  return {
    ok: exceededReasons.length === 0,
    limits,
    totals: {
      attempts: summary.totalAttempts,
      totalTokens: summary.totalTokens,
      totalCostUsd: summary.totalCostUsd,
    },
    exceededReasons,
  }
}
