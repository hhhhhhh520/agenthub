/**
 * Cross-session run analytics aggregation (client-safe pure L0 module).
 *
 * Zero node:fs / DB / subprocess dependencies so both API routes and
 * client components can import types and formatting helpers safely.
 */
import type { TaskAttemptOutcome, TaskAttemptRecord } from './run-ledger'

export interface SessionRunAnalyticsInput {
  sessionId: string
  title: string
  exists: boolean
  phase?: string
  projectDir?: string
  queueStatus?: string | null
  resumable?: boolean
  attempts: TaskAttemptRecord[]
}

export interface ModelAnalyticsItem {
  modelKey: string
  platform: string
  model: string
  attempts: number
  uniqueTasks: number
  firstTryPassTasks: number
  firstTryPassRate: number | null
  completedAttempts: number
  failedAttempts: number
  avgDurationMs: number
  totalDurationMs: number
  inputTokens: number
  outputTokens: number
  cachedReadTokens: number
  uncachedTokens: number
  totalTokens: number
  costUsd: number
}

export interface FailureReasonItem {
  key: string
  label: string
  count: number
  sampleFingerprint?: string
  lastSeenAt: string
}

export interface RecentRunSessionItem {
  sessionId: string
  title: string
  exists: boolean
  phase: string
  projectDir: string
  attempts: number
  uniqueTasks: number
  firstTryPassTasks: number
  failedAttempts: number
  totalDurationMs: number
  uncachedTokens: number
  cachedReadTokens: number
  totalTokens: number
  costUsd: number
  lastFinishedAt: string
  queueStatus: string | null
  resumable: boolean
}

export interface RunAnalyticsOverview {
  totalSessions: number
  activeRunSessions: number
  uniqueTasks: number
  firstTryPassTasks: number
  firstTryPassRate: number | null
  totalAttempts: number
  completedAttempts: number
  failedAttempts: number
  blockedUpstreamAttempts: number
  totalDurationMs: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCachedReadTokens: number
  totalUncachedTokens: number
  totalTokens: number
  totalCostUsd: number
}

export interface RunAnalyticsReport {
  overview: RunAnalyticsOverview
  models: ModelAnalyticsItem[]
  failureReasons: FailureReasonItem[]
  recentSessions: RecentRunSessionItem[]
}

function formatAnalyticsModelKey(platform: string, model: string): string {
  if (model.toLowerCase().startsWith(`${platform.toLowerCase()}/`)) {
    return model
  }
  return `${platform}/${model}`
}

function resolveTokens(r: TaskAttemptRecord) {
  const inputTokens = r.usage?.inputTokens ?? 0
  const outputTokens = r.usage?.outputTokens ?? 0
  const cachedReadTokens = r.usage?.cachedReadTokens ?? 0
  const totalTokens = r.usage?.totalTokens ?? (inputTokens + outputTokens)
  const uncachedTokens = (r.usage?.inputTokens !== undefined || r.usage?.outputTokens !== undefined)
    ? (inputTokens + outputTokens)
    : Math.max(0, totalTokens - cachedReadTokens)
  const costUsd = r.usage?.costUsd ?? 0
  return { inputTokens, outputTokens, cachedReadTokens, uncachedTokens, totalTokens, costUsd }
}

/**
 * Translate raw outcome + failureFingerprint into a human-friendly failure category.
 */
export function classifyFailureReason(
  outcome: TaskAttemptOutcome,
  fingerprint?: string,
): { key: string; label: string } {
  if (outcome === 'blocked_upstream') {
    return { key: 'blocked_upstream', label: '上游任务或接口阻塞' }
  }
  if (outcome === 'sensitive_violation') {
    return { key: 'sensitive_violation', label: '触碰敏感路径被拦截' }
  }
  if (outcome === 'runtime_failed') {
    const fp = (fingerprint || '').toLowerCase()
    if (fp.includes('timeout') || fp.includes('idle')) {
      return { key: 'runtime_timeout', label: '执行超时或无响应' }
    }
    return { key: 'runtime_failed', label: '运行异常中断' }
  }

  const fp = (fingerprint || '').trim().toLowerCase()
  if (fp.startsWith('cmd:')) {
    if (fp.includes('lint') || fp.includes('eslint') || fp.includes('ruff') || fp.includes('biome')) {
      return { key: 'lint_failed', label: '代码规范检查未通过' }
    }
    if (fp.includes('tsc') || fp.includes('typecheck')) {
      return { key: 'typecheck_failed', label: '类型检查未通过' }
    }
    if (fp.includes('build') || fp.includes('vite') || fp.includes('next')) {
      return { key: 'build_failed', label: '项目构建失败' }
    }
    if (fp.includes('pytest') || fp.includes('vitest') || fp.includes('jest') || fp.includes('test')) {
      return { key: 'test_failed', label: '单元测试未通过' }
    }
    return { key: 'cmd_failed', label: '验收命令执行失败' }
  }
  if (fp.startsWith('deliverable:') || fp.includes('missing')) {
    return { key: 'missing_deliverable', label: '缺少约定交付文件' }
  }
  if (fp.startsWith('no_change') || fp.includes('no_change')) {
    return { key: 'no_change', label: '未产生预期代码改动' }
  }
  if (fp.startsWith('schema:') || fp.includes('schema')) {
    return { key: 'schema_mismatch', label: '结构化结果格式异常' }
  }
  if (fp.startsWith('audit:') || fp.includes('undeclared') || fp.includes('forbidden')) {
    return { key: 'scope_violation', label: '改动超出任务文件范围' }
  }
  if (fp.startsWith('review:') || fp.includes('secret')) {
    return { key: 'review_blocked', label: '合入前安全或静态检查拦截' }
  }
  return { key: 'proof_failed', label: '自动验收未通过' }
}

/**
 * Aggregate cross-session task attempt ledgers into a concise engineering overview.
 */
export function aggregateRunAnalytics(
  sessions: SessionRunAnalyticsInput[],
  totalSessionsInDb: number,
  options?: { maxRecentSessions?: number; maxFailureReasons?: number },
): RunAnalyticsReport {
  const maxRecent = options?.maxRecentSessions ?? 30
  const maxReasons = options?.maxFailureReasons ?? 8

  let activeRunSessions = 0
  let totalAttempts = 0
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

  // Task keys are scoped per session to prevent accidental collision
  const globalFirstOutcome = new Map<string, TaskAttemptOutcome>()

  interface ModelAcc {
    platform: string
    model: string
    attempts: number
    completedAttempts: number
    failedAttempts: number
    totalDurationMs: number
    inputTokens: number
    outputTokens: number
    cachedReadTokens: number
    uncachedTokens: number
    totalTokens: number
    costUsd: number
    firstOutcomeByTask: Map<string, TaskAttemptOutcome>
  }
  const modelMap = new Map<string, ModelAcc>()

  interface ReasonAcc {
    key: string
    label: string
    count: number
    sampleFingerprint?: string
    lastSeenAt: string
  }
  const reasonMap = new Map<string, ReasonAcc>()

  const recentSessions: RecentRunSessionItem[] = []

  for (const s of sessions) {
    if (!Array.isArray(s.attempts) || s.attempts.length === 0) continue
    activeRunSessions++

    const sessionFirstOutcome = new Map<string, TaskAttemptOutcome>()
    let sFailed = 0
    let sDuration = 0
    let sUncached = 0
    let sCached = 0
    let sTokens = 0
    let sCost = 0
    let lastFinishedAt = ''

    for (const r of s.attempts) {
      const isAlignment = r.stage === 'alignment'
      const scopedTaskKey = `${s.sessionId}::${r.taskId}`
      if (!isAlignment) {
        totalAttempts++
        if (!globalFirstOutcome.has(scopedTaskKey)) {
          globalFirstOutcome.set(scopedTaskKey, r.outcome)
        }
        if (!sessionFirstOutcome.has(r.taskId)) {
          sessionFirstOutcome.set(r.taskId, r.outcome)
        }

        if (r.outcome === 'completed') {
          completedAttempts++
        } else if (r.outcome === 'blocked_upstream') {
          blockedUpstreamAttempts++
          sFailed++
        } else if (r.outcome !== 'cancelled') {
          failedAttempts++
          sFailed++
        }
      }

      const dur = Math.max(0, r.durationMs || 0)
      const tok = resolveTokens(r)
      totalDurationMs += dur
      totalInputTokens += tok.inputTokens
      totalOutputTokens += tok.outputTokens
      totalCachedReadTokens += tok.cachedReadTokens
      totalUncachedTokens += tok.uncachedTokens
      totalTokens += tok.totalTokens
      totalCostUsd += tok.costUsd

      sDuration += dur
      sUncached += tok.uncachedTokens
      sCached += tok.cachedReadTokens
      sTokens += tok.totalTokens
      sCost += tok.costUsd

      const ts = r.finishedAt || r.startedAt || ''
      if (ts && (!lastFinishedAt || ts > lastFinishedAt)) {
        lastFinishedAt = ts
      }

      // Per-model breakdown
      const platform = (r.platform || '').trim() || 'unknown'
      const model = (r.model || '').trim() || 'default'
      const modelKey = formatAnalyticsModelKey(platform, model)
      let m = modelMap.get(modelKey)
      if (!m) {
        m = {
          platform,
          model,
          attempts: 0,
          completedAttempts: 0,
          failedAttempts: 0,
          totalDurationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          uncachedTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          firstOutcomeByTask: new Map(),
        }
        modelMap.set(modelKey, m)
      }
      m.totalDurationMs += dur
      m.inputTokens += tok.inputTokens
      m.outputTokens += tok.outputTokens
      m.cachedReadTokens += tok.cachedReadTokens
      m.uncachedTokens += tok.uncachedTokens
      m.totalTokens += tok.totalTokens
      m.costUsd += tok.costUsd
      if (!isAlignment) {
        m.attempts++
        if (r.outcome === 'completed') m.completedAttempts++
        else if (r.outcome !== 'cancelled') m.failedAttempts++
        if (!m.firstOutcomeByTask.has(scopedTaskKey)) {
          m.firstOutcomeByTask.set(scopedTaskKey, r.outcome)
        }
      }

      // Failure reason aggregation (skip alignment, completed, and user-cancelled)
      if (!isAlignment && r.outcome !== 'completed' && r.outcome !== 'cancelled') {
        const classified = classifyFailureReason(r.outcome, r.failureFingerprint)
        const existing = reasonMap.get(classified.key)
        if (!existing) {
          reasonMap.set(classified.key, {
            key: classified.key,
            label: classified.label,
            count: 1,
            sampleFingerprint: r.failureFingerprint || undefined,
            lastSeenAt: ts,
          })
        } else {
          existing.count++
          if (ts && (!existing.lastSeenAt || ts > existing.lastSeenAt)) {
            existing.lastSeenAt = ts
            if (r.failureFingerprint) existing.sampleFingerprint = r.failureFingerprint
          }
        }
      }
    }

    let sFirstTryPass = 0
    for (const o of sessionFirstOutcome.values()) {
      if (o === 'completed') sFirstTryPass++
    }

    recentSessions.push({
      sessionId: s.sessionId,
      title: s.title || (s.exists ? '未命名会话' : '已归档或已删除会话'),
      exists: s.exists,
      phase: s.phase || 'unknown',
      projectDir: s.projectDir || '',
      attempts: s.attempts.length,
      uniqueTasks: sessionFirstOutcome.size,
      firstTryPassTasks: sFirstTryPass,
      failedAttempts: sFailed,
      totalDurationMs: sDuration,
      uncachedTokens: sUncached,
      cachedReadTokens: sCached,
      totalTokens: sTokens,
      costUsd: Number(sCost.toFixed(6)),
      lastFinishedAt,
      queueStatus: s.queueStatus ?? null,
      resumable: Boolean(s.resumable),
    })
  }

  let firstTryPassTasks = 0
  for (const o of globalFirstOutcome.values()) {
    if (o === 'completed') firstTryPassTasks++
  }
  const uniqueTasks = globalFirstOutcome.size
  const firstTryPassRate = uniqueTasks > 0
    ? Number((firstTryPassTasks / uniqueTasks).toFixed(4))
    : null

  const models: ModelAnalyticsItem[] = [...modelMap.entries()]
    .map(([modelKey, m]) => {
      let pass = 0
      for (const o of m.firstOutcomeByTask.values()) {
        if (o === 'completed') pass++
      }
      const uTasks = m.firstOutcomeByTask.size
      return {
        modelKey,
        platform: m.platform,
        model: m.model,
        attempts: m.attempts,
        uniqueTasks: uTasks,
        firstTryPassTasks: pass,
        firstTryPassRate: uTasks > 0 ? Number((pass / uTasks).toFixed(4)) : null,
        completedAttempts: m.completedAttempts,
        failedAttempts: m.failedAttempts,
        avgDurationMs: m.attempts > 0 ? Math.round(m.totalDurationMs / m.attempts) : 0,
        totalDurationMs: m.totalDurationMs,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cachedReadTokens: m.cachedReadTokens,
        uncachedTokens: m.uncachedTokens,
        totalTokens: m.totalTokens,
        costUsd: Number(m.costUsd.toFixed(6)),
      }
    })
    .sort((a, b) => b.attempts - a.attempts || b.totalDurationMs - a.totalDurationMs)

  const failureReasons: FailureReasonItem[] = [...reasonMap.values()]
    .sort((a, b) => b.count - a.count || (b.lastSeenAt > a.lastSeenAt ? 1 : -1))
    .slice(0, maxReasons)

  recentSessions.sort((a, b) => (b.lastFinishedAt > a.lastFinishedAt ? 1 : b.lastFinishedAt < a.lastFinishedAt ? -1 : 0))

  return {
    overview: {
      totalSessions: Math.max(totalSessionsInDb, activeRunSessions),
      activeRunSessions,
      uniqueTasks,
      firstTryPassTasks,
      firstTryPassRate,
      totalAttempts,
      completedAttempts,
      failedAttempts,
      blockedUpstreamAttempts,
      totalDurationMs,
      totalInputTokens,
      totalOutputTokens,
      totalCachedReadTokens,
      totalUncachedTokens,
      totalTokens,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    },
    models,
    failureReasons,
    recentSessions: recentSessions.slice(0, maxRecent),
  }
}
