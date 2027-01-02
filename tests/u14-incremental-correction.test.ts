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
  reviewAudit?: { verdict: 'pass' | 'warn' | 'block'; summary: string; findings: unknown[]; scannedFiles: number; scannedAt: string }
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
  baseByTask: new Map<string, string>(),
  meta: {
    operation: null as unknown,
    activeBatch: null as unknown,
    acceptedSha: 'base',
    acceptedOrder: [] as string[],
    taskBaseShas: {} as Record<string, string>,
  },
  persistedBaseShaHistory: [] as Array<Record<string, string>>,
  failWorktreeTasks: new Set<string>(),
  failPlans: [] as Array<Record<string, string>>,
  batchRuns: 0,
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
      findUnique: async ({ where }: { where: { id: string } }) => {
        const row = state.rows.get(where.id)
        return row ? structuredClone(row) : null
      },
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
    if (state.failWorktreeTasks.has(taskId)) {
      throw new Error(`git cherry-pick conflict on ${taskId}`)
    }
    const wt = join(state.tempRoot, 'workspaces', 's1', 'tasks', taskId)
    if (existsSync(wt)) throw new Error(`Task worktree already exists: ${taskId}`)
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, 'src-a.ts'), `content-${state.createWorktreeCalls.length}\n`, 'utf8')
    state.createWorktreeCalls.push(taskId)
    const baseSha = 'a'.repeat(39) + String(state.createWorktreeCalls.length)
    state.worktreeBase = baseSha
    state.baseByTask.set(taskId, baseSha)
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha }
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
  readMeta: () => structuredClone(state.meta),
  writeMeta: (_sessionId: string, meta: Record<string, unknown>) => {
    state.meta = structuredClone(meta) as typeof state.meta
    state.persistedBaseShaHistory.push(structuredClone(state.meta.taskBaseShas || {}))
  },
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async ({ taskId }: { taskId: string }) => {
    state.cleanupCalls.push(taskId)
    const wt = join(state.tempRoot, 'workspaces', 's1', 'tasks', taskId)
    if (existsSync(wt)) rmSync(wt, { recursive: true, force: true })
    return { directoryExists: false, registrationExists: false, branchExists: false }
  },
  git: (args: string[]) => {
    const ci = args.indexOf('-C')
    const wt = ci >= 0 ? args[ci + 1] : ''
    const taskId = wt.split(/[\\/]/).pop() || ''
    if (args.includes('--abbrev-ref')) return `task/${taskId}`
    if (args.includes('--verify')) {
      const wanted = String(args[args.length - 1] || '').replace(/\^\{commit\}$/, '')
      const base = state.baseByTask.get(taskId)
      if (base && wanted.toLowerCase() === base.toLowerCase()) return base
      throw new Error(`unknown revision: ${wanted}`)
    }
    return ''
  },
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (
    tasks: Array<{ id: string; description: string; sessionId?: string }>,
  ) => {
    for (const t of tasks) {
      state.executeCalls.push({ id: t.id, description: t.description, sessionId: t.sessionId })
    }
    const failPlan = state.failPlans[state.batchRuns] || {}
    state.batchRuns++
    const results = new Map<string, { result: string; sessionId?: string }>()
    const failedTaskIds: string[] = []
    const failedTaskReasons: Record<string, string> = {}
    for (const t of tasks) {
      if (failPlan[t.id]) {
        failedTaskIds.push(t.id)
        failedTaskReasons[t.id] = failPlan[t.id]
        continue
      }
      const runs = state.executeCalls.filter(c => c.id === t.id).length
      const result = t.id.startsWith('verify-')
        ? '验证通过\nVERIFY_RESULT: PASS'
        : `attempt-${runs} output`
      results.set(t.id, { result, sessionId: `cli-${t.id}-${runs}` })
    }
    return { results, preloadedIds: [], failedTaskIds, failedTaskReasons }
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
vi.mock('@/lib/services/independent-reviewer', () => ({
  runIndependentCodeReview: async (input: { taskId: string }) => {
    state.gateCalls.push(input.taskId)
    if (state.gateMode === 'correct-out-of-budget') {
      return {
        verdict: 'request_changes' as const,
        summary: '审阅官发现问题但已耗尽纠偏次数',
        findings: [],
        reviewerPlatform: 'opencode',
        reviewedAt: new Date().toISOString(),
        durationMs: 10,
      }
    }
    if (state.gateMode === 'correct-once' && state.gateCalls.filter(id => id === input.taskId).length === 1) {
      return {
        verdict: 'request_changes' as const,
        summary: '审阅官首次要求修复',
        findings: [],
        reviewerPlatform: 'opencode',
        reviewedAt: new Date().toISOString(),
        durationMs: 10,
      }
    }
    return {
      verdict: 'approve' as const,
      summary: 'ok',
      findings: [],
      reviewerPlatform: 'opencode',
      reviewedAt: new Date().toISOString(),
      durationMs: 10,
    }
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
  const taskId = contract.taskId
  const contractPath = join(taskDir, `${taskId}.json`)
  writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8')
  const trace = JSON.stringify([
    { ts: 't0', event: 'contract', message: 'v1 test', contract: { contractId: taskId, hash: computeContractHash(contract), version: 1, path: contractPath } },
  ])
  state.rows.set(taskId, makeTask({ id: taskId, trace, ...taskExtra }))
}

/** Seed an existing, valid task worktree + persisted baseSha (as if left by a previous turn). */
function seedExistingWorktree(taskId = 'code', baseSha = 'b'.repeat(40)) {
  const wt = join(state.tempRoot, 'workspaces', 's1', 'tasks', taskId)
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, 'src-a.ts'), 'existing work from previous turn\n', 'utf8')
  state.baseByTask.set(taskId, baseSha)
  state.meta.taskBaseShas[taskId] = baseSha
  return wt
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
    state.baseByTask.clear()
    state.meta = { operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [], taskBaseShas: {} }
    state.failPlans = []
    state.batchRuns = 0
    state.persistedBaseShaHistory = []
    state.failWorktreeTasks = new Set()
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

  it('marks task failed (not silently completed) when auto-reviewer still demands correction after maxCorrections', async () => {
    vi.stubEnv('AGENTHUB_AUTO_REVIEWER', 'on')
    vi.stubEnv('AGENTHUB_AUTO_REVIEWER_BLOCK', 'on')
    seedTask(makeContract(), { correctionCount: 3, status: 'pending' })
    state.proofs = [{
      ...makeProof(),
      reviewAudit: { verdict: 'pass', summary: 'ok', findings: [], scannedFiles: 1, scannedAt: new Date().toISOString() },
    }]
    state.gateMode = 'correct-out-of-budget'

    await runPipeline()

    expect(state.executeCalls.filter(c => c.id === 'code')).toHaveLength(1)
    expect(state.rows.get('code')?.status).toBe('failed')
    expect(state.transitions).not.toContain('done')
    expect(state.events.some(e => e.type === 'error' && e.content?.includes('纠偏重试已达上限'))).toBe(true)
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    expect(trace.some((e: { event?: string; message?: string }) => e.event === 'error' && e.message?.includes('纠偏重试已达上限'))).toBe(true)
  })

  it('uses incremental state reset for auto-reviewer corrections within budget', async () => {
    vi.stubEnv('AGENTHUB_AUTO_REVIEWER', 'on')
    vi.stubEnv('AGENTHUB_AUTO_REVIEWER_BLOCK', 'on')
    seedTask(makeContract(), { cliSessionId: 'existing-cli' })
    const passWithAudit = {
      ...makeProof(),
      reviewAudit: { verdict: 'pass' as const, summary: 'ok', findings: [], scannedFiles: 1, scannedAt: new Date().toISOString() },
    }
    state.proofs = [passWithAudit, passWithAudit]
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

  it('keeps the worktree and resumes incrementally after a transient runtime failure', async () => {
    seedTask(makeContract())
    state.failPlans = [{ code: 'ACP 无输出超过 180000ms（lastUpdate=none, idle=180000ms）' }]

    await runPipeline()

    expect(state.createWorktreeCalls).toEqual(['code'])
    expect(state.cleanupCalls).toEqual([])
    expect(state.invalidations).toEqual([])
    expect(state.executeCalls.map(c => c.id)).toEqual(['code', 'code'])
    expect(state.executeCalls[1].description).toContain('[增量修复]')
    expect(state.executeCalls[1].description).toContain('上次因运行超时/断流中断')
    expect(state.executeCalls[1].description).toContain('只补完剩余项')
    expect(state.executeCalls[1].description).toContain('不要推倒重写')
    expect(state.rows.get('code')?.status).toBe('completed')
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    const corrections = trace.filter((e: { event?: string }) => e.event === 'correction')
    expect(corrections).toHaveLength(1)
    expect(corrections[0].mode).toBe('incremental')
    expect(corrections[0].transientKind).toBe('acp_idle_timeout')
    expect(trace.filter((e: { event?: string }) => e.event === 'proof')).toHaveLength(1)
  })

  it('marks a transient runtime failure failed when correctionCount is already at maxCorrections', async () => {
    seedTask(makeContract(), { correctionCount: 3 })
    state.failPlans = [{ code: '[withTimeout] 超时 1800s' }]

    await runPipeline()

    expect(state.executeCalls).toHaveLength(1)
    expect(state.createWorktreeCalls).toEqual(['code'])
    expect(state.cleanupCalls).toEqual([])
    expect(state.rows.get('code')?.status).toBe('failed')
    expect(state.rows.get('code')?.correctionCount).toBe(3)
    expect(state.transitions).not.toContain('done')
    const trace = JSON.parse(String(state.rows.get('code')?.trace || '[]'))
    const err = trace.find((e: { event?: string }) => e.event === 'error')
    expect(err?.message).toContain('[withTimeout] 超时 1800s')
    expect(err?.message).toContain('不再自动续跑')
    expect(state.events.some(e => e.type === 'error' && e.content?.includes('执行阶段超时'))).toBe(false)
  })

  it('does not auto-resume non-transient failures (sensitive boundary / contract errors)', async () => {
    seedTask(makeContract(), { status: 'failed', correctionCount: 0 })
    const row = state.rows.get('code')!
    row.workspacePath = seedExistingWorktree()
    const trace = JSON.parse(String(row.trace || '[]'))
    trace.push({ ts: 't1', event: 'error', message: '[敏感路径越界] leaked.ts' })
    row.trace = JSON.stringify(trace)

    await runPipeline()

    expect(state.executeCalls).toHaveLength(0)
    expect(state.createWorktreeCalls).toEqual([])
    expect(state.cleanupCalls).toEqual([])
    expect(row.status).toBe('failed')
    expect(state.transitions).not.toContain('done')
    expect(state.events.some(e => e.content?.includes('部分任务未完成'))).toBe(true)
  })

  it('does not auto-resume a failed task whose last error is a contract validation failure', async () => {
    seedTask(makeContract(), { status: 'failed', correctionCount: 0 })
    const row = state.rows.get('code')!
    row.workspacePath = seedExistingWorktree()
    const trace = JSON.parse(String(row.trace || '[]'))
    trace.push({ ts: 't1', event: 'error', message: '任务 code 契约校验失败：[HASH_MISMATCH] 契约文件已被篡改' })
    row.trace = JSON.stringify(trace)

    await runPipeline()

    expect(state.executeCalls).toHaveLength(0)
    expect(state.createWorktreeCalls).toEqual([])
    expect(row.status).toBe('failed')
  })

  it('does not auto-resume a transiently failed task once correctionCount reached maxCorrections', async () => {
    seedTask(makeContract(), { status: 'failed', correctionCount: 3 })
    const row = state.rows.get('code')!
    row.workspacePath = seedExistingWorktree()
    const trace = JSON.parse(String(row.trace || '[]'))
    trace.push({ ts: 't1', event: 'error', message: 'ACP 无输出超过 180000ms' })
    row.trace = JSON.stringify(trace)

    await runPipeline()

    expect(state.executeCalls).toHaveLength(0)
    expect(state.createWorktreeCalls).toEqual([])
    expect(row.status).toBe('failed')
  })

  it('recovers a previously failed transient task on explicit execute and reuses the persisted baseSha/worktree', async () => {
    seedTask(makeContract(), { status: 'failed', correctionCount: 0 })
    const row = state.rows.get('code')!
    row.workspacePath = seedExistingWorktree()
    const trace = JSON.parse(String(row.trace || '[]'))
    trace.push({ ts: 't1', event: 'error', message: 'ACP 无输出超过 180000ms（lastUpdate=chunk:thinking, idle=180000ms）' })
    row.trace = JSON.stringify(trace)

    await runPipeline()

    expect(state.createWorktreeCalls).toEqual([])
    expect(state.cleanupCalls).toEqual([])
    expect(state.executeCalls.map(c => c.id)).toEqual(['code'])
    expect(state.executeCalls[0].description).toContain('[增量修复]')
    expect(state.executeCalls[0].description).toContain('上次因运行超时/断流中断')
    expect(state.executeCalls[0].description).toContain('只补完剩余项')
    expect(row.status).toBe('completed')
    const finalTrace = JSON.parse(String(row.trace || '[]'))
    const corrections = finalTrace.filter((e: { event?: string }) => e.event === 'correction')
    expect(corrections).toHaveLength(1)
    expect(corrections[0].mode).toBe('incremental')
    expect(corrections[0].attempt).toBe(1)
  })

  it('reuses an existing worktree across turns via persisted meta.taskBaseShas', async () => {
    seedTask(makeContract(), { status: 'pending' })
    const row = state.rows.get('code')!
    row.workspacePath = seedExistingWorktree()

    await runPipeline()

    expect(state.createWorktreeCalls).toEqual([])
    expect(state.cleanupCalls).toEqual([])
    expect(state.executeCalls.map(c => c.id)).toEqual(['code'])
    expect(row.status).toBe('completed')
  })

  it('fails safe and rebuilds when a persisted worktree baseSha cannot be verified', async () => {
    seedTask(makeContract(), { status: 'pending' })
    const row = state.rows.get('code')!
    row.workspacePath = seedExistingWorktree()
    // Worktree git history no longer matches the persisted baseSha.
    state.baseByTask.set('code', 'c'.repeat(40))

    await runPipeline()

    expect(state.cleanupCalls).toEqual(['code'])
    expect(state.createWorktreeCalls).toEqual(['code'])
    expect(state.executeCalls.map(c => c.id)).toEqual(['code'])
    expect(row.status).toBe('completed')
    // New baseSha was persisted when rebuilding, then cleared once the task completed.
    expect(state.persistedBaseShaHistory.some(h => h.code === 'a'.repeat(39) + '1')).toBe(true)
    expect(state.meta.taskBaseShas.code).toBeUndefined()
  })

  it('clears persisted taskBaseShas when a reset correction destroys the worktree', async () => {
    seedTask(makeContract())
    state.proofs = [
      makeProof({ ok: false, audit: 'fail', failureReasons: ['audit failed'] }),
      makeProof(),
    ]

    await runPipeline()

    expect(state.cleanupCalls).toEqual(['code'])
    expect(state.createWorktreeCalls).toEqual(['code', 'code'])
    expect(state.persistedBaseShaHistory.some(h => h.code === 'a'.repeat(39) + '1')).toBe(true)
    expect(state.persistedBaseShaHistory.some(h => h.code === undefined)).toBe(true)
    expect(state.persistedBaseShaHistory.some(h => h.code === 'a'.repeat(39) + '2')).toBe(true)
    expect(state.meta.taskBaseShas.code).toBeUndefined()
  })

  it('isolates worktree creation failures per task so healthy siblings run and activeBatch stays clean', async () => {
    seedTask(makeContract({ taskId: 'bad' }), { declaredFiles: '["bad.ts"]' })
    seedTask(makeContract({ taskId: 'good' }), { declaredFiles: '["good.ts"]' })
    state.failWorktreeTasks.add('bad')

    await runPipeline()

    expect(state.rows.get('bad')?.status).toBe('failed')
    expect(state.cleanupCalls).toContain('bad')
    expect(state.rows.get('good')?.status).toBe('completed')
    expect(state.executeCalls.map(c => c.id)).toEqual(['good'])
    expect(state.meta.activeBatch).toBeNull()
  })

  it('leaves meta.activeBatch null when every task in a batch fails worktree creation', async () => {
    seedTask(makeContract())
    state.failWorktreeTasks.add('code')

    await runPipeline()

    expect(state.rows.get('code')?.status).toBe('failed')
    expect(state.executeCalls).toHaveLength(0)
    expect(state.meta.activeBatch).toBeNull()
  })

  it('stops on 2nd retry when rephrased blockedReasons hit the same target file and fails fast on explicit out-of-scope blockers (P0-1)', async () => {
    seedTask(makeContract())
    state.proofs = [
      makeProof({
        ok: false,
        commands: [{ command: 'npm run typecheck', cwd: '.', exitCode: 2, durationMs: 10, required: true, outputSummary: 'TS2739' }],
        blockedReasons: ['packages/web/tests/board.test.ts 报 TS2739，暂时无法通过'],
        failureReasons: ['任务报告阻塞原因：packages/web/tests/board.test.ts 报 TS2739'],
      }),
      makeProof({
        ok: false,
        commands: [{ command: 'npm run typecheck', cwd: '.', exitCode: 2, durationMs: 10, required: true, outputSummary: 'TS2739' }],
        blockedReasons: ['第二次重试换了措辞：仍然阻塞在 packages/web/tests/board.test.ts 的 TS2739'],
        failureReasons: ['任务报告阻塞原因：仍然阻塞在 packages/web/tests/board.test.ts'],
      }),
    ]

    await runPipeline()

    // Same normalized fingerprint triggers stop-loss on attempt #2 instead of burning all 3 retries.
    expect(state.executeCalls).toHaveLength(2)
    expect(state.rows.get('code')?.status).toBe('failed')
    const stopEvent = state.events.find(e => e.type === 'task_status' && String(e.content).includes('stop_loss_same_fingerprint'))
    expect(stopEvent).toBeDefined()

    // Reset and test explicit out-of-scope blocker -> immediate fail-fast on attempt #1.
    state.rows.clear()
    state.executeCalls = []
    state.events = []
    state.proofIndex = 0
    seedTask(makeContract())
    state.proofs = [
      makeProof({
        ok: false,
        blockedReasons: ['既有测试 packages/web/tests/board.test.ts 不在 declared_files 允许范围内，无权修改'],
        failureReasons: ['任务报告阻塞原因：无权修改越界文件'],
      }),
    ]

    await runPipeline()

    expect(state.executeCalls).toHaveLength(1)
    expect(state.rows.get('code')?.status).toBe('failed')
    const externalStopEvent = state.events.find(e => e.type === 'task_status' && String(e.content).includes('unrouted_external_blocker'))
    expect(externalStopEvent).toBeDefined()
  })
})
