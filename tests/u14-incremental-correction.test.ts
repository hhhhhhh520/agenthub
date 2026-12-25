import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeContractHash, type TaskContract } from '@/lib/contracts/task-contract'

type ProofShape = {
  ok: boolean
  contractHash: string
  diffState: 'audit_unavailable' | 'no_change' | 'changed'
  deliverables: Array<{ path: string; kind: 'file' | 'test' | 'command-result'; required: boolean; mustChange: boolean; exists: boolean; changed: boolean }>
  commands: Array<{ command: string; cwd: string; exitCode: number | null; durationMs: number; timedOut?: boolean; required: boolean; outputSummary: string }>
  schema: 'ok' | 'soft_warn' | 'failed' | 'skipped'
  audit: 'pass' | 'violation' | 'audit_unavailable'
  blockedReasons: string[]
  failureReasons: string[]
  verifiedAt: string
}

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  proofs: [] as ProofShape[],
  proofIndex: 0,
  worktreeBase: 'base-1',
  executeCalls: [] as Array<{ id: string; description: string; sessionId?: string }>,
  createWorktreeCalls: [] as string[],
  cleanupCalls: [] as string[],
  invalidations: [] as Array<Record<string, unknown>>,
  quarantineCalls: [] as Array<{ taskId: string; files: string[] }>,
  transitions: [] as string[],
  events: [] as Array<{ type?: string; content?: string }>,
  gateCalls: [] as string[],
  gateMode: 'none' as 'none' | 'correct-out-of-budget' | 'correct-once',
  gateCorrectionReturns: [] as Array<boolean | void>,
  correctionWriteMiss: false,
}))

function makeContract(overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    version: 1,
    taskId: 'code',
    requirementIds: ['r1'],
    intent: { goal: '实现功能并跑测试', nonGoals: [] },
    capabilities: {
      requiredTools: ['Read', 'Write', 'Bash'],
      allowedPaths: ['src/a.ts'],
      allowNetwork: false,
      allowBackgroundProcesses: false,
    },
    deliverables: [{ path: 'src/a.ts', kind: 'file', required: true, mustChange: true }],
    acceptance: {
      commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 5_000, required: true }],
      schemaMode: 'soft',
      allowNoChange: false,
    },
    budget: { maxCorrections: 3, deadlineMs: 900_000 },
    cleanup: { worktree: true, terminateProcesses: true },
    ...overrides,
  }
}

function makeProof(overrides: Partial<ProofShape> = {}): ProofShape {
  return {
    ok: true,
    contractHash: 'h',
    diffState: 'changed',
    deliverables: [{ path: 'src/a.ts', kind: 'file', required: true, mustChange: true, exists: true, changed: true }],
    commands: [{ command: 'pytest -q', cwd: '.', exitCode: 0, durationMs: 5, required: true, outputSummary: '1 passed' }],
    schema: 'skipped',
    audit: 'pass',
    blockedReasons: [],
    failureReasons: [],
    verifiedAt: new Date().toISOString(),
    ...overrides,
  }
}

function failedCommandProof(exitCode = 5, stamp = 'AssertionError: expected 1 to be 2'): ProofShape {
  return {
    ...makeProof({
      ok: false,
      commands: [{ command: 'pytest -q', cwd: '.', exitCode, durationMs: 5, required: true, outputSummary: stamp }],
      failureReasons: [`验收命令失败 [pytest -q] (exit=${exitCode}) — ${stamp}`],
    }),
  }
}

function makeTask(extra: Record<string, unknown> = {}) {
  return {
    id: 'code',
    sessionId: 's1',
    description: '写 src/a.ts 并通过 pytest',
    status: 'pending',
    dependencies: '[]',
    declaredFiles: '["src/a.ts"]',
    assignedAgentId: 'a1',
    cliSessionId: null,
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
        // Simulate a lost conditional write for the incremental correction reset only.
        if (state.correctionWriteMiss && data.status === 'pending' && 'correctionCount' in data) {
          return { count: 0 }
        }
        Object.assign(row, data)
        return { count: 1 }
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = state.rows.get(where.id)
        if (row) Object.assign(row, data)
        return row ?? {}
      },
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

vi.mock('@/lib/u14/lifecycle', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  return {
    destroyTaskWorkspace: async ({ sessionId, taskId, workspaceRoot }: { sessionId: string; taskId: string; workspaceRoot?: string }) => {
      state.cleanupCalls.push(taskId)
      const root = workspaceRoot || process.env.AGENTHUB_WORKSPACE_ROOT || ''
      const wt = path.join(root, sessionId, 'tasks', taskId)
      if (wt && fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true })
      return {
        ok: true,
        status: 'clean',
        attempts: 1,
        cleanupState: { directoryExists: false, registrationExists: false, branchExists: false },
      }
    },
    retryPendingWorkspaceCleanups: async () => ({ cleaned: [], pending: [] }),
    destroySessionWorkspace: async () => ({ ok: true }),
  }
})

vi.mock('@/lib/services/task-proof', () => ({
  verifyTaskProof: async () => {
    const proof = state.proofs[Math.min(state.proofIndex, state.proofs.length - 1)] ?? makeProof()
    state.proofIndex++
    return structuredClone(proof)
  },
  saveTaskProof: () => ({ path: '/proofs/s1/code.json', hash: `proof-hash-${state.proofIndex}` }),
}))

vi.mock('@/lib/u14/workspace', () => ({
  ensureSessionWorkspace: async () => ({
    sessionId: 's1', root: '/ws', integration: '/ws/integration',
    tasksDir: '/ws/tasks', backupsDir: '/ws/backups',
    metaPath: '/ws/meta.json', manifestPath: '/ws/manifest.json', emptyHooksDir: '/ws/hooks',
  }),
  createTaskWorktree: async ({ taskId }: { taskId: string }) => {
    const wt = join(state.tempRoot, 'workspaces', 's1', 'tasks', taskId)
    if (existsSync(wt)) throw new Error(`Task worktree already exists: ${taskId}`)
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, 'src-a.ts'), `content-${state.createWorktreeCalls.length}\n`, 'utf8')
    state.createWorktreeCalls.push(taskId)
    state.worktreeBase = `base-${state.createWorktreeCalls.length}`
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha: state.worktreeBase }
  },
  commitTaskChanges: async () => `commit-${state.proofIndex + 1}`,
  getTaskDiff: async ({ taskId }: { taskId: string }) => {
    const row = state.rows.get(taskId)
    const declared = JSON.parse(String(row?.declaredFiles || '[]')) as string[]
    return { files: declared, diff: `diff --git a/${declared[0]} b/${declared[0]}` }
  },
  quarantineUndeclared: (_wt: string, _own: string[], _other: string[], _project: string, _dir: string, files: string[]) => {
    state.quarantineCalls.push({ taskId: 'unknown', files: [...files] })
  },
  copySensitiveEvidence: () => {},
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async ({ taskId }: { taskId: string }) => {
    state.cleanupCalls.push(taskId)
    const wt = join(state.tempRoot, 'workspaces', 's1', 'tasks', taskId)
    if (existsSync(wt)) rmSync(wt, { recursive: true, force: true })
    return { directoryExists: false, registrationExists: false, branchExists: false }
  },
  git: () => '',
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (
    tasks: Array<{ id: string; description: string; sessionId?: string }>,
  ) => {
    for (const t of tasks) {
      state.executeCalls.push({ id: t.id, description: t.description, sessionId: t.sessionId })
    }
    const results = new Map<string, { result: string; sessionId?: string }>()
    for (const t of tasks) {
      const runs = state.executeCalls.filter(c => c.id === t.id).length
      const result = t.id.startsWith('verify-')
        ? '验证通过\nVERIFY_RESULT: PASS'
        : `attempt-${runs} output`
      results.set(t.id, { result, sessionId: `cli-${t.id}-${runs}` })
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
vi.mock('@/lib/execution/quality-gates', () => ({
  runCompletionQualityGates: async (input: {
    taskId: string
    applyCorrection: (note: string) => Promise<boolean | void>
    taskForTrace: { status?: string }
  }) => {
    state.gateCalls.push(input.taskId)
    if (state.gateMode === 'correct-out-of-budget') {
      const ret = await input.applyCorrection('Gate2 需要修复但已耗尽纠偏次数')
      state.gateCorrectionReturns.push(ret)
    } else if (state.gateMode === 'correct-once' && state.gateCalls.filter(id => id === input.taskId).length === 1) {
      const ret = await input.applyCorrection('Gate2 首次要求修复')
      state.gateCorrectionReturns.push(ret)
    }
    return { schemaCheck: { valid: true }, structured: { verdict: 'pass', signals: [] } }
  },
}))

import { handleExecutionU14 } from '../src/lib/execution/u14-pipeline'

async function runPipeline(globalDeadline?: number) {
  await handleExecutionU14(
    '',
    's1',
    [{ id: 'a1', name: '开发', systemPrompt: '', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) } as never],
    ev => state.events.push(ev),
    undefined,
    globalDeadline,
  )
}

function seedTask(contract: TaskContract, taskExtra: Record<string, unknown> = {}) {
  const workspaceRoot = join(state.tempRoot, 'workspaces')
  const taskDir = join(workspaceRoot, 'contracts', 's1')
  mkdirSync(taskDir, { recursive: true })
  const contractPath = join(taskDir, 'code.json')
  writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8')
  const trace = JSON.stringify([
    { ts: 't0', event: 'contract', message: 'v1 test', contract: { contractId: 'code', hash: computeContractHash(contract), version: 1, path: contractPath } },
  ])
  state.rows.set('code', makeTask({ trace, ...taskExtra }))
}

describe('Phase 2.10 P0: U14 incremental correction / stop-loss / gate exhaustion / deadline order', () => {
  beforeEach(() => {
    state.tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-inc-corr-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    state.rows.clear()
    state.proofs = []
    state.proofIndex = 0
    state.createWorktreeCalls = []
    state.cleanupCalls = []
    state.invalidations = []
    state.quarantineCalls = []
    state.transitions = []
    state.events = []
    state.executeCalls = []
    state.gateCalls = []
    state.gateMode = 'none'
    state.gateCorrectionReturns = []
    state.correctionWriteMiss = false
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    if (state.tempRoot) rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('keeps the worktree + CLI session on regular proof failure, injects failure details, and completes after incremental repair', async () => {
    seedTask(makeContract())
    state.proofs = [failedCommandProof(5), makeProof()]

    await runPipeline()

    // Worktree created once and reused (no destroy, no session invalidation).
    expect(state.createWorktreeCalls).toEqual(['code'])
    expect(state.cleanupCalls).toEqual([])
    expect(state.invalidations).toEqual([])
    expect(state.executeCalls.map(c => c.id)).toEqual(['code', 'code'])
    // Second attempt resumes the same CLI session captured from attempt 1.
    expect(state.executeCalls[0].sessionId).toBeUndefined()
    expect(state.executeCalls[1].sessionId).toBe('cli-code-1')
    // Incremental repair prompt carries the failing command / exit code / stderr summary.
    expect(state.executeCalls[1].description).toContain('[上次问题]')
    expect(state.executeCalls[1].description).toContain('pytest -q')
    expect(state.executeCalls[1].description).toContain('exit=5')
    expect(state.executeCalls[1].description).toContain('AssertionError')
    expect(state.executeCalls[1].description).toContain('增量修复')

    expect(state.rows.get('code')?.status).toBe('completed')
    expect(state.transitions).toContain('done')
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    const corrections = trace.filter((e: { event?: string }) => e.event === 'correction')
    expect(corrections).toHaveLength(1)
    expect(corrections[0].mode).toBe('incremental')
    const proofs = trace.filter((e: { event?: string }) => e.event === 'proof')
    expect(proofs[0].fingerprint).toBe('cmd:pytest:exit=5')
  })

  it('stops loss on the second consecutive identical failure fingerprint and classifies implementation failure', async () => {
    seedTask(makeContract())
    state.proofs = [failedCommandProof(5), failedCommandProof(5), makeProof()]

    await runPipeline()

    // Never runs a third attempt despite remaining correction budget (max 3).
    expect(state.executeCalls.filter(c => c.id === 'code')).toHaveLength(2)
    expect(state.rows.get('code')?.status).toBe('failed')
    expect(state.rows.get('code')?.correctionCount).toBe(1)
    expect(state.transitions).not.toContain('done')
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    const stopLossError = trace.find((e: { event?: string; stopLoss?: unknown }) => e.event === 'error' && e.stopLoss)
    expect(stopLossError?.stopLoss).toEqual({ fingerprint: 'cmd:pytest:exit=5', classification: 'implementation_failure' })
    expect(stopLossError?.message).toContain('实现故障')
    expect(state.events.some(e => e.content?.includes('同因止损') && e.content.includes('实现故障'))).toBe(true)
  })

  it('resets workspace + CLI session when proof audit is violation rather than pass', async () => {
    seedTask(makeContract())
    const violation = makeProof({
      ok: false,
      audit: 'violation',
      deliverables: [],
      commands: [],
      failureReasons: ['文件边界审计未通过（未声明或敏感文件变更: leaked.ts）'],
    })
    state.proofs = [violation, makeProof()]

    await runPipeline()

    expect(state.invalidations).toHaveLength(1)
    expect(state.cleanupCalls).toEqual(['code'])
    expect(state.createWorktreeCalls).toEqual(['code', 'code'])
    expect(state.executeCalls.map(c => c.id)).toEqual(['code', 'code'])
    // Session was invalidated, so the rebuilt attempt starts with no CLI session.
    expect(state.executeCalls[1].sessionId).toBeUndefined()
    expect(state.rows.get('code')?.status).toBe('completed')
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    const corrections = trace.filter((e: { event?: string }) => e.event === 'correction')
    expect(corrections[0].mode).toBe('reset')
  })

  it('marks task failed (not silently completed) when Gate 2 still demands correction after maxCorrections', async () => {
    seedTask(makeContract(), { correctionCount: 3, status: 'pending' })
    state.proofs = [makeProof()]
    state.gateMode = 'correct-out-of-budget'

    await runPipeline()

    expect(state.executeCalls.filter(c => c.id === 'code')).toHaveLength(1)
    expect(state.rows.get('code')?.status).toBe('failed')
    expect(state.gateCorrectionReturns).toEqual([false])
    expect(state.transitions).not.toContain('done')
    expect(state.events.some(e => e.type === 'error' && e.content?.includes('纠偏重试已达上限'))).toBe(true)
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    expect(trace.some((e: { event?: string; message?: string }) => e.event === 'error' && e.message?.includes('纠偏重试已达上限'))).toBe(true)
  })

  it('uses incremental state reset for Gate 2 corrections within budget', async () => {
    seedTask(makeContract(), { cliSessionId: 'existing-cli' })
    state.proofs = [makeProof(), makeProof()]
    state.gateMode = 'correct-once'

    await runPipeline()

    expect(state.executeCalls.filter(c => c.id === 'code')).toHaveLength(2)
    expect(state.invalidations).toEqual([])
    expect(state.cleanupCalls).toEqual([])
    expect(state.rows.get('code')?.status).toBe('completed')
    expect(state.executeCalls[1].sessionId).toBe('cli-code-1')
  })

  it('does not leave a task stuck in reviewing when the incremental correction conditional write loses a race', async () => {
    seedTask(makeContract())
    state.proofs = [failedCommandProof(5), makeProof()]
    state.correctionWriteMiss = true

    await runPipeline()

    expect(state.executeCalls.filter(c => c.id === 'code')).toHaveLength(1)
    expect(state.rows.get('code')?.status).toBe('failed')
    expect(state.cleanupCalls).toEqual([])
    expect(state.transitions).not.toContain('done')
    expect(state.events.some(e => e.type === 'error' && e.content?.includes('Proof of Done 未通过'))).toBe(true)
    expect(state.events.some(e => e.type === 'error' && e.content?.includes('增量纠偏退回被条件写拦下'))).toBe(true)
  })

  it('does not emit a spurious timeout error when no candidate is ready but deadline already passed', async () => {
    seedTask(makeContract(), { status: 'completed', result: 'finished', cliSessionId: 'cli-old' })
    state.rows.set('verify-1', {
      ...makeTask({
        id: 'verify-1', description: '[系统验证任务] 验证产出物', status: 'completed',
        dependencies: '["code"]', declaredFiles: '[]', result: '验证通过\nVERIFY_RESULT: PASS',
      }),
    })

    await runPipeline(Date.now() - 5_000)

    expect(state.events.some(e => e.type === 'error' && e.content?.includes('执行阶段超时'))).toBe(false)
    expect(state.transitions).toContain('done')
    expect(state.executeCalls).toHaveLength(0)
  })

  it('still emits timeout error when a ready candidate exists past the deadline', async () => {
    seedTask(makeContract(), { status: 'pending' })
    await runPipeline(Date.now() - 5_000)

    expect(state.events.some(e => e.type === 'error' && e.content?.includes('执行阶段超时'))).toBe(true)
    expect(state.executeCalls).toHaveLength(0)
    expect(state.rows.get('code')?.status).toBe('pending')
  })
})
