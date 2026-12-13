import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  parseBlockedTargets,
  selectCrossTaskBlockedResetTargets,
} from '../src/lib/execution/verification'

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  runCounts: new Map<string, number>(),
  attemptDescriptions: [] as Array<{ id: string; description: string }>,
  transitions: [] as string[],
  events: [] as Array<{ type?: string; content?: string }>,
  cleanupCalls: [] as string[],
  mode: 'structured' as 'structured' | 'self_block' | 'budget_exhausted',
}))

function makeTask(
  id: string,
  description: string,
  declaredFiles: string[],
  dependencies: string[] = [],
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    sessionId: 's1',
    description,
    status: 'pending',
    dependencies: JSON.stringify(dependencies),
    declaredFiles: JSON.stringify(declaredFiles),
    assignedAgentId: 'a1',
    cliSessionId: 'old-cli',
    correctionCount: 0,
    trace: '[]',
    result: null,
    outputSchema: null,
    workspacePath: null,
    ...extra,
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
  commitTaskChanges: async () => 'commit-sha',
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
      const count = (state.runCounts.get(t.id) ?? 0) + 1
      state.runCounts.set(t.id, count)
      state.attemptDescriptions.push({ id: t.id, description: t.description })

      if (t.id === 'verify-1') {
        results.set(t.id, { result: 'All E2E checks passed\nVERIFY_RESULT: PASS', sessionId: 'cli-verify' })
        continue
      }

      if (t.id === 'e2e-readme') {
        if (state.mode === 'structured' && count === 1) {
          results.set(t.id, {
            result: [
              'Real uvicorn E2E found frontend rendering mismatch.',
              '```json',
              JSON.stringify({
                blocked_reason: 'PhoneCard.tsx did not render recommend_reason from backend payload',
                blocked_targets: [
                  {
                    taskId: 'frontend-ui',
                    files: ['frontend/src/components/PhoneCard.tsx'],
                    reason: 'Render recommend_reason and align budget_max field',
                  },
                ],
              }),
              '```',
            ].join('\n'),
            sessionId: 'cli-e2e-1',
          })
          continue
        }
        if (state.mode === 'self_block' && count === 1) {
          results.set(t.id, {
            result: '```json\n{"blocked_reason":"README.md 截图工具暂不可用，稍后重试"}\n```',
            sessionId: 'cli-e2e-1',
          })
          continue
        }
        if (state.mode === 'budget_exhausted') {
          results.set(t.id, {
            result: [
              'Still blocked by frontend-ui.',
              '```json',
              JSON.stringify({
                blocked_reason: 'frontend/src/components/PhoneCard.tsx still broken',
                blocked_targets: [{ taskId: 'frontend-ui', reason: 'Still broken' }],
              }),
              '```',
            ].join('\n'),
            sessionId: `cli-e2e-${count}`,
          })
          continue
        }
      }

      results.set(t.id, { result: `completed ${t.id} run ${count}`, sessionId: `cli-${t.id}-${count}` })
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
vi.mock('@/lib/execution/quality-gates', () => ({ runCompletionQualityGates: async () => {} }))

import { handleExecutionU14 } from '../src/lib/execution/u14-pipeline'

describe('2B: cross-task blocked_reason attribution (pure)', () => {
  const upstream = [
    { id: 'backend-api', description: 'FastAPI backend', declaredFiles: ['backend/app.py'], dependencies: [] },
    { id: 'frontend-ui', description: 'React frontend', declaredFiles: ['frontend/src/PhoneCard.tsx'], dependencies: ['backend-api'] },
  ]

  it('parses blocked_targets from JSON block and VERIFY_TARGETS line', () => {
    const fromJson = parseBlockedTargets('```json\n{"blocked_reason":"x","blocked_targets":[{"taskId":"frontend-ui","reason":"fix card"}]}\n```')
    expect(fromJson).toEqual([{ taskId: 'frontend-ui', reason: 'fix card' }])

    const fromVerify = parseBlockedTargets('VERIFY_TARGETS: {"failedTasks":[{"files":["frontend/src/PhoneCard.tsx"],"reason":"missing field"}]}')
    expect(fromVerify).toEqual([{ taskId: '', files: ['frontend/src/PhoneCard.tsx'], reason: 'missing field' }])
  })

  it('matches upstream by structured blocked_targets and keeps healthy backend untouched', () => {
    const sel = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'e2e-readme',
      blockedTaskDeclaredFiles: ['README.md'],
      result: '```json\n{"blocked_reason":"card broken","blocked_targets":[{"taskId":"frontend-ui","reason":"render recommend_reason"}]}\n```',
      blockedReasons: ['card broken'],
      upstreamTasks: upstream,
    })
    expect(sel).toEqual({
      targetIds: ['frontend-ui'],
      rootTargetIds: ['frontend-ui'],
      cascadedIds: [],
      strategy: 'structured_targets',
      reasonByTaskId: { 'frontend-ui': 'render recommend_reason' },
    })
  })

  it('cascades downstream completed dependents including sibling tasks', () => {
    const sel = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'e2e-readme',
      blockedTaskDeclaredFiles: ['README.md'],
      result: '',
      blockedReasons: ['backend/app.py returns 422 on /api/phones'],
      upstreamTasks: upstream,
      cascadeCandidates: [
        ...upstream,
        { id: 'sibling-docs', description: 'API docs', declaredFiles: ['docs/api.md'], dependencies: ['frontend-ui'] },
      ],
    })
    expect(sel?.strategy).toBe('file_mention')
    expect(sel?.rootTargetIds).toEqual(['backend-api'])
    expect(sel?.cascadedIds).toEqual(['frontend-ui', 'sibling-docs'])
    expect(sel?.targetIds).toEqual(['backend-api', 'frontend-ui', 'sibling-docs'])
  })

  it('never falls back to all upstream tasks on unattributed self-block or own-file mention', () => {
    const unattributed = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'e2e-readme',
      blockedTaskDeclaredFiles: ['README.md'],
      result: '```json\n{"blocked_reason":"外部测试环境缺少 API Key"}\n```',
      blockedReasons: ['外部测试环境缺少 API Key'],
      upstreamTasks: upstream,
    })
    expect(unattributed).toBeNull()

    const ownFileOnly = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'e2e-readme',
      blockedTaskDeclaredFiles: ['README.md'],
      result: '```json\n{"blocked_reason":"README.md 模板待补充","blocked_targets":[{"files":["README.md"]}]}\n```',
      blockedReasons: ['README.md 模板待补充'],
      upstreamTasks: upstream,
    })
    expect(ownFileOnly).toBeNull()
  })
})

describe('2B: U14 cross-task blocked_reason targeted upstream rollback (pipeline)', () => {
  const originalWorkspaceRoot = process.env.AGENTHUB_WORKSPACE_ROOT

  beforeEach(() => {
    state.tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-u14-blocked-'))
    process.env.AGENTHUB_WORKSPACE_ROOT = join(state.tempRoot, 'ws-root')
    state.rows.clear()
    state.runCounts.clear()
    state.attemptDescriptions = []
    state.transitions = []
    state.events = []
    state.cleanupCalls = []
    state.mode = 'structured'
  })

  afterEach(() => {
    if (originalWorkspaceRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
    else process.env.AGENTHUB_WORKSPACE_ROOT = originalWorkspaceRoot
    rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('rolls back only mismatched frontend task while keeping healthy backend untouched, then completes E2E & verify', async () => {
    state.rows.set('backend-api', makeTask('backend-api', 'Build FastAPI backend', ['backend/app.py']))
    state.rows.set('frontend-ui', makeTask('frontend-ui', 'Build React PhoneCard UI', ['frontend/src/components/PhoneCard.tsx']))
    state.rows.set('e2e-readme', makeTask('e2e-readme', 'Run E2E & write README', ['README.md'], ['backend-api', 'frontend-ui']))
    state.rows.set('verify-1', makeTask('verify-1', 'System verification', [], ['backend-api', 'frontend-ui', 'e2e-readme']))

    await handleExecutionU14(
      'continue',
      's1',
      [{ id: 'a1', name: 'dev', systemPrompt: '', platform: 'claude-code' } as never],
      ev => state.events.push(ev),
    )

    // Healthy backend ran once and was never reset
    expect(state.runCounts.get('backend-api')).toBe(1)
    // Mismatched frontend was reset and re-ran with the blocked defect details
    expect(state.runCounts.get('frontend-ui')).toBe(2)
    // E2E task waited for frontend fix and passed on second run
    expect(state.runCounts.get('e2e-readme')).toBe(2)
    expect(state.runCounts.get('verify-1')).toBe(1)

    const frontendAttempts = state.attemptDescriptions.filter(a => a.id === 'frontend-ui')
    expect(frontendAttempts[1]?.description).toContain('Render recommend_reason and align budget_max field')
    expect(state.cleanupCalls).toContain('frontend-ui')
    expect(state.cleanupCalls).toContain('e2e-readme')
    expect(state.cleanupCalls).not.toContain('backend-api')
    expect(state.transitions).toContain('done')
  })

  it('keeps single-task self-correction when blocked_reason does not attribute an upstream task', async () => {
    state.mode = 'self_block'
    state.rows.set('backend-api', makeTask('backend-api', 'Build FastAPI backend', ['backend/app.py']))
    state.rows.set('e2e-readme', makeTask('e2e-readme', 'Run E2E & write README', ['README.md'], ['backend-api']))

    await handleExecutionU14(
      'continue',
      's1',
      [{ id: 'a1', name: 'dev', systemPrompt: '', platform: 'claude-code' } as never],
      ev => state.events.push(ev),
    )

    expect(state.runCounts.get('backend-api')).toBe(1)
    expect(state.runCounts.get('e2e-readme')).toBe(2)
    expect(state.cleanupCalls).not.toContain('backend-api')
    expect(state.transitions).toContain('done')
  })

  it('stops cross-task rollback once upstream reaches correction budget (no infinite loop)', async () => {
    state.mode = 'budget_exhausted'
    state.rows.set('frontend-ui', makeTask('frontend-ui', 'Build React UI', ['frontend/src/components/PhoneCard.tsx'], [], { correctionCount: 3 }))
    state.rows.set('e2e-readme', makeTask('e2e-readme', 'Run E2E & write README', ['README.md'], ['frontend-ui'], { correctionCount: 3 }))

    await handleExecutionU14(
      'continue',
      's1',
      [{ id: 'a1', name: 'dev', systemPrompt: '', platform: 'claude-code' } as never],
      ev => state.events.push(ev),
    )

    // Frontend was never rolled back because it was already at maxCorrections
    expect(state.runCounts.get('frontend-ui')).toBe(1)
    expect(state.rows.get('e2e-readme')?.status).toBe('failed')
    expect(state.transitions).not.toContain('done')
  })
})
