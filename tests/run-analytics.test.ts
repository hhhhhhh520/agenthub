import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendTaskAttempt,
  listLedgerSessionIds,
  type TaskAttemptRecord,
} from '@/lib/contracts/run-ledger'
import {
  aggregateRunAnalytics,
  classifyFailureReason,
} from '@/lib/contracts/run-analytics'
import { markQueueRunStarted } from '@/lib/contracts/execution-queue'

const mockSessionCount = vi.fn()
const mockSessionFindMany = vi.fn()

vi.mock('@/lib/db', () => ({
  prisma: {
    session: {
      count: (...args: unknown[]) => mockSessionCount(...args),
      findMany: (...args: unknown[]) => mockSessionFindMany(...args),
    },
  },
}))

vi.mock('@/lib/services/session-runner', () => ({
  isSessionRunning: () => false,
}))

vi.mock('@/lib/session-lock', () => ({
  isSessionLocked: () => false,
}))

function makeAttempt(overrides: Partial<TaskAttemptRecord> = {}): TaskAttemptRecord {
  return {
    version: 1,
    attemptId: `att-${Math.random().toString(36).slice(2, 8)}`,
    runId: 'run-1',
    sessionId: 'sess-a',
    taskId: 'task-1',
    taskDescription: '实现后端接口',
    agentName: '后端工程师',
    platform: 'opencode',
    model: 'deepseek-v4.1-flash',
    attemptNumber: 1,
    startedAt: '2026-12-28T01:00:00.000Z',
    finishedAt: '2026-12-28T01:02:00.000Z',
    durationMs: 120_000,
    outcome: 'completed',
    resultChannel: 'mcp',
    proofOk: true,
    usage: {
      inputTokens: 10_000,
      outputTokens: 2_000,
      cachedReadTokens: 80_000,
      totalTokens: 92_000,
      costUsd: 0.015,
    },
    ...overrides,
  }
}

describe('run-analytics pure aggregation & failure classification', () => {
  it('classifies failure outcomes and fingerprints into human-readable categories', () => {
    expect(classifyFailureReason('proof_failed', 'cmd:pytest:exit=1')).toEqual({
      key: 'test_failed',
      label: '单元测试未通过',
    })
    expect(classifyFailureReason('proof_failed', 'cmd:eslint:exit=1')).toEqual({
      key: 'lint_failed',
      label: '代码规范检查未通过',
    })
    expect(classifyFailureReason('proof_failed', 'cmd:tsc:exit=2')).toEqual({
      key: 'typecheck_failed',
      label: '类型检查未通过',
    })
    expect(classifyFailureReason('proof_failed', 'cmd:vite build:exit=1')).toEqual({
      key: 'build_failed',
      label: '项目构建失败',
    })
    expect(classifyFailureReason('proof_failed', 'deliverable:missing:src/a.ts')).toEqual({
      key: 'missing_deliverable',
      label: '缺少约定交付文件',
    })
    expect(classifyFailureReason('blocked_upstream')).toEqual({
      key: 'blocked_upstream',
      label: '上游任务或接口阻塞',
    })
    expect(classifyFailureReason('sensitive_violation')).toEqual({
      key: 'sensitive_violation',
      label: '触碰敏感路径被拦截',
    })
    expect(classifyFailureReason('runtime_failed', 'acp_idle_timeout')).toEqual({
      key: 'runtime_timeout',
      label: '执行超时或无响应',
    })
  })

  it('aggregates overview, per-model efficiency, failure reasons, and recent sessions without cross-session task collisions', () => {
    const report = aggregateRunAnalytics(
      [
        {
          sessionId: 'sess-1',
          title: '老库改造',
          exists: true,
          phase: 'done',
          projectDir: 'D:\\work\\interview',
          attempts: [
            makeAttempt({
              sessionId: 'sess-1',
              taskId: 't1',
              platform: 'opencode',
              model: 'deepseek-v4.1-flash',
              durationMs: 60_000,
              outcome: 'completed',
              finishedAt: '2026-12-28T01:01:00.000Z',
            }),
            makeAttempt({
              sessionId: 'sess-1',
              taskId: 't2',
              platform: 'opencode',
              model: 'deepseek-v4.1-flash',
              attemptNumber: 1,
              durationMs: 40_000,
              outcome: 'proof_failed',
              proofOk: false,
              failureFingerprint: 'cmd:pytest:exit=1',
              finishedAt: '2026-12-28T01:02:00.000Z',
            }),
            makeAttempt({
              sessionId: 'sess-1',
              taskId: 't2',
              platform: 'opencode',
              model: 'deepseek-v4.1-flash',
              attemptNumber: 2,
              durationMs: 50_000,
              outcome: 'completed',
              proofOk: true,
              finishedAt: '2026-12-28T01:03:00.000Z',
            }),
          ],
        },
        {
          sessionId: 'sess-2',
          title: '',
          exists: false,
          attempts: [
            // Same taskId 't1' in a different session must be counted as a distinct task
            makeAttempt({
              sessionId: 'sess-2',
              taskId: 't1',
              platform: 'claude-code',
              model: 'claude-sonnet-4',
              durationMs: 90_000,
              outcome: 'completed',
              usage: { inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000, costUsd: 0.03 },
              finishedAt: '2026-12-28T02:00:00.000Z',
            }),
          ],
        },
      ],
      5,
    )

    expect(report.overview.totalSessions).toBe(5)
    expect(report.overview.activeRunSessions).toBe(2)
    expect(report.overview.uniqueTasks).toBe(3)
    expect(report.overview.firstTryPassTasks).toBe(2)
    expect(report.overview.firstTryPassRate).toBeCloseTo(2 / 3, 3)
    expect(report.overview.totalAttempts).toBe(4)
    expect(report.overview.completedAttempts).toBe(3)
    expect(report.overview.failedAttempts).toBe(1)
    expect(report.overview.totalDurationMs).toBe(240_000)
    // 3 attempts * 12,000 uncached + 1 attempt * 6,000 uncached
    expect(report.overview.totalUncachedTokens).toBe(42_000)
    expect(report.overview.totalCachedReadTokens).toBe(240_000)
    expect(report.overview.totalCostUsd).toBeCloseTo(0.075, 5)

    expect(report.models).toHaveLength(2)
    expect(report.models[0].modelKey).toBe('opencode/deepseek-v4.1-flash')
    expect(report.models[0].attempts).toBe(3)
    expect(report.models[0].avgDurationMs).toBe(50_000)
    expect(report.models[0].firstTryPassRate).toBe(0.5)
    expect(report.models[1].modelKey).toBe('claude-code/claude-sonnet-4')
    expect(report.models[1].firstTryPassRate).toBe(1)

    expect(report.failureReasons).toHaveLength(1)
    expect(report.failureReasons[0]).toMatchObject({
      key: 'test_failed',
      label: '单元测试未通过',
      count: 1,
      sampleFingerprint: 'cmd:pytest:exit=1',
    })

    // Sorted by lastFinishedAt descending
    expect(report.recentSessions.map(s => s.sessionId)).toEqual(['sess-2', 'sess-1'])
    expect(report.recentSessions[0].exists).toBe(false)
    expect(report.recentSessions[0].title).toBe('已归档或已删除会话')
    expect(report.recentSessions[1].title).toBe('老库改造')
  })
})

describe('listLedgerSessionIds & GET /api/analytics/runs', () => {
  let tmpRoot: string
  let prevRoot: string | undefined

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'agenthub-run-analytics-'))
    prevRoot = process.env.AGENTHUB_WORKSPACE_ROOT
    process.env.AGENTHUB_WORKSPACE_ROOT = tmpRoot
    mockSessionCount.mockReset()
    mockSessionFindMany.mockReset()
  })

  afterEach(() => {
    if (prevRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
    else process.env.AGENTHUB_WORKSPACE_ROOT = prevRoot
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('lists only safe session directories that contain attempts.jsonl', () => {
    appendTaskAttempt(makeAttempt({ sessionId: 'sess-valid-1' }), tmpRoot)
    // Empty dir without attempts.jsonl must be ignored
    mkdirSync(join(tmpRoot, 'runs', 'empty-dir'), { recursive: true })
    // Loose file must be ignored
    writeFileSync(join(tmpRoot, 'runs', 'stray.txt'), 'hi', 'utf8')
    // Unsafe name with spaces must be ignored
    mkdirSync(join(tmpRoot, 'runs', 'bad name'), { recursive: true })
    writeFileSync(join(tmpRoot, 'runs', 'bad name', 'attempts.jsonl'), '{}\n', 'utf8')

    expect(listLedgerSessionIds(tmpRoot)).toEqual(['sess-valid-1'])
  })

  it('serves aggregated cross-session run metrics and resumable state via GET /api/analytics/runs', async () => {
    appendTaskAttempt(
      makeAttempt({
        sessionId: 'sess-live',
        taskId: 't-api',
        outcome: 'completed',
        finishedAt: '2026-12-28T03:00:00.000Z',
      }),
      tmpRoot,
    )
    // Simulate a running queue whose process died (isSessionRunning=false => interrupted => resumable)
    markQueueRunStarted({
      sessionId: 'sess-live',
      runId: 'run-1',
      completedCount: 1,
      totalCount: 2,
      workspaceRoot: tmpRoot,
    })

    mockSessionCount.mockResolvedValue(3)
    mockSessionFindMany.mockResolvedValue([
      { id: 'sess-live', title: '选机助手全栈', phase: 'execution', projectDir: 'D:\\demo\\phone' },
    ])

    const { GET } = await import('@/app/api/analytics/runs/route')
    const res = await GET()
    expect(res.status).toBe(200)
    const json = await res.json()

    expect(json.overview.activeRunSessions).toBe(1)
    expect(json.overview.totalSessions).toBe(3)
    expect(json.overview.firstTryPassRate).toBe(1)
    expect(json.recentSessions).toHaveLength(1)
    expect(json.recentSessions[0]).toMatchObject({
      sessionId: 'sess-live',
      title: '选机助手全栈',
      exists: true,
      queueStatus: 'interrupted',
      resumable: true,
    })
  })

  it('deduplicates platform/platform model keys and excludes alignment retries from execution first-try pass rate (P1-2 & P2-1)', () => {
    const report = aggregateRunAnalytics([
      {
        sessionId: 'sess-p21',
        title: 'Monorepo 改造',
        exists: true,
        phase: 'done',
        projectDir: 'D:\\demo\\mono',
        attempts: [
          makeAttempt({
            sessionId: 'sess-p21',
            taskId: 'align-architect',
            stage: 'alignment',
            platform: 'opencode',
            model: 'opencode/iceman-free',
            durationMs: 45_000,
            outcome: 'proof_failed',
            usage: { inputTokens: 2000, outputTokens: 500, totalTokens: 2500, costUsd: 0.01 },
          }),
          makeAttempt({
            sessionId: 'sess-p21',
            taskId: 't-1',
            stage: 'execution',
            platform: 'opencode',
            model: 'opencode/iceman-free',
            durationMs: 60_000,
            outcome: 'completed',
            usage: { inputTokens: 4000, outputTokens: 1000, totalTokens: 5000, costUsd: 0.02 },
          }),
        ],
      },
    ], 1)

    expect(report.models).toHaveLength(1)
    expect(report.models[0].modelKey).toBe('opencode/iceman-free')
    expect(report.models[0].totalTokens).toBe(7500)
    expect(report.overview.totalTokens).toBe(7500)
    expect(report.overview.totalDurationMs).toBe(105_000)
    expect(report.overview.uniqueTasks).toBe(1)
    expect(report.overview.firstTryPassTasks).toBe(1)
    expect(report.overview.firstTryPassRate).toBe(1)
    expect(report.failureReasons).toEqual([])
  })
})

describe('UI de-AI-slop & icon hygiene guards', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

  it('keeps /analytics focused on developer run metrics and moves diagnostics to /analytics/diagnostics', () => {
    const main = read('src/app/(dashboard)/analytics/page.tsx')
    expect(main).toContain('/api/analytics/runs')
    expect(main).toContain('/analytics/diagnostics')
    expect(main).not.toContain('Conformance')
    expect(main).not.toContain('Directly-Follows')
    expect(main).not.toContain('A 的核心信号')
    expect(main).not.toContain('CAS 拒绝回执')

    const diag = read('src/app/(dashboard)/analytics/diagnostics/page.tsx')
    expect(diag).toContain('/api/analytics/process')
    expect(diag).not.toContain('A 的核心信号')
    expect(diag).not.toContain('AgentFlow 流程挖掘')
  })

  it('replaces raw status emojis in TaskCard with unified Lucide icons', () => {
    const card = read('src/components/task-card.tsx')
    expect(card).toContain('TaskStatusIcon')
    expect(card).not.toContain("'⬜'")
    expect(card).not.toContain("'🔄'")
    expect(card).not.toContain("'✅'")
  })

  it('removes blocking LLM recommendation from CreateGroupDialog and deduplicates /projects in AppSidebar', () => {
    const dialog = read('src/components/create-group-dialog.tsx')
    expect(dialog).not.toContain('/api/sessions/recommend-agents')
    expect(dialog).toContain('DEFAULT_CORE_ROLE_NAMES')

    const sidebar = read('src/components-v2/app-sidebar.tsx')
    expect(sidebar).not.toContain('href: "/projects"')
  })
})
