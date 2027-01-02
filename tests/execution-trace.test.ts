import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * U14 Execution Trace & Core Edge-Case Invariants:
 * - Appends `start` trace when claiming a task
 * - Preserves `start` and appends `proof` + `success` + `review` when completed
 * - Appends `fail` trace on runtime failure and blocks dependent downstream tasks
 * - Respects session cancellation cleanly (no `done` transition)
 * - Falls back cleanly when `assignedAgentId` is null (matches available agent)
 */

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  cancelled: false,
  transitionCalls: [] as string[],
  executeTaskBatch: vi.fn(),
}))

vi.mock('@/lib/db', () => {
  const prismaMock = {
    session: {
      findUnique: async () => ({ id: 's1', projectDir: '/project', permissionMode: 'auto' }),
      updateMany: async () => ({ count: 1 }),
    },
    task: {
      findMany: async () => structuredClone([...state.rows.values()]),
      findUnique: async ({ where }: { where: { id: string } }) => structuredClone(state.rows.get(where.id) ?? null),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = state.rows.get(String(where.id))
        if (!row) return { count: 0 }
        if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
        Object.assign(row, data)
        return { count: 1 }
      },
      update: async () => ({ id: 's1' }),
    },
    message: { create: async () => ({}) },
    sessionMember: { updateMany: async () => ({ count: 0 }) },
    $transaction: async (arg: Promise<unknown>[] | ((tx: typeof prismaMock) => Promise<unknown>)) => (
      typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)
    ),
  }
  return { prisma: prismaMock }
})

vi.mock('@/lib/u14/workspace', () => ({
  ensureSessionWorkspace: async () => ({
    sessionId: 's1', root: '/ws', integration: '/ws/integration',
    tasksDir: '/ws/tasks', backupsDir: '/ws/backups',
    metaPath: '/ws/meta.json', manifestPath: '/ws/manifest.json', emptyHooksDir: '/ws/hooks',
  }),
  createTaskWorktree: async ({ taskId }: { taskId: string }) => {
    const wt = join(state.tempRoot, 'wt', taskId)
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, `${taskId}.md`), `# ${taskId}\n`, 'utf8')
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async ({ taskId }: { taskId: string }) => `sha-${taskId}`,
  getTaskDiff: async ({ taskId }: { taskId: string }) => ({ files: [`${taskId}.md`], diff: `+# ${taskId}` }),
  quarantineUndeclared: () => {},
  copySensitiveEvidence: () => {},
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async () => ({}),
  git: () => '',
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: (...args: unknown[]) => state.executeTaskBatch(...args),
}))
vi.mock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
vi.mock('@/lib/orchestrator/state-machine', () => ({
  transitionPhase: async (_sid: string, action: string) => {
    state.transitionCalls.push(action)
    return { ok: true }
  },
  MAX_CORRECTION_RETRIES: 3,
}))
vi.mock('@/lib/cancellation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/cancellation')>('@/lib/cancellation')
  return {
    ...actual,
    isSessionCancelled: () => state.cancelled,
  }
})

import { handleExecution } from '@/lib/services/execution'

const agents = [
  { id: 'a1', name: '前端工程师', systemPrompt: '', platform: 'claude-code', expertise: 'React', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

describe('U14 Execution Trace & Edge-Case Invariants', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-exec-trace-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    state.rows.clear()
    state.transitionCalls.length = 0
    state.cancelled = false
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('appends start, proof, success and review traces in order on completion', async () => {
    state.rows.set('t1', {
      id: 't1', description: 'task 1', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.executeTaskBatch.mockResolvedValueOnce({
      results: new Map([['t1', { result: 'done', sessionId: 'cli-1' }]]),
      preloadedIds: [],
      failedTaskIds: [],
      failedTaskReasons: {},
    })

    await handleExecution('test message', 's1', agents, vi.fn())

    const trace = JSON.parse(String(state.rows.get('t1')?.trace || '[]')) as Array<{ event: string; agent?: string; ts?: string }>
    expect(trace.map(e => e.event)).toEqual(['start', 'proof', 'success', 'review'])
    expect(trace[0].agent).toBe('前端工程师')
    expect(typeof trace[0].ts).toBe('string')
    expect(state.transitionCalls).toContain('done')
  })

  it('appends error trace on non-transient failure and prevents downstream dependent tasks from dispatching', async () => {
    state.rows.set('t1', {
      id: 't1', description: 'task 1', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.rows.set('t2', {
      id: 't2', description: 'downstream task', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '["t1"]', declaredFiles: '["t2.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.executeTaskBatch.mockResolvedValueOnce({
      results: new Map(),
      preloadedIds: [],
      failedTaskIds: ['t1'],
      failedTaskReasons: { t1: 'API authentication error 401' },
    })

    await handleExecution('test message', 's1', agents, vi.fn())

    expect(state.rows.get('t1')?.status).toBe('failed')
    // U14 keeps downstream dependents undispatched (pending) until upstream is fixed/redone
    expect(state.rows.get('t2')?.status).toBe('pending')
    expect(state.executeTaskBatch).toHaveBeenCalledTimes(1)
    const trace = JSON.parse(String(state.rows.get('t1')?.trace || '[]')) as Array<{ event: string; message?: string }>
    expect(trace.map(e => e.event)).toEqual(['start', 'error'])
    expect(trace[1].message).toContain('401')
    expect(state.transitionCalls).not.toContain('done')
  })

  it('revives a previously blocked downstream task once its upstream dependency completes', async () => {
    state.rows.set('t1', {
      id: 't1', description: 'upstream task', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.rows.set('t2', {
      id: 't2', description: 'blocked downstream task', status: 'blocked', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '["t1"]', declaredFiles: '["t2.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.executeTaskBatch
      .mockResolvedValueOnce({
        results: new Map([['t1', { result: 't1 ok', sessionId: 'cli-1' }]]),
        preloadedIds: [],
        failedTaskIds: [],
        failedTaskReasons: {},
      })
      .mockResolvedValueOnce({
        results: new Map([['t2', { result: 't2 ok', sessionId: 'cli-2' }]]),
        preloadedIds: [],
        failedTaskIds: [],
        failedTaskReasons: {},
      })

    await handleExecution('test message', 's1', agents, vi.fn())

    expect(state.rows.get('t1')?.status).toBe('completed')
    expect(state.rows.get('t2')?.status).toBe('completed')
    expect(state.transitionCalls).toContain('done')
  })

  it('stops cleanly without executing or transitioning to done when session is already cancelled', async () => {
    state.cancelled = true
    state.rows.set('t1', {
      id: 't1', description: 'task 1', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    const sendEvent = vi.fn()

    await handleExecution('test message', 's1', agents, sendEvent)

    expect(state.executeTaskBatch).not.toHaveBeenCalled()
    expect(state.transitionCalls).not.toContain('done')
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'done', content: '执行已停止' }))
  })
})
