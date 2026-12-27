import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  commitTaskChanges,
  createTaskWorktree,
  ensureSessionWorkspace,
  quarantineUndeclared,
  readMeta,
  writeMeta,
} from '@/lib/u14/workspace'
import { git } from '@/lib/u14/git'
import { reuseNestedNodeModulesFromDependencies } from '@/lib/u14/node-modules'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { countConsecutiveSameProofFailures } from '@/lib/execution/proof-fingerprint'
import { dependencyCommitsFingerprint } from '@/lib/execution/u14/graph-helpers'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.doUnmock('@/lib/db')
  vi.doUnmock('@/lib/orchestrator/state-machine')
  vi.doUnmock('@/lib/services/execution')
  vi.doUnmock('@/lib/u14/workspace')
  vi.doUnmock('@/lib/services/task-proof')
  vi.doUnmock('@/lib/orchestrator')
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 4 })
  }
})

describe('Chassis Batch B — P1-6 U14 Git quarantine/commit/evacuation edge cases', () => {
  it('quarantineUndeclared with baseSha catches and removes undeclared files self-committed by agent', async () => {
    const base = makeTemp('agenthub-b-p16-q-')
    const projectDir = join(base, 'project')
    const wsRoot = join(base, 'ws')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'keep.txt'), 'base\n', 'utf8')

    await ensureSessionWorkspace({ sessionId: 's-q', projectDir, workspaceRoot: wsRoot })
    const wt = await createTaskWorktree({
      sessionId: 's-q',
      taskId: 't1',
      dependencies: [],
      projectDir,
      workspaceRoot: wsRoot,
    })

    // Agent writes an undeclared file AND runs `git commit` itself inside the worktree
    writeFileSync(join(wt.path, 'sneaky.txt'), 'rogue\n', 'utf8')
    git(['-C', wt.path, 'add', 'sneaky.txt'])
    git(['-C', wt.path, 'commit', '-m', 'agent self commit'])

    const qDir = join(wsRoot, 's-q', 'backups', 'undeclared', 't1')
    const undeclared = ['sneaky.txt']
    const res = quarantineUndeclared(wt.path, ['keep.txt'], [], projectDir, qDir, undeclared, undefined, wt.baseSha)

    expect(res.moved).toEqual(['sneaky.txt'])
    expect(existsSync(join(wt.path, 'sneaky.txt'))).toBe(false)
    expect(existsSync(join(qDir, 'sneaky.txt'))).toBe(true)

    // Subsequent commitTaskChanges squashes onto baseSha -> returns baseSha (no rogue file in commit)
    const sha = await commitTaskChanges({ sessionId: 's-q', taskId: 't1', baseSha: wt.baseSha, workspaceRoot: wsRoot })
    expect(sha).toBe(wt.baseSha)
  }, 15_000)

  it('commitTaskChanges recovers from detached HEAD and empty staged diff without throwing', async () => {
    const base = makeTemp('agenthub-b-p16-commit-')
    const projectDir = join(base, 'project')
    const wsRoot = join(base, 'ws')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'a.txt'), 'v1\n', 'utf8')

    await ensureSessionWorkspace({ sessionId: 's-c', projectDir, workspaceRoot: wsRoot })
    const wt = await createTaskWorktree({
      sessionId: 's-c',
      taskId: 't1',
      dependencies: [],
      projectDir,
      workspaceRoot: wsRoot,
    })

    // Detach HEAD and make a change
    git(['-C', wt.path, 'checkout', '--detach', 'HEAD'])
    writeFileSync(join(wt.path, 'a.txt'), 'v2\n', 'utf8')
    const sha = await commitTaskChanges({ sessionId: 's-c', taskId: 't1', baseSha: wt.baseSha, workspaceRoot: wsRoot })
    expect(sha).not.toBe(wt.baseSha)
    expect(git(['-C', wt.path, 'rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('task/t1')

    // Empty nested git repo or zero staged diff must not throw "nothing to commit"
    mkdirSync(join(wt.path, 'empty-nested', '.git'), { recursive: true })
    const sha2 = await commitTaskChanges({ sessionId: 's-c', taskId: 't1', baseSha: wt.baseSha, workspaceRoot: wsRoot })
    expect(sha2).toBeTruthy()
  }, 15_000)

  it('destroyTaskWorkspace preserves prior evacuatedPaths instead of wiping them in Step 1', async () => {
    const base = makeTemp('agenthub-b-p16-evac-')
    const projectDir = join(base, 'project')
    const wsRoot = join(base, 'ws')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'a.txt'), 'v1\n', 'utf8')

    await ensureSessionWorkspace({ sessionId: 's-evac', projectDir, workspaceRoot: wsRoot })
    const oldEvac = join(wsRoot, 's-evac', 'cleanup-pending', 't1-old')
    mkdirSync(oldEvac, { recursive: true })
    writeFileSync(join(oldEvac, 'locked.txt'), 'x', 'utf8')

    const meta = readMeta('s-evac', wsRoot)
    meta.taskCleanup = {
      t1: {
        state: 'cleanup_pending',
        attempts: 1,
        updatedAt: new Date().toISOString(),
        slotFreed: true,
        evacuatedPaths: [oldEvac],
      },
    }
    writeMeta('s-evac', meta, wsRoot)

    // Mock removeWorktree failing so Step 6 writes meta back; prior evacuatedPath must survive if still present
    // Simulate still-locked by inspecting before sweep: here oldEvac is removable so Step 4 sweeps it cleanly!
    const res = await destroyTaskWorkspace({
      sessionId: 's-evac',
      taskId: 't1',
      workspaceRoot: wsRoot,
      retryDelaysMs: [],
      hooks: {
        reapProcesses: async () => {},
        removeWorktree: async () => ({ directoryExists: false, registrationExists: false, branchExists: false }),
      },
    })
    expect(res.ok).toBe(true)
    // Old evacuated dir was actually discovered and swept (previously Step 1 erased evacuatedPaths so oldEvac leaked forever!)
    expect(existsSync(oldEvac)).toBe(false)
  }, 15_000)
})

describe('Chassis Batch B — P1-7 node_modules reverse dependency priority & package.json hash matching', () => {
  it('prefers the newest dependency node_modules matching package.json instead of older ancestor', () => {
    const base = makeTemp('agenthub-b-p17-')
    const tasksDir = join(base, 'tasks')
    const wt = join(tasksDir, 't-target')
    const depOld = join(tasksDir, 't-old')
    const depNew = join(tasksDir, 't-new')

    // Target has v2 package.json
    mkdirSync(join(wt, 'frontend'), { recursive: true })
    writeFileSync(join(wt, 'frontend', 'package.json'), '{"name":"fe","version":"2.0.0"}', 'utf8')

    // Older ancestor has v1 package.json + old node_modules
    mkdirSync(join(depOld, 'frontend', 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(depOld, 'frontend', 'package.json'), '{"name":"fe","version":"1.0.0"}', 'utf8')
    writeFileSync(join(depOld, 'frontend', 'node_modules', 'pkg', 'ver.txt'), 'old-v1', 'utf8')

    // Newer dependency has matching v2 package.json + new node_modules
    mkdirSync(join(depNew, 'frontend', 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(depNew, 'frontend', 'package.json'), '{"name":"fe","version":"2.0.0"}', 'utf8')
    writeFileSync(join(depNew, 'frontend', 'node_modules', 'pkg', 'ver.txt'), 'new-v2', 'utf8')

    reuseNestedNodeModulesFromDependencies({
      worktree: wt,
      dependencyTaskIds: ['t-old', 't-new'],
      tasksDir,
      maxBytes: 10_000_000,
    })

    expect(readFileSync(join(wt, 'frontend', 'node_modules', 'pkg', 'ver.txt'), 'utf8')).toBe('new-v2')
  })
})

describe('Chassis Batch B — P1-8 stop-loss streak reset on redo / invalidation', () => {
  it('breaks consecutive same-fingerprint proof failure streak after redo or invalidated review', () => {
    const traceWithRedo = JSON.stringify([
      { ts: 't1', event: 'proof', fingerprint: 'cmd:pytest:exit=1', proof: { ok: false } },
      { ts: 't2', event: 'redo', message: 'manual redo reset' },
    ])
    expect(countConsecutiveSameProofFailures(traceWithRedo, 'cmd:pytest:exit=1')).toBe(0)

    const traceWithInvalidated = JSON.stringify([
      { ts: 't1', event: 'proof', fingerprint: 'cmd:pytest:exit=1', proof: { ok: false } },
      { ts: 't2', event: 'review', status: 'invalidated' },
    ])
    expect(countConsecutiveSameProofFailures(traceWithInvalidated, 'cmd:pytest:exit=1')).toBe(0)

    const traceWithoutReset = JSON.stringify([
      { ts: 't1', event: 'proof', fingerprint: 'cmd:pytest:exit=1', proof: { ok: false } },
      { ts: 't2', event: 'correction', message: 'retry' },
    ])
    expect(countConsecutiveSameProofFailures(traceWithoutReset, 'cmd:pytest:exit=1')).toBe(1)
  })
})

describe('Chassis Batch B — P0-7 & P0-8 Accept/Reject/Rollback real Git transactions', () => {
  let base: string
  let projectDir: string
  let wsRoot: string
  const rows = new Map<string, Record<string, unknown>>()

  beforeEach(() => {
    base = makeTemp('agenthub-b-actions-')
    projectDir = join(base, 'project')
    wsRoot = join(base, 'ws')
    mkdirSync(projectDir, { recursive: true })
    rows.clear()
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', wsRoot)
  })

  async function loadActionsWithMockDb() {
    vi.resetModules()
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: async () => ({ id: 's-act', projectDir, phase: 'execution' }),
        },
        task: {
          findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id) ? structuredClone(rows.get(where.id)) : null,
          findMany: async () => structuredClone([...rows.values()]),
          update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const row = rows.get(where.id)
            if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' })
            Object.assign(row, data)
            return structuredClone(row)
          },
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            const row = rows.get(String(where.id))
            if (!row) return { count: 0 }
            if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
            Object.assign(row, data)
            return { count: 1 }
          },
        },
      },
    }))
    vi.doMock('@/lib/orchestrator/state-machine', () => ({
      transitionPhase: async () => ({ ok: true }),
    }))
    return import('@/lib/u14/actions')
  }

  it('P0-7: refuses accept/reject on non-completed task without leaving OPERATION_PENDING deadlock', async () => {
    writeFileSync(join(projectDir, 'a.txt'), 'base\n', 'utf8')
    await ensureSessionWorkspace({ sessionId: 's-act', projectDir, workspaceRoot: wsRoot })
    const wt = await createTaskWorktree({ sessionId: 's-act', taskId: 't1', dependencies: [], projectDir, workspaceRoot: wsRoot })
    writeFileSync(join(wt.path, 'a.txt'), 'edited\n', 'utf8')
    const commitSha = await commitTaskChanges({ sessionId: 's-act', taskId: 't1', baseSha: wt.baseSha, workspaceRoot: wsRoot })

    // Task was rolled back / reset to pending, yet stale review: pending exists
    rows.set('t1', {
      id: 't1',
      sessionId: 's-act',
      status: 'pending',
      dependencies: '[]',
      workspacePath: wt.path,
      trace: JSON.stringify([{
        ts: 't0', event: 'review', status: 'pending',
        baseSha: wt.baseSha, commitSha, branch: wt.branch, files: ['a.txt'], declaredFiles: ['a.txt'],
      }]),
    })

    const { acceptTask, rejectTask, ReviewActionError } = await loadActionsWithMockDb()

    await expect(acceptTask('s-act', 't1')).rejects.toMatchObject({ code: 'ACCEPT_PRECONDITION' })
    expect(readMeta('s-act', wsRoot).operation).toBeNull()
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('base\n')

    const rejectErr = await rejectTask('s-act', 't1').catch(e => e)
    expect(rejectErr).toBeInstanceOf(ReviewActionError)
    expect(rejectErr.code).toBe('REJECT_PRECONDITION')
    // Must NOT leave meta.operation stuck in prepared!
    expect(readMeta('s-act', wsRoot).operation).toBeNull()
  }, 15_000)

  it('P0-8: acceptTask writes merged HEAD on 3-way merge, handles zero-change Accept, and rollback preserves retained sibling edits', async () => {
    writeFileSync(join(projectDir, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n', 'utf8')
    await ensureSessionWorkspace({ sessionId: 's-act', projectDir, workspaceRoot: wsRoot })

    // Task A edits top of shared.txt; Task B edits bottom of shared.txt (both off baseline)
    const wtA = await createTaskWorktree({ sessionId: 's-act', taskId: 'tA', dependencies: [], projectDir, workspaceRoot: wsRoot })
    const wtB = await createTaskWorktree({ sessionId: 's-act', taskId: 'tB', dependencies: [], projectDir, workspaceRoot: wsRoot })
    const wtZero = await createTaskWorktree({ sessionId: 's-act', taskId: 'tZero', dependencies: [], projectDir, workspaceRoot: wsRoot })

    writeFileSync(join(wtA.path, 'shared.txt'), 'LINE1-A\nline2\nline3\nline4\nline5\n', 'utf8')
    const shaA = await commitTaskChanges({ sessionId: 's-act', taskId: 'tA', baseSha: wtA.baseSha, workspaceRoot: wsRoot })

    writeFileSync(join(wtB.path, 'shared.txt'), 'line1\nline2\nline3\nline4\nLINE5-B\n', 'utf8')
    const shaB = await commitTaskChanges({ sessionId: 's-act', taskId: 'tB', baseSha: wtB.baseSha, workspaceRoot: wsRoot })

    // Zero-change task: commitSha === baseSha
    const shaZero = await commitTaskChanges({ sessionId: 's-act', taskId: 'tZero', baseSha: wtZero.baseSha, workspaceRoot: wsRoot })
    expect(shaZero).toBe(wtZero.baseSha)

    rows.set('tA', {
      id: 'tA', sessionId: 's-act', status: 'completed', dependencies: '[]', workspacePath: wtA.path,
      trace: JSON.stringify([{ ts: 't0', event: 'review', status: 'pending', baseSha: wtA.baseSha, commitSha: shaA, branch: wtA.branch, files: ['shared.txt'], declaredFiles: ['shared.txt'] }]),
    })
    rows.set('tB', {
      id: 'tB', sessionId: 's-act', status: 'completed', dependencies: '[]', workspacePath: wtB.path,
      trace: JSON.stringify([{ ts: 't0', event: 'review', status: 'pending', baseSha: wtB.baseSha, commitSha: shaB, branch: wtB.branch, files: ['shared.txt'], declaredFiles: ['shared.txt'] }]),
    })
    rows.set('tZero', {
      id: 'tZero', sessionId: 's-act', status: 'completed', dependencies: '[]', workspacePath: wtZero.path,
      trace: JSON.stringify([{ ts: 't0', event: 'review', status: 'pending', baseSha: wtZero.baseSha, commitSha: shaZero, branch: wtZero.branch, files: [], declaredFiles: ['shared.txt'] }]),
    })

    const { acceptTask, rollbackTask } = await loadActionsWithMockDb()

    // Accept A, then Accept B (force=true for 3-way merge of non-overlapping hunks on same file)
    await acceptTask('s-act', 'tA')
    await acceptTask('s-act', 'tB', { force: true })
    // Merged HEAD must contain BOTH A's line1 AND B's line5!
    const mergedContent = readFileSync(join(projectDir, 'shared.txt'), 'utf8')
    expect(mergedContent).toContain('LINE1-A')
    expect(mergedContent).toContain('LINE5-B')

    // Zero-change Accept must succeed cleanly instead of throwing MERGE_CONFLICT
    await expect(acceptTask('s-act', 'tZero')).resolves.toMatchObject({ recoveryPending: false })

    // Rollback A -> rebuilds accepted with B still applied, so projectDir keeps LINE5-B and reverts LINE1-A!
    await rollbackTask('s-act', 'tA')
    const afterRollback = readFileSync(join(projectDir, 'shared.txt'), 'utf8')
    expect(afterRollback).toContain('line1')
    expect(afterRollback).not.toContain('LINE1-A')
    expect(afterRollback).toContain('LINE5-B')
    expect(readMeta('s-act', wsRoot).operation).toBeNull()
  }, 20_000)
})

describe('Chassis Batch B — P0-9 & P0-11 redo transitive unlock, dependency fingerprint, GET lock guard', () => {
  it('computes distinct dependencyCommitsFingerprint when upstream commitSha changes', () => {
    const fp1 = dependencyCommitsFingerprint([{ taskId: 'be', commitSha: 'aaa111' }])
    const fp2 = dependencyCommitsFingerprint([{ taskId: 'be', commitSha: 'bbb222' }])
    expect(fp1).not.toBe(fp2)
  })

  it('P0-11: GET /api/sessions/[id] skips 5-min stuck-task reset while session lock is active', async () => {
    vi.resetModules()
    const updateMany = vi.fn().mockResolvedValue({ count: 1 })
    const findMany = vi.fn().mockResolvedValue([{ id: 't-stuck' }])
    const oldDate = new Date(Date.now() - 10 * 60 * 1000)
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: vi.fn().mockResolvedValue({
            id: 's-locked-get',
            members: [],
            messages: [],
            tasks: [{ id: 't-stuck', status: 'reviewing', updatedAt: oldDate }],
          }),
        },
        task: { findMany, updateMany },
      },
    }))
    const { acquireSessionLock } = await import('@/lib/session-lock')
    const { GET } = await import('@/app/api/sessions/[id]/route')
    const release = await acquireSessionLock('s-locked-get')
    try {
      const res = await GET(new Request('http://localhost/api/sessions/s-locked-get'), {
        params: Promise.resolve({ id: 's-locked-get' }),
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.recoveredTaskCount).toBe(0)
      expect(json.tasks[0].status).toBe('reviewing')
      expect(updateMany).not.toHaveBeenCalled()
    } finally {
      release()
    }
  })

  it('P0-9 & P1-8: redo unlocks transitive blocked descendants A->B->C and does not corrupt disk contract on CAS 409', async () => {
    vi.resetModules()
    const wsRoot = makeTemp('agenthub-b-redo-')
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', wsRoot)
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'off')

    const { saveTaskContract, loadTaskContract } = await import('@/lib/contracts/task-contract')
    const origContract = {
      version: 1 as const,
      taskId: 'tA',
      requirementIds: ['r1'],
      intent: { goal: 'task A', nonGoals: [] },
      capabilities: { requiredTools: ['Read', 'Write'], allowedPaths: ['a.ts'], allowNetwork: false, allowBackgroundProcesses: false },
      deliverables: [{ path: 'a.ts', kind: 'file' as const, required: true, mustChange: true }],
      acceptance: { commands: [], schemaMode: 'soft' as const, allowNoChange: false },
      budget: { maxCorrections: 3, deadlineMs: 60_000 },
      cleanup: { worktree: true, terminateProcesses: true },
    }
    const saved = saveTaskContract('s-redo', origContract, wsRoot)

    const taskState = new Map<string, Record<string, unknown>>([
      ['tA', { id: 'tA', sessionId: 's-redo', status: 'failed', description: 'A', dependencies: '[]', declaredFiles: '["a.ts"]', assignedAgentId: null, assignedAgent: null, trace: JSON.stringify([{ ts: 't0', event: 'contract', contract: { contractId: 'tA', hash: saved.hash, version: 1, path: saved.path } }]) }],
      ['tB', { id: 'tB', sessionId: 's-redo', status: 'blocked', description: 'B', dependencies: '["tA"]', declaredFiles: '["b.ts"]', assignedAgentId: null, trace: '[]' }],
      ['tC', { id: 'tC', sessionId: 's-redo', status: 'blocked', description: 'C', dependencies: '["tB"]', declaredFiles: '["c.ts"]', assignedAgentId: null, trace: '[]' }],
    ])

    let forceCasFail = true
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: async () => ({ id: 's-redo', phase: 'execution', phaseStep: '' }),
          updateMany: async () => ({ count: 1 }),
        },
        task: {
          findUnique: async ({ where }: { where: { id: string } }) => taskState.get(where.id) ? structuredClone(taskState.get(where.id)) : null,
          findMany: async () => structuredClone([...taskState.values()]),
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            if (forceCasFail && where.id === 'tA') return { count: 0 }
            const row = taskState.get(String(where.id))
            if (!row) return { count: 0 }
            if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
            Object.assign(row, data)
            return { count: 1 }
          },
        },
        sessionMember: { updateMany: async () => ({ count: 0 }) },
        $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
      },
    }))
    vi.doMock('@/lib/services/execution', () => ({ handleExecution: vi.fn() }))

    const { POST } = await import('@/app/api/sessions/[id]/tasks/[taskId]/redo/route')

    // 1. CAS failure must return 409 and leave disk contract untouched!
    const res409 = await POST(
      new Request('http://localhost/api/sessions/s-redo/tasks/tA/redo', {
        method: 'POST',
        body: JSON.stringify({ declaredFiles: ['a.ts', 'a2.ts'] }),
        headers: { 'Content-Type': 'application/json' },
      }),
      { params: Promise.resolve({ id: 's-redo', taskId: 'tA' }) },
    )
    expect(res409.status).toBe(409)
    expect(loadTaskContract('s-redo', 'tA', wsRoot)?.capabilities.allowedPaths).toEqual(['a.ts'])

    // 2. Successful redo unlocks BOTH tB and transitive descendant tC!
    forceCasFail = false
    const res200 = await POST(
      new Request('http://localhost/api/sessions/s-redo/tasks/tA/redo', {
        method: 'POST',
        body: JSON.stringify({ declaredFiles: ['a.ts', 'a2.ts'] }),
        headers: { 'Content-Type': 'application/json' },
      }),
      { params: Promise.resolve({ id: 's-redo', taskId: 'tA' }) },
    )
    expect(res200.status).toBe(200)
    expect(taskState.get('tB')?.status).toBe('pending')
    expect(taskState.get('tC')?.status).toBe('pending')
    expect(loadTaskContract('s-redo', 'tA', wsRoot)?.capabilities.allowedPaths).toEqual(['a.ts', 'a2.ts'])
  })

  it('P0-9: verification rollback and 2B blocked rollback both refuse already-accepted upstream tasks', async () => {
    vi.resetModules()
    const wsRoot = makeTemp('agenthub-b-accepted-guard-')
    const invalidateSpy = vi.fn()
    vi.doMock('@/lib/services/cli-session', () => ({ invalidateCliSession: invalidateSpy }))
    vi.doMock('@/lib/db', () => ({ prisma: { task: { updateMany: vi.fn() }, message: { create: vi.fn() } } }))

    const { resetUpstreamForVerificationFailure, resetUpstreamForBlockedTask } =
      await import('@/lib/execution/u14/verification-rollback')

    const acceptedUpstream = {
      id: 'task-be',
      description: 'Backend API',
      status: 'completed',
      dependencies: '[]',
      declaredFiles: '["api.py"]',
      assignedAgentId: 'a1',
      correctionCount: 0,
      result: 'done',
      workspacePath: null,
      trace: JSON.stringify([{ ts: 't0', event: 'review', status: 'accepted', baseSha: 'b', commitSha: 'c' }]),
    }
    const verifyTask = {
      id: 'verify-1',
      description: 'Verify',
      status: 'failed',
      dependencies: '["task-be"]',
      declaredFiles: '[]',
      assignedAgentId: 'a2',
      correctionCount: 0,
      result: 'VERIFY_TARGETS: {"failedTasks":[{"taskId":"task-be","reason":"mismatch"}]}\nVERIFY_RESULT: FAIL',
      workspacePath: null,
      trace: '[]',
    }
    const blockedDownstream = {
      id: 'task-fe',
      description: 'Frontend',
      status: 'reviewing',
      dependencies: '["task-be"]',
      declaredFiles: '["ui.tsx"]',
      assignedAgentId: 'a3',
      correctionCount: 0,
      result: '{"blocked_reason":"api.py missing field","blocked_targets":[{"taskId":"task-be"}]}',
      workspacePath: null,
      trace: '[]',
    }

    const verRes = await resetUpstreamForVerificationFailure({
      sessionId: 's-acc',
      workspaceRoot: wsRoot,
      tasks: [acceptedUpstream, verifyTask],
      verification: { status: 'fail', failedTaskIds: ['verify-1'], waitingTaskIds: [], decisions: [] },
      allResults: new Map(),
      reviews: new Map(),
      cleanupDeferredTaskIds: new Set(),
      sendEvent: vi.fn(),
    })
    expect(verRes).toBe(false)

    const blockedRes = await resetUpstreamForBlockedTask({
      sessionId: 's-acc',
      workspaceRoot: wsRoot,
      blockedTask: blockedDownstream,
      blockedReasons: ['api.py missing field'],
      result: blockedDownstream.result,
      tasks: [acceptedUpstream, blockedDownstream],
      allResults: new Map(),
      reviews: new Map(),
      cleanupDeferredTaskIds: new Set(),
      sendEvent: vi.fn(),
    })
    expect(blockedRes).toBe(false)
    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(acceptedUpstream.status).toBe('completed')
  })

  it('P0-10: processBatchReviewAndCompletion isolates a single-task throw so healthy sibling completes', async () => {
    vi.resetModules()
    const wsRoot = makeTemp('agenthub-b-p010-iso-')
    const projectDir = join(wsRoot, 'proj')
    mkdirSync(projectDir, { recursive: true })
    const wtA = join(wsRoot, 'wtA')
    const wtB = join(wsRoot, 'wtB')
    mkdirSync(wtA, { recursive: true })
    mkdirSync(wtB, { recursive: true })
    writeFileSync(join(wtB, 'b.txt'), 'ok', 'utf8')

    const statusById = new Map<string, string>([['tA', 'in_progress'], ['tB', 'in_progress']])
    vi.doMock('@/lib/db', () => ({
      prisma: {
        task: {
          updateMany: async ({ where, data }: { where: { id: string }; data: { status?: string } }) => {
            if (data.status) statusById.set(where.id, data.status)
            return { count: 1 }
          },
        },
        message: { create: vi.fn() },
      },
    }))
    vi.doMock('@/lib/u14/workspace', async importOriginal => {
      const actual = await importOriginal<typeof import('@/lib/u14/workspace')>()
      return {
        ...actual,
        quarantineUndeclared: vi.fn(),
        commitTaskChanges: async ({ taskId }: { taskId: string }) => {
          if (taskId === 'tA') throw new Error('simulated git lock error on tA')
          return 'commit-b'
        },
        getTaskDiff: async () => ({ files: ['b.txt'], diff: 'diff --git a/b.txt b/b.txt' }),
      }
    })
    vi.doMock('@/lib/execution/u14/graph-helpers', async importOriginal => {
      const actual = await importOriginal<typeof import('@/lib/execution/u14/graph-helpers')>()
      return {
        ...actual,
        changedPaths: () => ['b.txt'],
      }
    })
    vi.doMock('@/lib/services/task-proof', async importOriginal => {
      const actual = await importOriginal<typeof import('@/lib/services/task-proof')>()
      return {
        ...actual,
        verifyTaskProof: async () => ({
          ok: true,
          contractHash: 'h',
          diffState: 'changed' as const,
          deliverables: [],
          commands: [],
          schema: 'skipped' as const,
          audit: 'pass' as const,
          blockedReasons: [],
          failureReasons: [],
          verifiedAt: new Date().toISOString(),
        }),
      }
    })

    const { processBatchReviewAndCompletion } = await import('@/lib/execution/u14/task-review-stage')
    const makeContract = (id: string, file: string) => ({
      version: 1 as const,
      taskId: id,
      requirementIds: ['r1'],
      intent: { goal: id, nonGoals: [] },
      capabilities: { requiredTools: ['Write'], allowedPaths: [file], allowNetwork: false, allowBackgroundProcesses: false },
      deliverables: [{ path: file, kind: 'file' as const, required: true, mustChange: true }],
      acceptance: { commands: [], schemaMode: 'soft' as const, allowNoChange: false },
      budget: { maxCorrections: 2, deadlineMs: 60_000 },
      cleanup: { worktree: true, terminateProcesses: true },
    })

    const taskA = { id: 'tA', description: 'A', status: 'in_progress', dependencies: '[]', declaredFiles: '["a.txt"]', assignedAgentId: 'a1', correctionCount: 0, trace: '[]', workspacePath: wtA }
    const taskB = { id: 'tB', description: 'B', status: 'in_progress', dependencies: '[]', declaredFiles: '["b.txt"]', assignedAgentId: 'a1', correctionCount: 0, trace: '[]', workspacePath: wtB }

    await processBatchReviewAndCompletion({
      sessionId: 's-iso',
      projectDir,
      workspaceRoot: wsRoot,
      batchIds: ['tA', 'tB'],
      tasks: [taskA, taskB],
      worktreeInfo: new Map([
        ['tA', { path: wtA, baseSha: 'base', branch: 'task/tA' }],
        ['tB', { path: wtB, baseSha: 'base', branch: 'task/tB' }],
      ]),
      contractByTaskId: new Map([
        ['tA', makeContract('tA', 'a.txt')],
        ['tB', makeContract('tB', 'b.txt')],
      ]),
      batchResults: {
        results: new Map([
          ['tA', { result: 'ok A', sessionId: 'cA' }],
          ['tB', { result: 'ok B', sessionId: 'cB' }],
        ]),
        failedTaskIds: [],
        failedTaskReasons: {},
      },
      allResults: new Map(),
      reviews: new Map(),
      cleanupDeferredTaskIds: new Set(),
      sendEvent: vi.fn(),
    })

    expect(taskA.status).toBe('failed')
    expect(statusById.get('tA')).toBe('failed')
    expect(taskB.status).toBe('completed')
    expect(statusById.get('tB')).toBe('completed')
  })

  it('P0-10: SessionCancelledError during batch resets only unfinished tasks and preserves completed sibling worktree', async () => {
    vi.resetModules()
    const base = makeTemp('agenthub-b-p010-stop-')
    const projectDir = join(base, 'project')
    const wsRoot = join(base, 'ws')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'seed.txt'), 'init', 'utf8')
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', wsRoot)

    const { ensureSessionWorkspace: ensureWs, createTaskWorktree: createWt, readMeta: readM } =
      await import('@/lib/u14/workspace')
    const { saveTaskContract } = await import('@/lib/contracts/task-contract')
    const { SessionCancelledError } = await import('@/lib/cancellation')

    await ensureWs({ sessionId: 's-stop', projectDir, workspaceRoot: wsRoot })
    const completedWt = await createWt({ sessionId: 's-stop', taskId: 't-done', dependencies: [], projectDir, workspaceRoot: wsRoot })

    const makeContract = (id: string, file: string) => saveTaskContract('s-stop', {
      version: 1,
      taskId: id,
      requirementIds: ['r1'],
      intent: { goal: id, nonGoals: [] },
      capabilities: { requiredTools: ['Write'], allowedPaths: [file], allowNetwork: false, allowBackgroundProcesses: false },
      deliverables: [{ path: file, kind: 'file', required: true, mustChange: true }],
      acceptance: { commands: [], schemaMode: 'soft', allowNoChange: false },
      budget: { maxCorrections: 2, deadlineMs: 60_000 },
      cleanup: { worktree: true, terminateProcesses: true },
    }, wsRoot)

    const cDone = makeContract('t-done', 'done.txt')
    const cRun = makeContract('t-run', 'run.txt')

    const dbTasks = new Map<string, Record<string, unknown>>([
      ['t-done', {
        id: 't-done', sessionId: 's-stop', description: 'Already done', status: 'pending',
        dependencies: '[]', declaredFiles: '["done.txt"]', assignedAgentId: 'a1', correctionCount: 0,
        workspacePath: completedWt.path,
        trace: JSON.stringify([{ ts: 't0', event: 'contract', contract: { contractId: 't-done', hash: cDone.hash, version: 1, path: cDone.path } }]),
      }],
      ['t-run', {
        id: 't-run', sessionId: 's-stop', description: 'Running', status: 'pending',
        dependencies: '[]', declaredFiles: '["run.txt"]', assignedAgentId: 'a1', correctionCount: 0,
        workspacePath: null,
        trace: JSON.stringify([{ ts: 't0', event: 'contract', contract: { contractId: 't-run', hash: cRun.hash, version: 1, path: cRun.path } }]),
      }],
    ])

    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: { findUnique: async () => ({ id: 's-stop', projectDir, permissionMode: 'auto' }) },
        task: {
          findMany: async () => structuredClone([...dbTasks.values()]),
          update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            Object.assign(dbTasks.get(where.id)!, data)
            return structuredClone(dbTasks.get(where.id)!)
          },
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            const row = dbTasks.get(String(where.id))
            if (!row) return { count: 0 }
            const cond = where.status as string | { in?: string[] } | undefined
            if (typeof cond === 'string' && row.status !== cond) return { count: 0 }
            if (cond && typeof cond === 'object' && Array.isArray(cond.in) && !cond.in.includes(String(row.status))) {
              return { count: 0 }
            }
            Object.assign(row, data)
            return { count: 1 }
          },
        },
      },
    }))
    vi.doMock('@/lib/orchestrator', () => ({
      executeTaskBatch: async () => {
        // Simulate t-done already reaching completed before Stop interrupts t-run
        dbTasks.get('t-done')!.status = 'completed'
        throw new SessionCancelledError('s-stop')
      },
    }))

    const { handleExecutionU14 } = await import('@/lib/execution/u14-pipeline')
    await handleExecutionU14('go', 's-stop', [{ id: 'a1', name: 'dev', platform: 'opencode', tools: ['Read', 'Write'] }], vi.fn())

    // t-run was interrupted -> reset to pending (NOT failed!), activeBatch cleared
    expect(dbTasks.get('t-run')?.status).toBe('pending')
    expect(readM('s-stop', wsRoot).activeBatch).toBeNull()
    // t-done had already reached completed -> its status & worktree MUST survive Stop!
    expect(dbTasks.get('t-done')?.status).toBe('completed')
    expect(existsSync(completedWt.path)).toBe(true)
  }, 15_000)
})

describe('Chassis Batch B — P1-13 reconcileU14Workspaces error isolation & invalidated rollback descendants', () => {
  it('isolates a failing session and marks rollback descendants invalidated (not pending)', async () => {
    vi.resetModules()
    const base = makeTemp('agenthub-b-p113-')
    const wsRoot = join(base, 'ws')
    const projA = join(base, 'projA')
    const projB = join(base, 'projB')
    mkdirSync(projA, { recursive: true })
    mkdirSync(projB, { recursive: true })
    writeFileSync(join(projA, 'a.txt'), 'a', 'utf8')
    writeFileSync(join(projB, 'b.txt'), 'b', 'utf8')
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', wsRoot)

    await ensureSessionWorkspace({ sessionId: 's-bad', projectDir: projA, workspaceRoot: wsRoot })
    await ensureSessionWorkspace({ sessionId: 's-good', projectDir: projB, workspaceRoot: wsRoot })

    const metaBad = readMeta('s-bad', wsRoot)
    metaBad.operation = { type: 'accept', stage: 'applied', taskId: 't-boom', projectDir: projA }
    writeMeta('s-bad', metaBad, wsRoot)

    const metaGood = readMeta('s-good', wsRoot)
    metaGood.operation = {
      type: 'rollback',
      stage: 'applied',
      taskId: 't-root',
      affectedIds: ['t-root'],
      descendantIds: ['t-desc', 't-missing'],
      projectDir: projB,
    }
    writeMeta('s-good', metaGood, wsRoot)

    const descRow = {
      id: 't-desc',
      status: 'completed',
      trace: JSON.stringify([{ ts: 't0', event: 'review', status: 'pending', baseSha: 'b', commitSha: 'c' }]),
    }

    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: async ({ where }: { where: { id: string } }) => {
            if (where.id === 's-bad') throw new Error('simulated DB failure for s-bad')
            return { id: 's-good', projectDir: projB, phase: 'execution' }
          },
        },
        task: {
          findUnique: async ({ where }: { where: { id: string } }) => {
            if (where.id === 't-desc') return structuredClone(descRow)
            if (where.id === 't-root') return { id: 't-root', trace: '[]' }
            return null // t-missing does not exist -> must not throw P2025!
          },
          update: async () => ({}),
          updateMany: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            if (where.id === 't-desc') Object.assign(descRow, data)
            return { count: 1 }
          },
        },
      },
    }))
    vi.doMock('@/lib/orchestrator/state-machine', () => ({
      transitionPhase: async () => ({ ok: true }),
    }))

    const { reconcileU14Workspaces } = await import('@/lib/u14/reconcile')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(reconcileU14Workspaces(new Set(['s-bad', 's-good']))).resolves.toBeUndefined()
      expect(readMeta('s-good', wsRoot).operation).toBeNull()
      expect(descRow.status).toBe('blocked')
      // Descendant review MUST be invalidated, NEVER reset to pending!
      expect(descRow.trace).toContain('"status":"invalidated"')
      expect(descRow.trace).not.toContain('"status":"pending"')
    } finally {
      warn.mockRestore()
    }
  }, 15_000)
})
