import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appendTaskAttempt,
  checkSessionBudget,
  getSessionLedgerPath,
  mergeUsage,
  readSessionLedger,
  summarizeSessionLedger,
} from '@/lib/contracts/run-ledger'
import {
  isQueueLeaseExpired,
  markQueueRunFinished,
  markQueueRunStarted,
  readQueueState,
  reconcileStaleQueueRuns,
  renewQueueLease,
} from '@/lib/contracts/execution-queue'
import {
  DEFAULT_EXECUTION_DEADLINE_MS,
  getExecutionDeadlineMs,
} from '@/lib/contracts/workspace-config'
import { extractAcpUsage } from '@/lib/adapter/acp-support'

describe('Stage B1 — Immutable Run/Attempt ledger, ACP usage & budget guard', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-ledger-test-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('appends immutable attempts, ignores truncated trailing lines, and aggregates duration/tokens/cost', () => {
    const sid = 'sess-ledger-1'
    appendTaskAttempt({
      version: 1,
      attemptId: 'att-1',
      runId: 'run-1',
      sessionId: sid,
      taskId: 't-be',
      taskDescription: '后端 API',
      agentName: '后端工程师',
      platform: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      attemptNumber: 1,
      startedAt: '2026-12-26T10:00:00.000Z',
      finishedAt: '2026-12-26T10:00:10.000Z',
      durationMs: 10_000,
      outcome: 'proof_failed',
      resultChannel: 'mcp',
      proofOk: false,
      failureFingerprint: 'cmd:pytest:exit=1',
      usage: { inputTokens: 1200, outputTokens: 400, costUsd: 0.012 },
    }, tempRoot)

    appendTaskAttempt({
      version: 1,
      attemptId: 'att-2',
      runId: 'run-1',
      sessionId: sid,
      taskId: 't-be',
      taskDescription: '后端 API',
      agentName: '后端工程师',
      platform: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      attemptNumber: 2,
      startedAt: '2026-12-26T10:00:15.000Z',
      finishedAt: '2026-12-26T10:00:20.000Z',
      durationMs: 5_000,
      outcome: 'completed',
      resultChannel: 'mcp',
      proofOk: true,
      usage: { inputTokens: 800, outputTokens: 200, costUsd: 0.008 },
    }, tempRoot)

    appendTaskAttempt({
      version: 1,
      attemptId: 'att-3',
      runId: 'run-2',
      sessionId: sid,
      taskId: 't-fe',
      taskDescription: '前端界面',
      agentName: '前端工程师',
      platform: 'claude-code',
      model: 'spark2_5',
      attemptNumber: 1,
      startedAt: '2026-12-26T10:01:00.000Z',
      finishedAt: '2026-12-26T10:01:08.000Z',
      durationMs: 8_000,
      outcome: 'completed',
      resultChannel: 'text',
      proofOk: true,
      usage: { totalTokens: 1500, costUsd: 0.005 },
    }, tempRoot)

    // Simulate a torn trailing line after a sudden host crash.
    appendFileSync(getSessionLedgerPath(sid, tempRoot), '{"version":1,"truncated', 'utf8')

    const records = readSessionLedger(sid, tempRoot)
    expect(records).toHaveLength(3)

    const summary = summarizeSessionLedger(records)
    expect(summary.totalRuns).toBe(2)
    expect(summary.totalAttempts).toBe(3)
    expect(summary.completedAttempts).toBe(2)
    expect(summary.failedAttempts).toBe(1)
    expect(summary.uniqueTasks).toBe(2)
    expect(summary.firstTryPassTasks).toBe(1) // t-fe passed on 1st try; t-be failed first
    expect(summary.totalDurationMs).toBe(23_000)
    expect(summary.totalTokens).toBe(4100)
    expect(summary.totalCachedReadTokens).toBe(0)
    expect(summary.totalUncachedTokens).toBe(4100)
    expect(summary.totalCostUsd).toBe(0.025)
    expect(summary.byModel['opencode/opencode-go/deepseek-v4.1-flash'].attempts).toBe(2)
    expect(summary.byModel['opencode/opencode-go/deepseek-v4.1-flash'].uncachedTokens).toBe(2600)
    expect(summary.byTask['t-be'].lastOutcome).toBe('completed')

    const underBudget = checkSessionBudget(records, { maxTokens: 5000, maxCostUsd: 0.1, maxAttempts: 10 })
    expect(underBudget.ok).toBe(true)

    const overBudget = checkSessionBudget(records, { maxTokens: 4000, maxCostUsd: 0.02, maxAttempts: 3 })
    expect(overBudget.ok).toBe(false)
    expect(overBudget.exceededReasons).toHaveLength(3)
  })

  it('extracts ACP usage payloads across camelCase, snake_case, and cost objects and merges cleanly', () => {
    const a = extractAcpUsage({
      stopReason: 'end_turn',
      usage: { inputTokens: 500, outputTokens: 250, cachedReadTokens: 100 },
      cost: { amount: 0.004, currency: 'USD' },
    })
    const b = extractAcpUsage({
      _meta: { usage: { input_tokens: 300, output_tokens: 100, cost_usd: 0.002 } },
    })
    expect(a).toEqual({ inputTokens: 500, outputTokens: 250, cachedReadTokens: 100, costUsd: 0.004 })
    expect(b).toEqual({ inputTokens: 300, outputTokens: 100, costUsd: 0.002 })
    expect(mergeUsage(a ?? undefined, b ?? undefined)).toEqual({
      inputTokens: 800,
      outputTokens: 350,
      cachedReadTokens: 100,
      totalTokens: 1150,
      costUsd: 0.006,
    })
    expect(extractAcpUsage({ stopReason: 'end_turn' })).toBeNull()
  })

  it('separates cachedReadTokens from uncached input/output tokens in session and per-model summaries', () => {
    const summary = summarizeSessionLedger([
      {
        version: 1,
        attemptId: 'att-cache-1',
        runId: 'run-1',
        sessionId: 'sess-cache',
        taskId: 't-1',
        taskDescription: '后端切片',
        agentName: '后端工程师',
        platform: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        attemptNumber: 1,
        startedAt: '2026-12-28T10:00:00.000Z',
        finishedAt: '2026-12-28T10:05:00.000Z',
        durationMs: 300_000,
        outcome: 'completed',
        usage: {
          inputTokens: 91_236,
          outputTokens: 33_935,
          cachedReadTokens: 2_975_744,
          totalTokens: 3_128_712,
          costUsd: 0,
        },
      },
      {
        version: 1,
        attemptId: 'att-cache-2',
        runId: 'run-1',
        sessionId: 'sess-cache',
        taskId: 't-2',
        taskDescription: '前端切片',
        agentName: '前端工程师',
        platform: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        attemptNumber: 1,
        startedAt: '2026-12-28T10:05:00.000Z',
        finishedAt: '2026-12-28T10:07:00.000Z',
        durationMs: 120_000,
        outcome: 'completed',
        usage: {
          inputTokens: 19_157,
          outputTokens: 2_752,
          cachedReadTokens: 1_040_384,
          totalTokens: 1_069_323,
          costUsd: 0,
        },
      },
    ])

    expect(summary.totalInputTokens).toBe(110_393)
    expect(summary.totalOutputTokens).toBe(36_687)
    expect(summary.totalUncachedTokens).toBe(147_080)
    expect(summary.totalCachedReadTokens).toBe(4_016_128)
    expect(summary.totalTokens).toBe(4_198_035)
    const modelStat = summary.byModel['opencode/opencode-go/deepseek-v4.1-flash']
    expect(modelStat.inputTokens).toBe(110_393)
    expect(modelStat.outputTokens).toBe(36_687)
    expect(modelStat.uncachedTokens).toBe(147_080)
    expect(modelStat.cachedReadTokens).toBe(4_016_128)
    expect(modelStat.totalTokens).toBe(4_198_035)
  })
})

describe('Stage B2 — Configurable 90m deadline, durable queue lease/heartbeat & /runs API', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-queue-test-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock('@/lib/db')
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('defaults execution deadline to 90 minutes and clamps AGENTHUB_EXECUTION_DEADLINE_MS', () => {
    vi.stubEnv('AGENTHUB_EXECUTION_DEADLINE_MS', '')
    expect(getExecutionDeadlineMs()).toBe(DEFAULT_EXECUTION_DEADLINE_MS)
    expect(DEFAULT_EXECUTION_DEADLINE_MS).toBe(90 * 60 * 1000)

    vi.stubEnv('AGENTHUB_EXECUTION_DEADLINE_MS', '7200000')
    expect(getExecutionDeadlineMs()).toBe(7_200_000)

    vi.stubEnv('AGENTHUB_EXECUTION_DEADLINE_MS', '100')
    expect(getExecutionDeadlineMs()).toBe(60_000)
  })

  it('persists queue lease/heartbeat and marks stale crashed runs as interrupted on startup reconcile', () => {
    const t0 = Date.parse('2026-12-26T10:00:00.000Z')
    const started = markQueueRunStarted({
      sessionId: 'sess-crash',
      runId: 'run-c1',
      totalCount: 5,
      completedCount: 1,
      leaseTtlMs: 30_000,
      workspaceRoot: tempRoot,
      nowMs: t0,
    })
    expect(started.status).toBe('running')
    expect(isQueueLeaseExpired(started, t0 + 10_000)).toBe(false)
    expect(isQueueLeaseExpired(started, t0 + 31_000)).toBe(true)

    const renewed = renewQueueLease({
      sessionId: 'sess-crash',
      runId: 'run-c1',
      activeBatchTaskIds: ['task-2', 'task-3'],
      completedCount: 2,
      totalCount: 5,
      leaseTtlMs: 30_000,
      workspaceRoot: tempRoot,
      nowMs: t0 + 20_000,
    })
    expect(renewed?.activeBatchTaskIds).toEqual(['task-2', 'task-3'])
    expect(renewed?.completedCount).toBe(2)

    // Active run owned by currentPid with fresh lease is NOT touched;
    // expired lease or different PID IS marked interrupted.
    const liveCheck = reconcileStaleQueueRuns(tempRoot, { nowMs: t0 + 25_000, currentPid: process.pid })
    expect(liveCheck.interruptedSessionIds).toEqual([])

    const crashedCheck = reconcileStaleQueueRuns(tempRoot, { nowMs: t0 + 25_000, currentPid: process.pid + 9999 })
    expect(crashedCheck.interruptedSessionIds).toEqual(['sess-crash'])

    const after = readQueueState('sess-crash', tempRoot)
    expect(after?.status).toBe('interrupted')
    expect(after?.activeBatchTaskIds).toEqual([])
    expect(after?.lastError).toContain('宿主进程已重启')

    // Cleanly completed session stays completed across reconcile
    markQueueRunFinished({
      sessionId: 'sess-done',
      runId: 'run-d1',
      status: 'completed',
      completedCount: 3,
      totalCount: 3,
      workspaceRoot: tempRoot,
      nowMs: t0,
    })
    const afterDone = reconcileStaleQueueRuns(tempRoot, { nowMs: t0 + 999_999, currentPid: process.pid + 1 })
    expect(afterDone.interruptedSessionIds).toEqual([])
    expect(readQueueState('sess-done', tempRoot)?.status).toBe('completed')
  })

  it('GET /api/sessions/[id]/runs returns ledger summary, budget, and resumable flag', async () => {
    vi.resetModules()
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', tempRoot)

    const sid = 'sess-runs-api'
    markQueueRunFinished({
      sessionId: sid,
      runId: 'run-p1',
      status: 'paused_deadline',
      completedCount: 9,
      totalCount: 10,
      lastError: '达到本轮执行时长上限，等待续跑',
      workspaceRoot: tempRoot,
    })
    appendTaskAttempt({
      version: 1,
      attemptId: 'att-api-1',
      runId: 'run-p1',
      sessionId: sid,
      taskId: 't-1',
      taskDescription: '实现规则引擎',
      agentName: '后端工程师',
      platform: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      attemptNumber: 1,
      startedAt: '2026-12-26T10:00:00.000Z',
      finishedAt: '2026-12-26T10:00:04.000Z',
      durationMs: 4000,
      outcome: 'completed',
      proofOk: true,
      usage: { inputTokens: 600, outputTokens: 200, costUsd: 0.003 },
    }, tempRoot)

    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: vi.fn(({ where }: { where: { id: string } }) =>
            where.id === sid ? Promise.resolve({ id: sid, phase: 'execution' }) : Promise.resolve(null),
          ),
        },
      },
    }))

    const { GET } = await import('@/app/api/sessions/[id]/runs/route')

    const notFound = await GET(new Request('http://localhost/api/sessions/missing/runs'), {
      params: Promise.resolve({ id: 'missing' }),
    })
    expect(notFound.status).toBe(404)

    const res = await GET(new Request(`http://localhost/api/sessions/${sid}/runs`), {
      params: Promise.resolve({ id: sid }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      sessionId: string
      resumable: boolean
      queueState: { status: string; completedCount: number; totalCount: number }
      summary: { totalAttempts: number; totalTokens: number }
      attempts: unknown[]
    }
    expect(body.sessionId).toBe(sid)
    expect(body.resumable).toBe(true)
    expect(body.queueState.status).toBe('paused_deadline')
    expect(body.summary.totalAttempts).toBe(1)
    expect(body.summary.totalTokens).toBe(800)
    expect(body.attempts).toHaveLength(1)
  })

  it('deduplicates platform/platform model prefixes and accounts for alignment stage without skewing execution pass rate (P1-2 & P2-1)', () => {
    const summary = summarizeSessionLedger([
      {
        version: 1,
        attemptId: 'att-align-1',
        runId: 'align-1',
        sessionId: 'sess-align',
        taskId: 'align-architect',
        stage: 'alignment',
        taskDescription: '架构师规划与计划编译',
        agentName: '架构师',
        platform: 'opencode',
        model: 'opencode/iceman-free',
        attemptNumber: 1,
        startedAt: '2026-12-31T10:00:00.000Z',
        finishedAt: '2026-12-31T10:01:00.000Z',
        durationMs: 60_000,
        outcome: 'proof_failed',
        proofOk: false,
        usage: { inputTokens: 2000, outputTokens: 500, costUsd: 0.01 },
      },
      {
        version: 1,
        attemptId: 'att-align-2',
        runId: 'align-1',
        sessionId: 'sess-align',
        taskId: 'align-architect',
        stage: 'alignment',
        taskDescription: '架构师修复 plan.json（第 1 次）',
        agentName: '架构师',
        platform: 'opencode',
        model: 'opencode/iceman-free',
        attemptNumber: 2,
        startedAt: '2026-12-31T10:01:00.000Z',
        finishedAt: '2026-12-31T10:01:30.000Z',
        durationMs: 30_000,
        outcome: 'completed',
        proofOk: true,
        usage: { inputTokens: 1000, outputTokens: 300, costUsd: 0.005 },
      },
      {
        version: 1,
        attemptId: 'att-exec-1',
        runId: 'run-1',
        sessionId: 'sess-align',
        taskId: 't-code',
        stage: 'execution',
        taskDescription: '实现核心模块',
        agentName: '后端工程师',
        platform: 'opencode',
        model: 'opencode/iceman-free',
        attemptNumber: 1,
        startedAt: '2026-12-31T10:02:00.000Z',
        finishedAt: '2026-12-31T10:03:00.000Z',
        durationMs: 60_000,
        outcome: 'completed',
        proofOk: true,
        usage: { inputTokens: 3000, outputTokens: 700, costUsd: 0.02 },
      },
    ])

    // Model key must NOT double-prefix as `opencode/opencode/iceman-free`.
    expect(Object.keys(summary.byModel)).toEqual(['opencode/iceman-free'])
    expect(summary.byModel['opencode/iceman-free'].totalTokens).toBe(7500)
    // Alignment duration/tokens/cost are counted in session totals & budget, while task stats stay pure.
    expect(summary.alignmentAttempts).toBe(2)
    expect(summary.alignmentDurationMs).toBe(90_000)
    expect(summary.alignmentTokens).toBe(3800)
    expect(summary.totalDurationMs).toBe(150_000)
    expect(summary.totalTokens).toBe(7500)
    expect(summary.totalCostUsd).toBe(0.035)
    expect(summary.uniqueTasks).toBe(1)
    expect(summary.firstTryPassTasks).toBe(1)
    expect(summary.failedAttempts).toBe(0)
  })
})
