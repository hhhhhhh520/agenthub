import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Verification-failure → upstream correction → verification rerun → PASS.
 *
 * This is the cross-file contract acceptance scenario:
 * 1. code task completes
 * 2. verification runs and returns VERIFY_RESULT: FAIL
 * 3. the code task is reset with the verification note
 * 4. verification waits, then runs again and returns PASS
 * 5. only then does the session enter done
 */

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  codeRuns: 0,
  verifyRuns: 0,
  attemptDescriptions: [] as Array<{ id: string; description: string }>,
  transitions: [] as string[],
  events: [] as Array<{ type?: string; content?: string }>,
  cleanupCalls: [] as string[],
  multiStackMode: false,
  multiStackReport: '',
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
        Object.assign(row, data)
        return { count: 1 }
      },
      update: async () => ({ id: 's1' }),
    },
    message: { create: async () => ({}) },
  },
}))

vi.mock('@/lib/services/cli-session', () => ({
  invalidateCliSession: async ({
    taskId,
    expectedFrom,
    taskData,
  }: {
    taskId: string
    expectedFrom?: string | string[]
    taskData: Record<string, unknown>
  }) => {
    const row = state.rows.get(taskId)
    if (!row) return { applied: false }
    const expected = expectedFrom
      ? (Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom])
      : null
    if (expected && !expected.includes(String(row.status))) return { applied: false }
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
    const row = state.rows.get(taskId)
    const declared = JSON.parse(String(row?.declaredFiles || '[]')) as string[]
    for (const rel of declared) {
      const abs = join(wt, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, `// generated for ${taskId}\n`, 'utf8')
    }
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async () => 'base',
  getTaskDiff: async ({ taskId }: { taskId: string }) => {
    const row = state.rows.get(taskId)
    const declared = JSON.parse(String(row?.declaredFiles || '[]')) as string[]
    if (declared.length === 0) return { files: [], diff: '' }
    return { files: declared, diff: `diff --git a/${declared[0]} b/${declared[0]}` }
  },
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
    const results = new Map<string, { result: string; sessionId?: string }>()
    for (const t of tasks) {
      state.attemptDescriptions.push({ id: t.id, description: t.description })
      if (t.id === 'verify-1') {
        state.verifyRuns += 1
        results.set(t.id, {
          result: state.verifyRuns === 1
            ? (state.multiStackMode
              ? state.multiStackReport
              : 'app.js uses task-add but index.html uses add-task-btn\nVERIFY_RESULT: FAIL')
            : 'all checks passed\nVERIFY_RESULT: PASS',
          sessionId: 'cli-verify',
        })
      } else {
        if (t.id === 'code') state.codeRuns += 1
        results.set(t.id, { result: `output for ${t.id}`, sessionId: `cli-${t.id}` })
      }
    }
    return { results, preloadedIds: [], failedTaskIds: [], failedTaskReasons: {} }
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
vi.mock('@/lib/execution/quality-gates', () => ({
  runCompletionQualityGates: async () => ({
    schemaCheck: { valid: true },
    structured: { verdict: 'pass', signals: [] },
  }),
}))

import { handleExecutionU14 } from '../src/lib/execution/u14-pipeline'

beforeEach(() => {
  state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-ver-corr-'))
  vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
  state.rows.clear()
  state.codeRuns = 0
  state.verifyRuns = 0
  state.attemptDescriptions.length = 0
  state.transitions.length = 0
  state.events.length = 0
  state.cleanupCalls.length = 0
  state.multiStackMode = false
  state.multiStackReport = ''
  state.rows.set('code', task('code', '创建代码文件', '["a.ts"]'))
  state.rows.set('verify-1', task('verify-1', '[系统验证任务] 验证产出物', '[]', '["code"]'))
})

afterEach(() => {
  vi.unstubAllEnvs()
  if (state.tempRoot) rmSync(state.tempRoot, { recursive: true, force: true })
})

describe('U14 verification-failure upstream correction', () => {
  it('feeds the verification failure back to the code task, reruns verification, and only then enters done', async () => {
    await handleExecutionU14('', 's1', [], event => state.events.push(event))

    expect(state.codeRuns).toBe(2)
    expect(state.verifyRuns).toBe(2)
    expect(state.cleanupCalls).toEqual(['code', 'verify-1'])

    const codeAttempts = state.attemptDescriptions.filter(a => a.id === 'code')
    expect(codeAttempts).toHaveLength(2)
    expect(codeAttempts[0].description).not.toContain('[上次问题]')
    expect(codeAttempts[1].description).toContain('[上次问题] 系统验证未通过')
    expect(codeAttempts[1].description).toContain('task-add')
    expect(codeAttempts[1].description).toContain('add-task-btn')

    expect(state.rows.get('code')?.status).toBe('completed')
    expect(state.rows.get('verify-1')?.status).toBe('completed')
    expect(state.transitions).toContain('done')
    expect(state.events.some(e => e.type === 'awaiting_user_input')).toBe(false)

    const verifyTrace = JSON.parse(String(state.rows.get('verify-1')?.trace || '[]'))
    const pass = verifyTrace.filter((entry: { event?: string; verification?: { status?: string } }) =>
      entry.event === 'verification' && entry.verification?.status === 'pass')
    expect(pass).toHaveLength(1)
  })

  it('resets only the mismatched task subset and its downstream dependents while keeping healthy upstream tasks intact', async () => {
    state.rows.clear()
    state.rows.set('be-core', task('be-core', '后端核心', '["backend/app/recommender.py"]', '[]'))
    state.rows.set('be-api', task('be-api', '后端 API', '["backend/app/main.py"]', '["be-core"]'))
    state.rows.set('fe-base', task('fe-base', '前端脚手架', '["frontend/src/App.tsx"]', '[]'))
    state.rows.set('fe-ui', task('fe-ui', '前端对比接口适配', '["frontend/src/api/compare.ts"]', '["fe-base"]'))
    state.rows.set('e2e', task('e2e', '端到端验收', '["tests/test_e2e.py"]', '["be-api","fe-ui"]'))
    state.rows.set('verify-1', task('verify-1', '[系统验证任务] 全栈验证', '[]', '["be-core","be-api","fe-base","fe-ui","e2e"]'))

    const runsByTask = new Map<string, number>()
    const longPrefix = '检查明细：'.repeat(45) // > 200 chars to verify summary truncation bug is fixed
    state.multiStackMode = true
    state.multiStackReport = [
      `${longPrefix}TAIL_DETAIL_COMPARE_ROWS_BEST_INDEX`,
      'VERIFY_TARGETS: {"failedTasks":[{"taskId":"fe-ui","reason":"前端 CompareResponse 改为读取 rows 与 best_index"}]}',
      'VERIFY_RESULT: FAIL',
    ].join('\n')

    await handleExecutionU14('', 's1', [], event => state.events.push(event))

    for (const attempt of state.attemptDescriptions) {
      runsByTask.set(attempt.id, (runsByTask.get(attempt.id) ?? 0) + 1)
    }

    // Healthy upstream tasks ran ONCE and were NEVER cleaned up / reset!
    expect(runsByTask.get('be-core')).toBe(1)
    expect(runsByTask.get('be-api')).toBe(1)
    expect(runsByTask.get('fe-base')).toBe(1)
    // Mismatched task + its downstream e2e + verify ran TWICE
    expect(runsByTask.get('fe-ui')).toBe(2)
    expect(runsByTask.get('e2e')).toBe(2)
    expect(runsByTask.get('verify-1')).toBe(2)

    expect(state.cleanupCalls).toEqual(['fe-ui', 'e2e', 'verify-1'])

    const feAttempts = state.attemptDescriptions.filter(a => a.id === 'fe-ui')
    expect(feAttempts[1].description).toContain('前端 CompareResponse 改为读取 rows 与 best_index')
    expect(feAttempts[1].description).toContain('TAIL_DETAIL_COMPARE_ROWS_BEST_INDEX')

    expect(state.transitions).toContain('done')
  })

  it('narrows rollback via failing file mention when VERIFY_TARGETS is absent', async () => {
    state.rows.clear()
    state.rows.set('be-core', task('be-core', '后端核心', '["backend/app/recommender.py"]', '[]'))
    state.rows.set('be-api', task('be-api', '后端 API', '["backend/app/main.py"]', '["be-core"]'))
    state.rows.set('fe-base', task('fe-base', '前端脚手架', '["frontend/src/App.tsx"]', '[]'))
    state.rows.set('fe-ui', task('fe-ui', '前端对比接口适配', '["frontend/src/api/compare.ts"]', '["fe-base"]'))
    state.rows.set('e2e', task('e2e', '端到端验收', '["tests/test_e2e.py"]', '["be-api","fe-ui"]'))
    state.rows.set('verify-1', task('verify-1', '[系统验证任务] 全栈验证', '[]', '["be-core","be-api","fe-base","fe-ui","e2e"]'))

    state.multiStackMode = true
    state.multiStackReport = [
      '- backend/app/main.py: PASS',
      '- frontend/src/api/compare.ts: FAIL - CompareResponse expects items instead of rows',
      'VERIFY_RESULT: FAIL',
    ].join('\n')

    await handleExecutionU14('', 's1', [], event => state.events.push(event))

    const runsByTask = new Map<string, number>()
    for (const attempt of state.attemptDescriptions) {
      runsByTask.set(attempt.id, (runsByTask.get(attempt.id) ?? 0) + 1)
    }

    expect(runsByTask.get('be-core')).toBe(1)
    expect(runsByTask.get('be-api')).toBe(1)
    expect(runsByTask.get('fe-base')).toBe(1)
    expect(runsByTask.get('fe-ui')).toBe(2)
    expect(runsByTask.get('e2e')).toBe(2)
    expect(runsByTask.get('verify-1')).toBe(2)
    expect(state.cleanupCalls).toEqual(['fe-ui', 'e2e', 'verify-1'])
    expect(state.transitions).toContain('done')
  })
})
