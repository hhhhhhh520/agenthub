import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSessionCancel, requestSessionCancel } from '@/lib/cancellation'

/**
 * Stage 2 (P1-3): Event-driven U14 concurrency pool regression tests.
 *
 * Uses deterministic deferred gates (zero wall-clock flakiness) so that any
 * regression back to a whole-batch lockstep barrier deadlocks or fails cleanly:
 * 1. Fast task completes & dispatches its downstream BEFORE slow sibling finishes.
 * 2. Fast task failing Proof enters incremental retry immediately BEFORE slow sibling finishes.
 * 3. Dynamic slot refills strictly honor AGENTHUB_MAX_PARALLEL_TASKS.
 * 4. An unexpected throw in one task slot fails only that task while healthy siblings complete.
 */

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  transitionCalls: [] as string[],
  executeImpl: null as null | ((tasks: Array<{ id: string; description: string }>) => Promise<{
    results: Map<string, { result: string; sessionId?: string }>
    preloadedIds: string[]
    failedTaskIds: string[]
    failedTaskReasons: Record<string, string>
  }>),
  skipInitialWriteFor: new Set<string>(),
  cancelOnReviewingFor: new Set<string>(),
}))

function makeTask(
  id: string,
  description: string,
  declaredFiles: string[],
  dependencies: string[] = [],
) {
  return {
    id,
    sessionId: 's-pool',
    description,
    status: 'pending',
    dependencies: JSON.stringify(dependencies),
    declaredFiles: JSON.stringify(declaredFiles),
    assignedAgentId: 'a1',
    cliSessionId: null,
    correctionCount: 0,
    trace: '[]',
    result: null,
    outputSchema: null,
    workspacePath: null,
  }
}

vi.mock('@/lib/db', () => {
  const prismaMock = {
    session: {
      findUnique: async () => ({ id: 's-pool', projectDir: '/project', permissionMode: 'auto' }),
      updateMany: async () => ({ count: 1 }),
    },
    task: {
      findMany: async () => structuredClone([...state.rows.values()]),
      findUnique: async ({ where }: { where: { id: string } }) => structuredClone(state.rows.get(where.id) ?? null),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = state.rows.get(String(where.id))
        if (!row) return { count: 0 }
        const cond = where.status as string | { in?: string[] } | undefined
        if (typeof cond === 'string' && row.status !== cond) return { count: 0 }
        if (cond && typeof cond === 'object' && Array.isArray(cond.in) && !cond.in.includes(String(row.status))) {
          return { count: 0 }
        }
        Object.assign(row, data)
        if (data.status === 'reviewing' && state.cancelOnReviewingFor.has(String(where.id))) {
          requestSessionCancel('s-pool')
        }
        return { count: 1 }
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = state.rows.get(where.id)
        if (row) Object.assign(row, data)
        return row ?? { id: where.id }
      },
    },
    message: { create: async () => ({}) },
    sessionMember: { updateMany: async () => ({ count: 0 }) },
  }
  return { prisma: prismaMock }
})

vi.mock('@/lib/u14/workspace', () => ({
  ensureSessionWorkspace: async () => ({
    sessionId: 's-pool', root: '/ws', integration: '/ws/integration',
    tasksDir: join(state.tempRoot, 'tasks'), backupsDir: '/ws/backups',
    metaPath: '/ws/meta.json', manifestPath: '/ws/manifest.json', emptyHooksDir: '/ws/hooks',
  }),
  createTaskWorktree: async ({ taskId }: { taskId: string }) => {
    const wt = join(state.tempRoot, 'tasks', taskId)
    mkdirSync(wt, { recursive: true })
    if (!state.skipInitialWriteFor.has(taskId)) {
      writeFileSync(join(wt, `${taskId}.md`), `# ${taskId}\n`, 'utf8')
    }
    return { sessionId: 's-pool', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async ({ taskId }: { taskId: string }) => `sha-${taskId}`,
  getTaskDiff: async ({ taskId }: { taskId: string }) => {
    if (state.skipInitialWriteFor.has(taskId)) return { files: [], diff: '' }
    return { files: [`${taskId}.md`], diff: `+# ${taskId}` }
  },
  quarantineUndeclared: () => {},
  copySensitiveEvidence: () => {},
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async () => ({}),
  git: () => '',
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (tasks: Array<{ id: string; description: string }>) => {
    if (!state.executeImpl) throw new Error('executeImpl not configured')
    return state.executeImpl(tasks)
  },
}))
vi.mock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
vi.mock('@/lib/orchestrator/state-machine', () => ({
  transitionPhase: async (_sid: string, action: string) => {
    state.transitionCalls.push(action)
    return { ok: true }
  },
  MAX_CORRECTION_RETRIES: 3,
}))

import { handleExecutionU14 } from '@/lib/execution/u14-pipeline'

const agents = [
  { id: 'a1', name: '全栈工程师', systemPrompt: '', platform: 'opencode', expertise: 'TS', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

describe('U14 event-driven concurrent pool (P1-3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-pool-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    vi.stubEnv('AGENTHUB_MAX_PARALLEL_TASKS', '2')
    state.rows.clear()
    state.transitionCalls.length = 0
    state.skipInitialWriteFor.clear()
    state.executeImpl = null
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('completes a fast task and starts its downstream BEFORE a slow sibling finishes (no lockstep barrier)', async () => {
    state.rows.set('t-fast', makeTask('t-fast', 'fast frontend', ['t-fast.md']))
    state.rows.set('t-slow', makeTask('t-slow', 'slow backend', ['t-slow.md']))
    state.rows.set('t-down', makeTask('t-down', 'downstream of fast', ['t-down.md'], ['t-fast']))

    let releaseSlow!: () => void
    const slowGate = new Promise<void>(r => { releaseSlow = r })
    let slowFinished = false
    let downStartedWhileSlowRunning = false

    state.executeImpl = async (tasks) => {
      const t = tasks[0]
      if (t.id === 't-slow') {
        await slowGate
        slowFinished = true
        return { results: new Map([['t-slow', { result: 'slow ok', sessionId: 'c-slow' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
      }
      if (t.id === 't-fast') {
        return { results: new Map([['t-fast', { result: 'fast ok', sessionId: 'c-fast' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
      }
      if (t.id === 't-down') {
        downStartedWhileSlowRunning = !slowFinished
        releaseSlow()
        return { results: new Map([['t-down', { result: 'down ok', sessionId: 'c-down' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
      }
      throw new Error(`unexpected task ${t.id}`)
    }

    await handleExecutionU14('go', 's-pool', agents, vi.fn())

    expect(downStartedWhileSlowRunning).toBe(true)
    expect(state.rows.get('t-fast')?.status).toBe('completed')
    expect(state.rows.get('t-down')?.status).toBe('completed')
    expect(state.rows.get('t-slow')?.status).toBe('completed')
    expect(state.transitionCalls).toContain('done')
  }, 10_000)

  it('starts incremental correction retry for a fast failing task immediately BEFORE slow sibling finishes', async () => {
    state.rows.set('t-fast', makeTask('t-fast', 'fast task needing 1 retry', ['t-fast.md']))
    state.rows.set('t-slow', makeTask('t-slow', 'slow sibling', ['t-slow.md']))
    // First attempt of t-fast misses its deliverable -> fails Proof -> retries immediately
    state.skipInitialWriteFor.add('t-fast')

    let releaseSlow!: () => void
    const slowGate = new Promise<void>(r => { releaseSlow = r })
    let slowFinished = false
    let fastAttempts = 0
    let retryStartedWhileSlowRunning = false

    state.executeImpl = async (tasks) => {
      const t = tasks[0]
      if (t.id === 't-slow') {
        await slowGate
        slowFinished = true
        return { results: new Map([['t-slow', { result: 'slow ok', sessionId: 'c-slow' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
      }
      if (t.id === 't-fast') {
        fastAttempts++
        if (fastAttempts === 2) {
          retryStartedWhileSlowRunning = !slowFinished
          // Write missing deliverable on attempt #2 and release slow sibling
          state.skipInitialWriteFor.delete('t-fast')
          const wt = join(state.tempRoot, 'tasks', 't-fast')
          mkdirSync(wt, { recursive: true })
          writeFileSync(join(wt, 't-fast.md'), '# fixed\n', 'utf8')
          releaseSlow()
        }
        return { results: new Map([['t-fast', { result: `attempt ${fastAttempts}`, sessionId: 'c-fast' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
      }
      throw new Error(`unexpected task ${t.id}`)
    }

    await handleExecutionU14('go', 's-pool', agents, vi.fn())

    expect(fastAttempts).toBe(2)
    expect(retryStartedWhileSlowRunning).toBe(true)
    expect(state.rows.get('t-fast')?.status).toBe('completed')
    expect(state.rows.get('t-slow')?.status).toBe('completed')
    expect(state.transitionCalls).toContain('done')
  }, 10_000)

  it('strictly caps concurrent in-flight tasks to AGENTHUB_MAX_PARALLEL_TASKS across dynamic refills', async () => {
    vi.stubEnv('AGENTHUB_MAX_PARALLEL_TASKS', '2')
    for (let i = 1; i <= 5; i++) {
      state.rows.set(`t-${i}`, makeTask(`t-${i}`, `task ${i}`, [`t-${i}.md`]))
    }

    let inFlight = 0
    let maxObserved = 0
    state.executeImpl = async (tasks) => {
      const t = tasks[0]
      inFlight++
      maxObserved = Math.max(maxObserved, inFlight)
      await new Promise(r => setTimeout(r, 20))
      inFlight--
      return { results: new Map([[t.id, { result: `ok ${t.id}`, sessionId: `c-${t.id}` }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
    }

    await handleExecutionU14('go', 's-pool', agents, vi.fn())

    expect(maxObserved).toBe(2)
    for (let i = 1; i <= 5; i++) {
      expect(state.rows.get(`t-${i}`)?.status).toBe('completed')
    }
    expect(state.transitionCalls).toContain('done')
  })

  it('isolates an unexpected throw in one slot so healthy concurrent sibling still completes', async () => {
    state.rows.set('t-boom', makeTask('t-boom', 'throws unexpectedly', ['t-boom.md']))
    state.rows.set('t-ok', makeTask('t-ok', 'healthy sibling', ['t-ok.md']))

    state.executeImpl = async (tasks) => {
      const t = tasks[0]
      if (t.id === 't-boom') {
        throw new Error('simulated adapter crash')
      }
      await new Promise(r => setTimeout(r, 30))
      return { results: new Map([['t-ok', { result: 'healthy ok', sessionId: 'c-ok' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
    }

    await handleExecutionU14('go', 's-pool', agents, vi.fn())

    expect(state.rows.get('t-boom')?.status).toBe('failed')
    expect(state.rows.get('t-ok')?.status).toBe('completed')
    expect(state.transitionCalls).not.toContain('done')
  })

  it('P0-5: cancelling while a settled task is in reviewing resets it to pending instead of bricking it', async () => {
    state.rows.set('t-rev', makeTask('t-rev', 'cancelled mid-review', ['t-rev.md']))
    state.cancelOnReviewingFor.add('t-rev')

    state.executeImpl = async (tasks) => {
      const t = tasks[0]
      return { results: new Map([[t.id, { result: 'done', sessionId: 'c-rev' }]]), preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
    }

    try {
      await handleExecutionU14('go', 's-pool', agents, vi.fn())
      expect(state.rows.get('t-rev')?.status).toBe('pending')
      expect(state.rows.get('t-rev')?.workspacePath).toBeNull()
    } finally {
      state.cancelOnReviewingFor.clear()
      clearSessionCancel('s-pool')
    }
  })
})
