import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * U14 quality-gate parity: correction resets the task, invalidates the CLI
 * session, deletes the old worktree, and rebuilds from accepted + dependency
 * closure. The shared gate helper is stubbed so this test focuses on the U14
 * correction transaction and retry limit.
 */

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  gateCalls: 0,
  correctionCalls: [] as string[],
  cleanupCalls: [] as string[],
  transitions: [] as string[],
  events: [] as Array<{ type?: string; content?: string }>,
  invalidations: [] as Array<Record<string, unknown>>,
  startTraces: [] as Array<Record<string, unknown>>,
  attemptDescriptions: [] as Array<{ id: string; description: string }>,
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
    cliSessionId: 'old-cli',
    correctionCount: 0,
    trace: '[]',
    result: null,
    outputSchema: null,
    workspacePath: null,
  }
}

vi.mock('@/lib/db', () => ({
  prisma: {
    session: {
      findUnique: async () => ({ id: 's1', projectDir: '/project', permissionMode: 'auto' }),
    },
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
        // Record start traces written by the claim step.
        if (typeof data.trace === 'string' && data.trace.includes('"event":"start"') && data.status === 'in_progress') {
          const entries = JSON.parse(data.trace)
          const last = entries[entries.length - 1]
          if (last?.event === 'start') state.startTraces.push(last)
        }
        Object.assign(row, data)
        return { count: 1 }
      },
      update: async () => ({ id: 's1' }),
    },
    message: { create: async () => ({}) },
  },
}))

vi.mock('@/lib/services/cli-session', () => ({
  invalidateCliSession: async ({ taskId, taskData }: { taskId: string; taskData: Record<string, unknown> }) => {
    const row = state.rows.get(taskId)
    if (!row) return { applied: false }
    if (row.status !== 'reviewing' && row.status !== 'completed') return { applied: false }
    state.invalidations.push(taskData)
    Object.assign(row, taskData, { cliSessionId: null })
    return { applied: true }
  },
}))

vi.mock('@/lib/u14/workspace', () => ({
  ensureSessionWorkspace: async () => ({
    sessionId: 's1', root: '/ws', integration: '/ws/integration',
    tasksDir: '/ws/tasks', backupsDir: '/ws/backups',
    metaPath: '/ws/meta.json', manifestPath: '/ws/manifest.json', emptyHooksDir: '/ws/hooks',
  }),
  createTaskWorktree: async ({ taskId }: { taskId: string }) => {
    const wt = join(state.tempRoot, 'wt', taskId)
    mkdirSync(wt, { recursive: true })
    if (taskId === 'code') writeFileSync(join(wt, 'a.ts'), 'export const a = 1\n', 'utf8')
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async () => 'base',
  getTaskDiff: async ({ taskId }: { taskId: string }) => (
    taskId === 'verify-1' ? { files: [], diff: '' } : { files: ['a.ts'], diff: 'diff --git a/a.ts b/a.ts' }
  ),
  quarantineUndeclared: () => {},
  copySensitiveEvidence: () => {},
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async ({ taskId }: { taskId: string }) => {
    state.cleanupCalls.push(taskId)
    return { directoryExists: false, registrationExists: false, branchExists: false }
  },
  git: () => '',
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (tasks: Array<{ id: string; description: string }>) => {
    for (const t of tasks) state.attemptDescriptions.push({ id: t.id, description: t.description })
    return {
      results: new Map(tasks.map(t => [
        t.id,
        { result: t.id === 'verify-1' ? '检查完成\nVERIFY_RESULT: PASS' : 'done', sessionId: 'new-cli' },
      ])),
      preloadedIds: [],
      failedTaskIds: [],
      failedTaskReasons: {},
    }
  },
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
vi.mock('@/lib/services/sensitive-paths', () => ({ pickSensitive: () => [] }))
vi.mock('@/lib/execution/audit', () => ({
  auditChangedFiles: () => ({ status: 'pass' }),
  normalizePath: (x: string) => x,
}))

vi.mock('@/lib/services/task-proof', async () => {
  const actual = await vi.importActual<typeof import('@/lib/services/task-proof')>('@/lib/services/task-proof')
  return {
    ...actual,
    verifyTaskProof: async (input: { contract: { taskId: string; contractHash?: string } }) => {
      if (input.contract.taskId === 'code') {
        state.gateCalls++
        if (state.gateCalls <= 3) {
          state.correctionCalls.push('code')
          return {
            ok: false,
            contractHash: 'hash',
            diffState: 'changed' as const,
            deliverables: [],
            commands: [{ command: `npm test #${state.gateCalls}`, cwd: '.', exitCode: state.gateCalls, durationMs: 10, required: true, outputSummary: `err-${state.gateCalls}` }],
            schema: 'ok' as const,
            audit: 'pass' as const,
            blockedReasons: [],
            failureReasons: [`gate-${state.gateCalls}`],
            verifiedAt: new Date().toISOString(),
          }
        }
      }
      return {
        ok: true,
        contractHash: 'hash',
        diffState: 'changed' as const,
        deliverables: [],
        commands: [],
        schema: 'ok' as const,
        audit: 'pass' as const,
        blockedReasons: [],
        failureReasons: [],
        verifiedAt: new Date().toISOString(),
      }
    },
  }
})

import { handleExecutionU14 } from '../src/lib/execution/u14-pipeline'

beforeEach(() => {
  state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-corr-retry-'))
  vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
  state.rows.clear()
  state.gateCalls = 0
  state.correctionCalls.length = 0
  state.cleanupCalls.length = 0
  state.transitions.length = 0
  state.events.length = 0
  state.invalidations.length = 0
  state.startTraces.length = 0
  state.attemptDescriptions.length = 0
  state.rows.set('code', task('code', '创建代码文件', '["a.ts"]'))
  state.rows.set('verify-1', task('verify-1', '[系统验证任务] 验证产出物是否真实可用', '[]', '["code"]'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  if (state.tempRoot) rmSync(state.tempRoot, { recursive: true, force: true })
})

describe('U14 correction retry transaction', () => {
  it('uses incremental Proof corrections, keeps worktree/session, injects notes, and stops at MAX_CORRECTION_RETRIES', async () => {
    await handleExecutionU14('', 's1', [], event => state.events.push(event))

    expect(state.correctionCalls).toEqual(['code', 'code', 'code'])
    // `code` keeps its worktree across incremental corrections; `verify-1` (not_applicable) RAII-cleans on completion.
    expect(state.cleanupCalls).toEqual(['verify-1'])
    expect(state.invalidations).toEqual([])
    const codeAttempts = state.attemptDescriptions.filter(a => a.id === 'code')
    expect(codeAttempts).toHaveLength(4)
    expect(codeAttempts[0].description).not.toContain('[上次问题]')
    expect(codeAttempts[1].description).toContain('[增量修复]')
    expect(codeAttempts[1].description).toContain('gate-1')
    expect(codeAttempts[2].description).toContain('gate-2')
    expect(codeAttempts[3].description).toContain('gate-3')
    const codeTrace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    const corrections = codeTrace.filter((e: { event?: string }) => e.event === 'correction')
    expect(corrections).toHaveLength(3)
    for (const c of corrections) expect(c.mode).toBe('incremental')

    expect(state.rows.get('code')?.status).toBe('completed')
    expect(state.rows.get('code')?.correctionCount).toBe(0)
    expect(state.rows.get('verify-1')?.status).toBe('completed')
    expect(state.transitions).toContain('done')

    // start is present on every attempt, including retries.
    expect(state.startTraces.filter(t => t.agent === undefined).length).toBeGreaterThanOrEqual(5)

    const verifyTrace = JSON.parse(String(state.rows.get('verify-1')?.trace || '[]'))
    expect(verifyTrace.some((entry: { event?: string }) => entry.event === 'verification')).toBe(true)
    expect(state.events.some(e => e.type === 'awaiting_user_input')).toBe(false)
  })
})
