import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Legacy completion gate: flag-off must use the same VERIFY_RESULT contract as
 * U14. A verification result without the marker never reaches `done`.
 */

const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  transitions: [] as string[],
  events: [] as Array<{ type?: string; content?: string }>,
  verifyResult: 'VERIFY_RESULT: FAIL',
}))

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
  const prisma = {
    session: { findUnique: async () => ({ id: 's1', projectDir: '/project', permissionMode: 'auto' }) },
    task: {
      findMany: async () => structuredClone([...state.rows.values()]),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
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
      update: async () => ({ id: 's1' }),
    },
    message: { create: async () => ({}) },
    sessionMember: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
    $transaction: (opsOrFn: unknown) =>
      typeof opsOrFn === 'function'
        ? (opsOrFn as (tx: typeof prisma) => unknown)(prisma)
        : Promise.all(opsOrFn as Promise<unknown>[]),
  }
  return { prisma }
})

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (tasks: Array<{ id: string }>) => ({
    results: new Map(tasks.map(t => [
      t.id,
      { result: t.id === 'verify-1' ? state.verifyResult : 'done', sessionId: 'cli' },
    ])),
    preloadedIds: [],
    failedTaskIds: [],
    failedTaskReasons: {},
  }),
}))
vi.mock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
vi.mock('@/lib/orchestrator/state-machine', () => ({
  transitionPhase: async (_sessionId: string, action: string) => {
    state.transitions.push(action)
    return { ok: true }
  },
  MAX_CORRECTION_RETRIES: 3,
}))
vi.mock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))
vi.mock('@/lib/services/shadow-git', () => ({
  getGitSnapshotDetailed: () => ({ ok: true, evidence: new Set<string>() }),
  getChangedFiles: () => [],
  getGitSnapshot: () => new Set<string>(),
}))
vi.mock('@/lib/execution/audit', () => ({
  auditBatchChanges: () => ({
    status: 'pass',
    changedFiles: [],
    batchDeclared: [],
    batchUndeclared: [],
    sensitiveViolations: [],
  }),
  normalizePath: (x: string) => x,
}))
vi.mock('@/lib/execution/quality-gates', () => ({
  runCompletionQualityGates: async () => ({
    schemaCheck: { valid: true },
    structured: { verdict: 'pass', signals: [] },
  }),
}))

import { handleExecution } from '../src/lib/execution/pipeline'

beforeEach(() => {
  state.rows.clear()
  state.transitions.length = 0
  state.events.length = 0
  state.verifyResult = 'VERIFY_RESULT: FAIL'
  state.rows.set('code', task('code', '创建代码文件', '["a.ts"]'))
  state.rows.set('verify-1', task('verify-1', '[系统验证任务] 验证产出物是否真实可用', '[]', '["code"]'))
})

describe('legacy system verification completion gate', () => {
  it('does not enter done for an old natural-language conclusion without the marker', async () => {
    state.verifyResult = '单项检查通过。最终结论：验证通过。'
    await handleExecution('', 's1', [], event => state.events.push(event))

    expect(state.rows.get('verify-1')?.status).toBe('failed')
    expect(state.transitions).not.toContain('done')
    expect(state.events.some(e => e.type === 'awaiting_user_input' && e.content === 'system_verification_failed')).toBe(true)

    const trace = JSON.parse(String(state.rows.get('verify-1')?.trace || '[]'))
    expect(trace.find((entry: { event?: string }) => entry.event === 'verification')).toMatchObject({
      verification: { status: 'fail', reason: 'missing' },
    })
  })

  it('enters done when the final non-empty line is VERIFY_RESULT: PASS', async () => {
    state.verifyResult = '检查完成\nVERIFY_RESULT: PASS'
    await handleExecution('', 's1', [], event => state.events.push(event))

    expect(state.rows.get('verify-1')?.status).toBe('completed')
    expect(state.transitions).toContain('done')
    expect(state.events.some(e => e.type === 'awaiting_user_input')).toBe(false)

    const trace = JSON.parse(String(state.rows.get('verify-1')?.trace || '[]'))
    expect(trace.find((entry: { event?: string }) => entry.event === 'verification')).toMatchObject({
      verification: { status: 'pass', marker: 'VERIFY_RESULT: PASS' },
    })
  })
})
