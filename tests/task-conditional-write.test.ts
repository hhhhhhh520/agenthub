import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * §3.2 Task 批次状态前置条件写（U14 主管线回归守卫）：
 * - B1：pending→in_progress 必须带 where.status='pending'；count=0 时同步 DB 状态、打 warn、
 *       剔除出批且不调用 executeTaskBatch（避免双执行与空批死循环）。
 * - B2：in_progress→reviewing 与 reviewing→completed 必须带对应前置 status；count=0 时弃权，
 *       不覆盖 completed、不推进 done。
 * - B6：invalidateCliSession 带 expectedFrom 条件写，不匹配时不重置任务。
 */

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  updateManyCalls: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  failClaim: false,
  failEnterReviewing: false,
  failComplete: false,
  transitionCalls: [] as string[],
  executeTaskBatch: vi.fn(),
  findUnique: vi.fn(),
}))

vi.mock('@/lib/db', () => {
  const prismaMock = {
    session: {
      findUnique: async () => ({ id: 'sess-1', phase: 'execution', phaseStep: '', projectDir: '/project', permissionMode: 'auto' }),
      updateMany: async () => ({ count: 1 }),
    },
    task: {
      findMany: async () => structuredClone([...state.rows.values()]),
      findUnique: async (arg: { where: { id: string }; select?: Record<string, unknown> }) => state.findUnique(arg),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        state.updateManyCalls.push({ where: structuredClone(where), data: structuredClone(data) })
        if (state.failClaim && where.status === 'pending' && data.status === 'in_progress') {
          return { count: 0 }
        }
        if (state.failEnterReviewing && where.status === 'in_progress' && data.status === 'reviewing') {
          return { count: 0 }
        }
        if (state.failComplete && where.status === 'reviewing' && data.status === 'completed') {
          return { count: 0 }
        }
        const row = state.rows.get(String(where.id))
        if (!row) return { count: 0 }
        if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
        if (where.status && typeof where.status === 'object') {
          const cond = where.status as { in?: string[]; not?: string }
          if (cond.in && !cond.in.includes(String(row.status))) return { count: 0 }
          if (cond.not && row.status === cond.not) return { count: 0 }
        }
        Object.assign(row, data)
        return { count: 1 }
      },
      update: async () => ({ id: 'sess-1' }),
    },
    message: { create: async () => ({}) },
    sessionMember: { updateMany: async () => ({ count: 1 }) },
    $transaction: async (arg: Promise<unknown>[] | ((tx: typeof prismaMock) => Promise<unknown>)) => (
      typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)
    ),
  }
  return { prisma: prismaMock }
})

vi.mock('@/lib/u14/workspace', () => ({
  ensureSessionWorkspace: async () => ({
    sessionId: 'sess-1', root: '/ws', integration: '/ws/integration',
    tasksDir: '/ws/tasks', backupsDir: '/ws/backups',
    metaPath: '/ws/meta.json', manifestPath: '/ws/manifest.json', emptyHooksDir: '/ws/hooks',
  }),
  createTaskWorktree: async ({ taskId }: { taskId: string }) => {
    const wt = join(state.tempRoot, 'wt', taskId)
    mkdirSync(join(wt, 'src'), { recursive: true })
    writeFileSync(join(wt, 'src', 'page.tsx'), 'export const page = 1\n', 'utf8')
    return { sessionId: 'sess-1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async () => 'sha-1',
  getTaskDiff: async () => ({ files: ['src/page.tsx'], diff: '+export const page = 1' }),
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
  transitionPhase: async (_sessionId: string, action: string) => {
    state.transitionCalls.push(action)
    return { ok: true }
  },
  MAX_CORRECTION_RETRIES: 3,
}))
vi.mock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))

import { handleExecution, invalidateCliSession } from '@/lib/services/execution'

const AGENTS = [
  { id: 'a1', name: '前端工程师', systemPrompt: 'sp1', platform: 'claude-code', expertise: 'React', model: '', baseUrl: '', apiKey: 'key1', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

function seedTask(overrides: Record<string, unknown> = {}) {
  state.rows.set('task-1', {
    id: 'task-1',
    description: '实现前端页面',
    status: 'pending',
    assignedAgentId: 'a1',
    dependencies: '[]',
    declaredFiles: '["src/page.tsx"]',
    cliSessionId: null,
    correctionCount: 0,
    trace: '[]',
    result: null,
    outputSchema: null,
    sessionId: 'sess-1',
    ...overrides,
  })
}

describe('Task 批次状态条件写（U14 §3.2 B1/B2/B6）', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-cond-write-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    state.rows.clear()
    state.updateManyCalls.length = 0
    state.transitionCalls.length = 0
    state.failClaim = false
    state.failEnterReviewing = false
    state.failComplete = false
    state.findUnique.mockResolvedValue({ status: 'in_progress' })
    state.executeTaskBatch.mockResolvedValue({
      results: new Map([['task-1', { result: 'ok', sessionId: 'cli-1' }]]),
      preloadedIds: [],
      failedTaskIds: [],
      failedTaskReasons: {},
    })
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    vi.unstubAllEnvs()
    rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('B1 互斥闸门：pending→in_progress 条件写 count=0 时同步 DB 状态并跳过 executeTaskBatch', async () => {
    seedTask()
    state.failClaim = true
    state.findUnique.mockResolvedValue({ status: 'in_progress' })

    await handleExecution('test', 'sess-1', AGENTS, vi.fn())

    expect(state.executeTaskBatch).not.toHaveBeenCalled()
    expect(state.findUnique).toHaveBeenCalledWith({ where: { id: 'task-1' }, select: { status: true } })
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('task-1'))
    expect(state.transitionCalls).not.toContain('done')
  })

  it('B1+B2 正常路径：依次执行 pending→in_progress→reviewing→completed 条件写', async () => {
    seedTask()

    await handleExecution('test', 'sess-1', AGENTS, vi.fn())

    expect(state.executeTaskBatch).toHaveBeenCalledTimes(1)
    expect(state.updateManyCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ where: { id: 'task-1', status: 'pending' }, data: expect.objectContaining({ status: 'in_progress' }) }),
      expect.objectContaining({ where: { id: 'task-1', status: 'in_progress' }, data: expect.objectContaining({ status: 'reviewing' }) }),
      expect.objectContaining({ where: { id: 'task-1', status: 'reviewing' }, data: expect.objectContaining({ status: 'completed' }) }),
    ]))
    expect(state.rows.get('task-1')?.status).toBe('completed')
  })

  it('B2 reviewing 竞态失败（count=0）：弃权不写入 completed、不推进 done', async () => {
    seedTask()
    state.failEnterReviewing = true

    await handleExecution('test', 'sess-1', AGENTS, vi.fn())

    expect(state.rows.get('task-1')?.status).toBe('in_progress')
    expect(state.updateManyCalls.some(c => c.data.status === 'completed')).toBe(false)
    expect(state.transitionCalls).not.toContain('done')
  })

  it('B2 completed 竞态失败（count=0）：弃权不推进 done', async () => {
    seedTask()
    state.failComplete = true

    await handleExecution('test', 'sess-1', AGENTS, vi.fn())

    expect(state.rows.get('task-1')?.status).toBe('reviewing')
    expect(state.transitionCalls).not.toContain('done')
  })

  it('B6 invalidateCliSession：expectedFrom 不匹配时返回 applied=false 且不修改任务', async () => {
    seedTask({ status: 'completed', cliSessionId: 'cli-keep' })

    const res = await invalidateCliSession({
      taskId: 'task-1',
      sessionId: 'sess-1',
      agentId: 'a1',
      expectedFrom: 'failed',
      taskData: { status: 'pending' },
    })

    expect(res.applied).toBe(false)
    expect(state.rows.get('task-1')?.status).toBe('completed')
    expect(state.rows.get('task-1')?.cliSessionId).toBe('cli-keep')
  })
})
