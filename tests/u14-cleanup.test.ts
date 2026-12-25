import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildTaskProcessNeedles } from '@/lib/adapter/process-tree'
import { destroyTaskWorkspace, retryPendingWorkspaceCleanups } from '@/lib/u14/lifecycle'
import {
  createTaskWorktree,
  ensureSessionWorkspace,
  inspectTaskWorktreeCleanup,
  readMeta,
} from '@/lib/u14/workspace'

describe('U14 Resource Ownership & Lifecycle Cleanup', () => {
  let root: string
  let projectDir: string
  let workspaceRoot: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agenthub-u14-lifecycle-'))
    projectDir = join(root, 'project')
    workspaceRoot = join(root, 'workspaces')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(join(projectDir, 'README.md'), '# baseline\n', 'utf8')
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', workspaceRoot)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('matches Claude-encoded project paths, normalized worktree paths, and task IDs', () => {
    const worktreePath = 'D:\\agenthub-eval-phone-pick-20261126\\workspaces\\5af3affd-d553\\tasks\\6e36a35d-3a08'
    const needles = buildTaskProcessNeedles(worktreePath, '6e36a35d-3a08')
    const mempalaceCmd = 'D:\\python\\python.exe -m mempalace mine C:\\Users\\18387\\.claude\\projects\\D--agenthub-eval-phone-pick-20261126-workspaces-5af3affd-d553-tasks-6e36a35d-3a08 --mode convos'.toLowerCase()

    expect(needles.some(n => mempalaceCmd.includes(n))).toBe(true)
  })

  it('reaps task processes BEFORE worktree removal, enters cleanup_pending on lock failure without failing the task, and succeeds on retry', async () => {
    const sessionId = 'sess-clean-1'
    const taskId = 'task-arch-1'
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const wt = await createTaskWorktree({ sessionId, taskId, dependencies: [], projectDir, workspaceRoot })

    const order: string[] = []
    let locked = true

    const firstAttempt = await destroyTaskWorkspace({
      sessionId,
      taskId,
      workspaceRoot,
      retryDelaysMs: [5, 10],
      hooks: {
        reapProcesses: async () => {
          order.push('reap')
        },
        removeWorktree: async () => {
          order.push('remove')
          if (locked) {
            throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${wt.path}'`), { code: 'EPERM' })
          }
          return inspectTaskWorktreeCleanup({ sessionId, taskId, workspaceRoot })
        },
      },
    })

    // 1. Reaping always runs before removal on every retry attempt.
    expect(order[0]).toBe('reap')
    expect(order[1]).toBe('remove')
    expect(order.filter(x => x === 'reap').length).toBe(3)

    // 2. While locked, status enters cleanup_pending (not clean) and persists in meta.json.
    expect(firstAttempt.ok).toBe(false)
    expect(firstAttempt.status).toBe('cleanup_pending')
    const metaAfterFail = readMeta(sessionId, workspaceRoot)
    expect(metaAfterFail.workspaceState).toBe('cleanup_pending')
    expect(metaAfterFail.taskCleanup?.[taskId]?.state).toBe('cleanup_pending')

    // 3. Once the residual process lock is gone, retryPendingWorkspaceCleanups succeeds and marks clean.
    locked = false
    const retried = await retryPendingWorkspaceCleanups({
      sessionId,
      workspaceRoot,
      retryDelaysMs: [5],
    })
    expect(retried.cleaned).toContain(taskId)
    expect(retried.pending).toEqual([])

    const finalState = inspectTaskWorktreeCleanup({ sessionId, taskId, workspaceRoot })
    expect(finalState).toEqual({
      directoryExists: false,
      registrationExists: false,
      branchExists: false,
    })
    const metaAfterClean = readMeta(sessionId, workspaceRoot)
      expect(metaAfterClean.taskCleanup?.[taskId]?.state).toBe('clean')
    expect(metaAfterClean.workspaceState).not.toBe('cleanup_pending')
  }, 20_000)

  it('does NOT mark a task failed when correction worktree cleanup hits EPERM (enters cleanup_pending instead)', async () => {
    vi.resetModules()
    const { deriveTaskContractFromTask, saveTaskContract } = await import('@/lib/contracts/task-contract')
    const baseContract = deriveTaskContractFromTask({
      id: 'arch-task',
      description: '输出架构设计',
      declaredFiles: ['docs/arch.md'],
      outputSchema: JSON.stringify(['summary:string - 摘要']),
    })
    const hardContract = {
      ...baseContract,
      acceptance: { ...baseContract.acceptance, schemaMode: 'hard' as const },
    }
    const savedContract = saveTaskContract('s-corr', hardContract, workspaceRoot)
    const rows = new Map<string, Record<string, unknown>>()
    rows.set('arch-task', {
      id: 'arch-task',
      sessionId: 's-corr',
      description: '输出架构设计',
      status: 'pending',
      dependencies: '[]',
      declaredFiles: '["docs/arch.md"]',
      assignedAgentId: 'a1',
      cliSessionId: 'cli-old',
      correctionCount: 0,
      trace: JSON.stringify([{
        ts: new Date().toISOString(),
        event: 'contract',
        message: 'contract saved',
        contract: { contractId: 'arch-task', hash: savedContract.hash, version: 1, path: savedContract.path },
      }]),
      result: null,
      outputSchema: JSON.stringify(['summary:string - 摘要']),
      workspacePath: null,
    })

    const wtDir = join(root, 'wt-corr')
    mkdirSync(join(wtDir, 'docs'), { recursive: true })
    writeFileSync(join(wtDir, 'docs', 'arch.md'), '# Arch\n', 'utf8')

    let destroyCalls = 0
    vi.doMock('@/lib/u14/lifecycle', () => ({
      destroyTaskWorkspace: async () => {
        destroyCalls++
        return {
          ok: false,
          status: 'cleanup_pending' as const,
          attempts: 3,
          error: 'EPERM: mempalace holding directory',
          cleanupState: { directoryExists: true, registrationExists: true, branchExists: true },
        }
      },
      retryPendingWorkspaceCleanups: async () => ({ cleaned: [], pending: ['arch-task'] }),
    }))

    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: async () => ({ id: 's-corr', projectDir, permissionMode: 'auto' }),
        },
        task: {
          findMany: async () => structuredClone([...rows.values()]),
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            const row = rows.get(String(where.id))
            if (!row) return { count: 0 }
            if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
            if (where.status && typeof where.status === 'object') {
              const cond = where.status as { in?: string[] }
              if (cond.in && !cond.in.includes(String(row.status))) return { count: 0 }
            }
            Object.assign(row, data)
            return { count: 1 }
          },
          update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const row = rows.get(where.id)
            if (row) Object.assign(row, data)
            return row
          },
        },
        message: { create: async () => ({}) },
        sessionMember: { updateMany: async () => ({ count: 0 }) },
        $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
      },
    }))

    vi.doMock('@/lib/u14/workspace', () => ({
      ensureSessionWorkspace: async () => ({
        sessionId: 's-corr', root: workspaceRoot, integration: join(workspaceRoot, 'integration'),
        tasksDir: join(workspaceRoot, 'tasks'), backupsDir: join(workspaceRoot, 'backups'),
        metaPath: join(workspaceRoot, 'meta.json'), manifestPath: join(workspaceRoot, 'manifest.json'),
        emptyHooksDir: join(workspaceRoot, 'hooks'),
      }),
      createTaskWorktree: async () => ({
        sessionId: 's-corr', taskId: 'arch-task', path: wtDir, branch: 'task/arch-task', baseSha: 'base',
      }),
      commitTaskChanges: async () => 'commit-1',
      getTaskDiff: async () => ({ files: ['docs/arch.md'], diff: '+# Arch' }),
      quarantineUndeclared: () => {},
      copySensitiveEvidence: () => {},
      readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
      writeMeta: () => {},
      git: () => '',
    }))

    vi.doMock('@/lib/orchestrator', () => ({
      executeTaskBatch: async () => ({
        results: new Map([['arch-task', { result: '产出已落盘但审计越界', sessionId: 'cli-new' }]]),
        preloadedIds: [],
        failedTaskIds: [],
        failedTaskReasons: {},
      }),
    }))
    // Phase 2.10 P0: regular proof failures now repair incrementally; audit violation
    // is the reset path that destroys the task worktree (where EPERM cleanup happens).
    vi.doMock('@/lib/services/task-proof', () => ({
      verifyTaskProof: async () => ({
        ok: false,
        contractHash: 'contract-hash',
        diffState: 'changed',
        deliverables: [],
        commands: [],
        schema: 'skipped',
        audit: 'violation',
        blockedReasons: [],
        failureReasons: ['文件边界审计未通过（未声明或敏感文件变更: leaked.ts）'],
        verifiedAt: new Date().toISOString(),
      }),
      saveTaskProof: () => ({ path: join(root, 'proof-arch-task.json'), hash: 'proof-hash' }),
    }))
    vi.doMock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
    vi.doMock('@/lib/orchestrator/state-machine', () => ({
      transitionPhase: async () => ({ ok: true }),
      MAX_CORRECTION_RETRIES: 3,
    }))
    vi.doMock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))
    vi.doMock('@/lib/services/sensitive-paths', () => ({ pickSensitive: () => [] }))

    const { handleExecutionU14 } = await import('@/lib/execution/u14-pipeline')
    await handleExecutionU14(
      '',
      's-corr',
      [{ id: 'a1', name: '文档工程师', systemPrompt: 'sp', platform: 'claude-code', expertise: 'doc', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit']) }],
      () => {},
    )

    expect(destroyCalls).toBeGreaterThanOrEqual(1)
    // Content task MUST NOT be marked failed due to cleanup EPERM!
    expect(rows.get('arch-task')?.status).not.toBe('failed')
    expect(rows.get('arch-task')?.status).toBe('pending')
    const trace = JSON.parse(String(rows.get('arch-task')?.trace || '[]'))
    expect(trace.some((e: { event?: string }) => e.event === 'cleanup')).toBe(true)
  })

  it('architecture guard: no file outside workspace.ts and lifecycle.ts calls removeTaskWorktree* or removeSessionWorkspace directly', () => {
    const srcRoot = fileURLToPath(new URL('../src', import.meta.url))
    const allowed = new Set([
      join(srcRoot, 'lib', 'u14', 'workspace.ts'),
      join(srcRoot, 'lib', 'u14', 'lifecycle.ts'),
    ])
    const walk = (dir: string): string[] => {
      const out: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'generated') continue
          out.push(...walk(full))
        } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
          out.push(full)
        }
      }
      return out
    }

    const directCallers: string[] = []
    for (const file of walk(srcRoot)) {
      if (allowed.has(file)) continue
      const text = readFileSync(file, 'utf8')
      if (/\b(?:removeTaskWorktreeStrict|removeTaskWorktree|removeSessionWorkspace)\s*\(/.test(text)) {
        directCallers.push(file)
      }
    }
    expect(directCallers).toEqual([])
  })

  it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
    'reaps a detached Windows process whose CommandLine has no path/taskId but whose OS CWD pins the worktree',
    async () => {
      const { spawn } = await import('node:child_process')
      const { findWindowsProcessesByCwd, terminateProcessesForTask } = await import('@/lib/adapter/process-tree')

      const wtDir = join(root, 'cwd-pinned-wt')
      mkdirSync(wtDir, { recursive: true })
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
        cwd: wtDir,
        stdio: 'ignore',
        windowsHide: true,
      })
      const pid = child.pid
      expect(pid).toBeDefined()
      try {
        // Give the OS a moment to initialize PEB ProcessParameters
        await new Promise(r => setTimeout(r, 150))
        const hits = await findWindowsProcessesByCwd(wtDir)
        expect(hits).toContain(pid)

        await terminateProcessesForTask(wtDir, 'task-cwd-only-id')
        // Directory must now be removable without EPERM
        rmSync(wtDir, { recursive: true, force: true })
        expect(existsSync(wtDir)).toBe(false)
      } finally {
        try { child.kill('SIGKILL') } catch { /* already reaped */ }
      }
    },
    20_000,
  )
})
