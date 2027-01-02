// contract v1 §1.1: U14 task.result 持久化与跨批/重启传递回归测试
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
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
  transitionPhase: async () => ({ ok: true }),
  MAX_CORRECTION_RETRIES: 3,
}))
vi.mock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))

import { handleExecution } from '@/lib/services/execution'

const mockAgents = [
  { id: 'a1', name: 'agent1', systemPrompt: '', platform: 'claude-code', expertise: '', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

describe('contract v1 §1.1: U14 task.result 持久化与跨批传递', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-result-persist-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    state.rows.clear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('task 通过 Proof 后将非空 result 持久化写入 DB', async () => {
    state.rows.set('t1', {
      id: 't1', description: 'task 1', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.executeTaskBatch.mockResolvedValueOnce({
      results: new Map([['t1', { result: 'this is the actual task output', sessionId: 'cli-1' }]]),
      preloadedIds: [],
      failedTaskIds: [],
      failedTaskReasons: {},
    })

    await handleExecution('msg', 's1', mockAgents, vi.fn())

    expect(state.rows.get('t1')?.status).toBe('completed')
    expect(state.rows.get('t1')?.result).toBe('this is the actual task output')
  })

  it('重启恢复时从 DB 预载已完成上游的 result 并作为 priorResults 传给下游', async () => {
    state.rows.set('t1', {
      id: 't1', description: 'task 1', status: 'completed', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: 'cli-1', result: 'persisted result from previous run', outputSchema: null,
    })
    state.rows.set('t2', {
      id: 't2', description: 'task 2', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '["t1"]', declaredFiles: '["t2.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.executeTaskBatch.mockResolvedValueOnce({
      results: new Map([['t2', { result: 't2 output', sessionId: 'cli-2' }]]),
      preloadedIds: [],
      failedTaskIds: [],
      failedTaskReasons: {},
    })

    await handleExecution('msg', 's1', mockAgents, vi.fn())

    expect(state.executeTaskBatch).toHaveBeenCalledTimes(1)
    const priorResults = state.executeTaskBatch.mock.calls[0][5] as Map<string, string>
    expect(priorResults.get('t1')).toBe('persisted result from previous run')
    expect(state.rows.get('t2')?.status).toBe('completed')
    expect(state.rows.get('t2')?.result).toBe('t2 output')
  })

  it('跨批执行：batch 1 完成后，batch 2 下游能拿到 batch 1 产出的 result', async () => {
    state.rows.set('t1', {
      id: 't1', description: 'task 1', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '[]', declaredFiles: '["t1.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.rows.set('t2', {
      id: 't2', description: 'task 2', status: 'pending', assignedAgentId: 'a1',
      sessionId: 's1', dependencies: '["t1"]', declaredFiles: '["t2.md"]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.executeTaskBatch
      .mockResolvedValueOnce({
        results: new Map([['t1', { result: 'batch1 output', sessionId: 'cli-1' }]]),
        preloadedIds: [],
        failedTaskIds: [],
        failedTaskReasons: {},
      })
      .mockResolvedValueOnce({
        results: new Map([['t2', { result: 'batch2 output', sessionId: 'cli-2' }]]),
        preloadedIds: [],
        failedTaskIds: [],
        failedTaskReasons: {},
      })

    await handleExecution('msg', 's1', mockAgents, vi.fn())

    expect(state.executeTaskBatch).toHaveBeenCalledTimes(2)
    const batch2Prior = state.executeTaskBatch.mock.calls[1][5] as Map<string, string>
    expect(batch2Prior.get('t1')).toBe('batch1 output')
    expect(state.rows.get('t2')?.result).toBe('batch2 output')
  })
})
