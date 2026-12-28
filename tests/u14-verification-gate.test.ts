import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let tempRoot = ''
const rows = new Map<string, Record<string, unknown>>()
const transitionCalls: string[] = []
const events: Array<{ type?: string; content?: string }> = []
let batchResult = 'VERIFY_RESULT: FAIL'
let batchFailedIds: string[] = []

function task(id: string, description: string, declaredFiles: string, dependencies = '[]') {
  return {
    id,
    sessionId: 's1',
    description,
    status: 'pending',
    dependencies,
    declaredFiles,
    assignedAgentId: 'a1',
    cliSessionId: null,
    correctionCount: 0,
    trace: '[]',
    result: null,
    outputSchema: null,
  }
}

vi.mock('@/lib/db', () => {
  const prismaMock = {
    session: {
      findUnique: async () => ({ id: 's1', projectDir: '/project', permissionMode: 'auto' }),
    },
    task: {
      findMany: async () => structuredClone([...rows.values()]),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = rows.get(String(where.id))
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
      update: async () => ({ id: 's1' }),
    },
    message: { create: async () => ({}) },
    sessionMember: { updateMany: async () => ({ count: 0 }) },
    $transaction: async (arg: Promise<unknown>[] | ((tx: typeof prismaMock) => Promise<unknown>)) => {
      if (typeof arg === 'function') {
        const snapshot = structuredClone([...rows.entries()])
        try {
          return await arg(prismaMock)
        } catch (err) {
          rows.clear()
          for (const [k, v] of snapshot) rows.set(k, v)
          throw err
        }
      }
      return Promise.all(arg)
    },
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
    const wt = join(tempRoot, 'wt', taskId)
    mkdirSync(wt, { recursive: true })
    if (taskId === 'code') writeFileSync(join(wt, 'a.ts'), 'export const a = 1\n', 'utf8')
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async () => 'base',
  getTaskDiff: async ({ taskId }: { taskId: string }) => (
    taskId === 'verify-1' ? { files: [], diff: '' } : { files: ['a.ts'], diff: '+export const a = 1' }
  ),
  quarantineUndeclared: () => {},
  copySensitiveEvidence: () => {},
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async () => ({}),
  git: () => '',
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (tasks: Array<{ id: string }>) => ({
    results: new Map(tasks.map(t => [t.id, { result: t.id === 'verify-1' ? batchResult : 'done' }])),
    preloadedIds: [],
    failedTaskIds: batchFailedIds,
    failedTaskReasons: {},
  }),
}))
vi.mock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
vi.mock('@/lib/orchestrator/state-machine', () => ({
  transitionPhase: async (_sessionId: string, action: string) => {
    transitionCalls.push(action)
    return { ok: true }
  },
  MAX_CORRECTION_RETRIES: 3,
}))
vi.mock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))
vi.mock('@/lib/services/sensitive-paths', () => ({ pickSensitive: () => [] }))
vi.mock('@/lib/execution/audit', () => ({
  auditChangedFiles: () => ({ status: 'pass' }),
  normalizePath: (x: string) => x,
}))
vi.mock('@/lib/execution/quality-gates', () => ({
  runCompletionQualityGates: async () => ({
    schemaCheck: { valid: true },
    structured: { verdict: 'pass', signals: [] },
  }),
}))

import { handleExecutionU14 } from '../src/lib/execution/u14-pipeline'

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'u14-ver-gate-'))
  vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(tempRoot, 'workspaces'))
  rows.clear()
  rows.set('code', task('code', '创建代码文件', '["a.ts"]'))
  rows.set('verify-1', task('verify-1', '[系统验证任务] 验证产出物是否真实可用', '[]', '["code"]'))
  transitionCalls.length = 0
  events.length = 0
  batchResult = 'VERIFY_RESULT: FAIL'
  batchFailedIds = []
})

afterEach(() => {
  vi.unstubAllEnvs()
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
})

describe('U14 system verification completion gate', () => {
  it('marks the verification task failed and never transitions the session to done', async () => {
    await handleExecutionU14('', 's1', [], event => events.push(event))

    expect(rows.get('verify-1')?.status).toBe('failed')
    expect(transitionCalls).not.toContain('done')
    expect(events.some(e => e.type === 'error' && String(e.content).includes('系统验证未通过'))).toBe(true)
    expect(events.some(e => e.type === 'awaiting_user_input' && e.content === 'system_verification_failed')).toBe(true)
    expect(events.some(e => e.content === '所有任务已完成，请在任务卡中审查并接受改动')).toBe(false)

    const trace = JSON.parse(String(rows.get('verify-1')?.trace || '[]'))
    const verification = trace.find((entry: { event?: string }) => entry.event === 'verification')
    expect(verification).toMatchObject({
      verification: {
        status: 'fail',
        marker: 'VERIFY_RESULT: FAIL',
      },
    })
  })

  it('enters done when the verification result ends with PASS', async () => {
    batchResult = '检查完成\nVERIFY_RESULT: PASS'
    await handleExecutionU14('', 's1', [], event => events.push(event))

    expect(rows.get('verify-1')?.status).toBe('completed')
    expect(transitionCalls).toContain('done')
    expect(events.some(e => e.type === 'awaiting_user_input')).toBe(false)

    const trace = JSON.parse(String(rows.get('verify-1')?.trace || '[]'))
    const verification = trace.find((entry: { event?: string }) => entry.event === 'verification')
    expect(verification).toMatchObject({
      verification: {
        status: 'pass',
        marker: 'VERIFY_RESULT: PASS',
      },
    })
  })

  it('keeps a never-run verification task pending when upstream failed', async () => {
    batchFailedIds = ['code']
    await handleExecutionU14('', 's1', [], event => events.push(event))

    expect(rows.get('code')?.status).toBe('failed')
    expect(rows.get('verify-1')?.status).toBe('pending')
    expect(transitionCalls).not.toContain('done')
    expect(events.some(e => e.type === 'awaiting_user_input')).toBe(false)
    expect(events.some(e => e.type === 'error' && String(e.content).includes('系统验证未通过'))).toBe(false)

    const trace = JSON.parse(String(rows.get('verify-1')?.trace || '[]'))
    expect(trace.some((entry: { event?: string }) => entry.event === 'verification')).toBe(false)
    expect(trace.some((entry: { event?: string }) => entry.event === 'error')).toBe(false)
  })
})
