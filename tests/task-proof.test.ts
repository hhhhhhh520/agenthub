import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TaskContract } from '@/lib/contracts/task-contract'
import { computeContractHash, saveTaskContract } from '@/lib/contracts/task-contract'
import { saveTaskProof, verifyTaskProof } from '@/lib/services/task-proof'
import { structuredMonitorVerdict } from '@/lib/services/structured-monitor'

function buildContract(overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    version: 1,
    taskId: 'task-pm',
    requirementIds: ['req-1'],
    intent: {
      goal: '产出需求规格文档',
      nonGoals: [],
    },
    capabilities: {
      requiredTools: ['Read', 'Write'],
      allowedPaths: ['docs/requirements.md'],
      allowNetwork: false,
      allowBackgroundProcesses: false,
    },
    deliverables: [
      { path: 'docs/requirements.md', kind: 'file', required: true, mustChange: true },
    ],
    acceptance: {
      commands: [],
      schemaMode: 'hard',
      allowNoChange: false,
    },
    budget: {
      maxCorrections: 3,
      deadlineMs: 300_000,
    },
    cleanup: {
      worktree: true,
      terminateProcesses: true,
    },
    ...overrides,
  }
}

describe('Proof of Done & Tri-state Empty Diff', () => {
  let tempRoot: string
  let worktree: string
  let workspaceRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-proof-test-'))
    worktree = join(tempRoot, 'wt')
    workspaceRoot = join(tempRoot, 'workspaces')
    mkdirSync(worktree, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('refuses completion when required deliverable file is missing on disk or untouched', async () => {
    const contract = buildContract()
    const proof = await verifyTaskProof({
      contract,
      worktree,
      baseSha: 'base',
      commitSha: 'base',
      result: '已完成梳理。\n```json\n{"spec_status":"ready","blocked_reason":""}\n```',
      outputSchema: JSON.stringify(['spec_status:string - 状态', 'blocked_reason:string - 阻塞原因']),
      changedFiles: [],
    })

    expect(proof.ok).toBe(false)
    expect(proof.diffState).toBe('no_change')
    expect(proof.deliverables).toEqual([
      expect.objectContaining({ path: 'docs/requirements.md', exists: false, changed: false }),
    ])
    expect(proof.failureReasons.join(' | ')).toContain('docs/requirements.md')
  })

  it('refuses completion when blocked_reason in result JSON is non-empty even if allowNoChange is true', async () => {
    const contract = buildContract({
      deliverables: [],
      capabilities: {
        requiredTools: ['Read'],
        allowedPaths: [],
        allowNetwork: false,
        allowBackgroundProcesses: false,
      },
      acceptance: {
        commands: [],
        schemaMode: 'hard',
        allowNoChange: true,
      },
    })

    const proof = await verifyTaskProof({
      contract,
      worktree,
      baseSha: 'base',
      commitSha: 'base',
      result: '无法写入文件。\n```json\n{"spec_status":"blocked","blocked_reason":"当前会话无文件写入工具且 shell 权限被拒绝"}\n```',
      outputSchema: JSON.stringify(['spec_status:string - 状态', 'blocked_reason:string - 阻塞原因']),
      changedFiles: [],
    })

    expect(proof.ok).toBe(false)
    expect(proof.blockedReasons).toEqual(['当前会话无文件写入工具且 shell 权限被拒绝'])
  })

  it('enforces tri-state empty diff: audit_unavailable vs no_change vs explicit allowNoChange', async () => {
    // 1. audit_unavailable -> not treated as content violation, reports audit_unavailable
    const unavailableMonitor = structuredMonitorVerdict({
      declaredFiles: ['docs/requirements.md'],
      changedFiles: [],
      diffState: 'audit_unavailable',
      allowNoChange: false,
      schemaCheck: { valid: true, status: 'ok', missingFields: [], message: '' },
    })
    expect(unavailableMonitor.verdict).toBe('audit_unavailable')
    expect(unavailableMonitor.signals).toHaveLength(0)

    // 2. no_change with allowNoChange=false -> must trigger correction / fail proof
    const noChangeMonitor = structuredMonitorVerdict({
      declaredFiles: ['docs/requirements.md'],
      changedFiles: [],
      diffState: 'no_change',
      allowNoChange: false,
      schemaCheck: { valid: true, status: 'ok', missingFields: [], message: '' },
    })
    expect(noChangeMonitor.verdict).toBe('correction')
    expect(noChangeMonitor.signals[0]?.kind).toBe('declared_files_untouched')

    // 3. explicit allowNoChange=true with no required files -> allowed zero-change completion
    const readOnlyContract = buildContract({
      deliverables: [],
      capabilities: {
        requiredTools: ['Read'],
        allowedPaths: [],
        allowNetwork: false,
        allowBackgroundProcesses: false,
      },
      acceptance: {
        commands: [],
        schemaMode: 'none',
        allowNoChange: true,
      },
    })
    const allowedProof = await verifyTaskProof({
      contract: readOnlyContract,
      worktree,
      baseSha: 'base',
      commitSha: 'base',
      result: '评审通过，无阻塞问题。',
      changedFiles: [],
    })
    expect(allowedProof.ok).toBe(true)
    expect(allowedProof.diffState).toBe('no_change')
  })

  it('executes acceptance commands in worktree, captures real exit codes, and writes proof.json', async () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'requirements.md'), '# Requirements\n', 'utf8')
    writeFileSync(join(worktree, 'check.mjs'), 'process.exit(0)\n', 'utf8')

    const passingContract = buildContract({
      capabilities: {
        requiredTools: ['Read', 'Write', 'Bash'],
        allowedPaths: ['docs/requirements.md', 'check.mjs'],
        allowNetwork: false,
        allowBackgroundProcesses: false,
      },
      acceptance: {
        commands: [
          { cwd: '.', command: process.execPath, args: ['check.mjs'], timeoutMs: 10_000, required: true },
        ],
        schemaMode: 'hard',
        allowNoChange: false,
      },
    })

    const passProof = await verifyTaskProof({
      contract: passingContract,
      worktree,
      baseSha: 'base',
      commitSha: 'commit-1',
      result: '已完成。\n```json\n{"spec_status":"ready"}\n```',
      outputSchema: JSON.stringify(['spec_status:string - 状态']),
      changedFiles: ['docs/requirements.md', 'check.mjs'],
    })

    expect(passProof.ok).toBe(true)
    expect(passProof.contractHash).toBe(computeContractHash(passingContract))
    expect(passProof.commands).toHaveLength(1)
    expect(passProof.commands[0].exitCode).toBe(0)

    const saved = saveTaskProof('sess-proof', passingContract.taskId, passProof, workspaceRoot)
    expect(existsSync(saved.path)).toBe(true)
    const diskProof = JSON.parse(readFileSync(saved.path, 'utf8'))
    expect(diskProof.contractHash).toBe(passProof.contractHash)
    expect(diskProof.commands[0].exitCode).toBe(0)

    // Failing acceptance command -> proof must fail.
    writeFileSync(join(worktree, 'check.mjs'), 'console.error("assertion failed"); process.exit(2)\n', 'utf8')
    const failProof = await verifyTaskProof({
      contract: passingContract,
      worktree,
      baseSha: 'base',
      commitSha: 'commit-2',
      result: '已完成。\n```json\n{"spec_status":"ready"}\n```',
      outputSchema: JSON.stringify(['spec_status:string - 状态']),
      changedFiles: ['docs/requirements.md', 'check.mjs'],
    })
    expect(failProof.ok).toBe(false)
    expect(failProof.commands[0].exitCode).toBe(2)
  })

  it('transitions pending -> in_progress -> reviewing -> completed in U14 pipeline and never completes when proof fails', async () => {
    vi.resetModules()
    const statusHistory: Array<{ taskId: string; status: string }> = []
    const rows = new Map<string, Record<string, unknown>>()

    const failWorktree = join(tempRoot, 'wt-fail')
    const passWorktree = join(tempRoot, 'wt-pass')
    mkdirSync(failWorktree, { recursive: true })
    mkdirSync(join(passWorktree, 'src'), { recursive: true })
    writeFileSync(join(passWorktree, 'src', 'ok.ts'), 'export const ok = 1\n', 'utf8')

    const failContract = buildContract({
      taskId: 't-no-file',
      capabilities: { requiredTools: ['Write'], allowedPaths: ['docs/missing.md'], allowNetwork: false, allowBackgroundProcesses: false },
      deliverables: [{ path: 'docs/missing.md', kind: 'file', required: true, mustChange: true }],
      budget: { maxCorrections: 0, deadlineMs: 60_000 },
    })
    const passContract = buildContract({
      taskId: 't-ok',
      capabilities: { requiredTools: ['Write'], allowedPaths: ['src/ok.ts'], allowNetwork: false, allowBackgroundProcesses: false },
      deliverables: [{ path: 'src/ok.ts', kind: 'file', required: true, mustChange: true }],
      acceptance: { commands: [], schemaMode: 'none', allowNoChange: false },
    })
    const savedFail = saveTaskContract('s-pipe', failContract, workspaceRoot)
    const savedPass = saveTaskContract('s-pipe', passContract, workspaceRoot)

    rows.set('t-no-file', {
      id: 't-no-file',
      sessionId: 's-pipe',
      description: '写文档但未落盘',
      status: 'pending',
      dependencies: '[]',
      declaredFiles: '["docs/missing.md"]',
      assignedAgentId: 'a1',
      cliSessionId: null,
      correctionCount: 0,
      trace: JSON.stringify([{ ts: 't0', event: 'contract', contractId: 't-no-file', hash: savedFail.hash, version: 1 }]),
      result: null,
      outputSchema: null,
      workspacePath: null,
    })
    rows.set('t-ok', {
      id: 't-ok',
      sessionId: 's-pipe',
      description: '写真实代码文件',
      status: 'pending',
      dependencies: '[]',
      declaredFiles: '["src/ok.ts"]',
      assignedAgentId: 'a1',
      cliSessionId: null,
      correctionCount: 0,
      trace: JSON.stringify([{ ts: 't0', event: 'contract', contractId: 't-ok', hash: savedPass.hash, version: 1 }]),
      result: null,
      outputSchema: null,
      workspacePath: null,
    })

    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', workspaceRoot)

    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: async () => ({ id: 's-pipe', projectDir: tempRoot, permissionMode: 'auto' }),
        },
        task: {
          findMany: async () => structuredClone([...rows.values()]),
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            const row = rows.get(String(where.id))
            if (!row) return { count: 0 }
            if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
            if (typeof data.status === 'string') {
              statusHistory.push({ taskId: String(where.id), status: data.status })
            }
            Object.assign(row, data)
            return { count: 1 }
          },
          update: async () => ({}),
        },
        message: { create: async () => ({}) },
        sessionMember: { updateMany: async () => ({ count: 0 }) },
        $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
      },
    }))

    vi.doMock('@/lib/u14/workspace', () => ({
      ensureSessionWorkspace: async () => ({
        sessionId: 's-pipe', root: workspaceRoot, integration: join(workspaceRoot, 'integration'),
        tasksDir: join(workspaceRoot, 'tasks'), backupsDir: join(workspaceRoot, 'backups'),
        metaPath: join(workspaceRoot, 'meta.json'), manifestPath: join(workspaceRoot, 'manifest.json'),
        emptyHooksDir: join(workspaceRoot, 'hooks'),
      }),
      createTaskWorktree: async ({ taskId }: { taskId: string }) => ({
        sessionId: 's-pipe',
        taskId,
        path: taskId === 't-ok' ? passWorktree : failWorktree,
        branch: `task/${taskId}`,
        baseSha: 'base',
      }),
      commitTaskChanges: async ({ taskId }: { taskId: string }) => (taskId === 't-ok' ? 'commit-ok' : 'base'),
      getTaskDiff: async ({ taskId }: { taskId: string }) => (
        taskId === 't-ok' ? { files: ['src/ok.ts'], diff: '+export const ok = 1' } : { files: [], diff: '' }
      ),
      quarantineUndeclared: () => {},
      copySensitiveEvidence: () => {},
      readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
      writeMeta: () => {},
      removeTaskWorktree: async () => {},
      removeTaskWorktreeStrict: async () => ({ directoryExists: false, registrationExists: false, branchExists: false }),
      getWorkspacePaths: () => ({
        sessionId: 's-pipe',
        root: join(workspaceRoot, 's-pipe'),
        integration: join(workspaceRoot, 's-pipe', 'integration'),
        tasksDir: join(workspaceRoot, 's-pipe', 'tasks'),
        backupsDir: join(workspaceRoot, 's-pipe', 'backups'),
        metaPath: join(workspaceRoot, 's-pipe', 'meta.json'),
        manifestPath: join(workspaceRoot, 's-pipe', 'manifest.json'),
        emptyHooksDir: join(workspaceRoot, 's-pipe', 'hooks'),
      }),
      git: () => '',
    }))

    vi.doMock('@/lib/orchestrator', () => ({
      executeTaskBatch: async (tasks: Array<{ id: string }>) => ({
        results: new Map(tasks.map(t => [t.id, { result: 'agent output', sessionId: 'cli-1' }])),
        preloadedIds: [],
        failedTaskIds: [],
        failedTaskReasons: {},
      }),
    }))
    vi.doMock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
    vi.doMock('@/lib/orchestrator/state-machine', () => ({
      transitionPhase: async () => ({ ok: true }),
      MAX_CORRECTION_RETRIES: 0,
    }))
    vi.doMock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))
    vi.doMock('@/lib/services/sensitive-paths', () => ({ pickSensitive: () => [] }))
    vi.doMock('@/lib/execution/quality-gates', () => ({
      runCompletionQualityGates: async () => ({
        schemaCheck: { valid: true, status: 'no-schema', missingFields: [], message: '' },
        structured: { verdict: 'pass', signals: [] },
      }),
    }))

    const { handleExecutionU14 } = await import('@/lib/execution/u14-pipeline')
    await handleExecutionU14(
      '',
      's-pipe',
      [{ id: 'a1', name: '前端工程师', systemPrompt: 'sp', platform: 'opencode', expertise: 'fe', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) }],
      () => {},
    )

    vi.unstubAllEnvs()

    // t-no-file must NEVER become completed!
    expect(statusHistory.filter(s => s.taskId === 't-no-file').map(s => s.status)).toEqual([
      'in_progress',
      'reviewing',
      'failed',
    ])
    expect(rows.get('t-no-file')?.status).toBe('failed')

    // t-ok must transition in_progress -> reviewing -> completed, with proof trace & proof.json!
    expect(statusHistory.filter(s => s.taskId === 't-ok').map(s => s.status)).toEqual([
      'in_progress',
      'reviewing',
      'completed',
    ])
    expect(rows.get('t-ok')?.status).toBe('completed')
    const okTrace = JSON.parse(String(rows.get('t-ok')?.trace || '[]'))
    expect(okTrace.some((e: { event?: string }) => e.event === 'proof')).toBe(true)
    expect(existsSync(join(workspaceRoot, 'proofs', 's-pipe', 't-ok.json'))).toBe(true)
  })

  it('isolates TMP/TEMP and injects pytest cache/basetemp flags in acceptance command runner', async () => {
    const { runContractAcceptanceCommand } = await import('@/lib/services/task-proof')
    writeFileSync(
      join(worktree, 'inspect_env.mjs'),
      'console.log(JSON.stringify({ tmp: process.env.TMP, temp: process.env.TEMP, pytest: process.env.PYTEST_ADDOPTS }))\n',
      'utf8',
    )
    const res = await runContractAcceptanceCommand(
      {
        cwd: '.',
        command: process.execPath,
        args: ['inspect_env.mjs', 'pytest'],
        timeoutMs: 10_000,
        required: true,
      },
      worktree,
    )
    expect(res.exitCode).toBe(0)
    const parsed = JSON.parse(res.outputSummary)
    expect(parsed.tmp).toContain('agenthub-proof-')
    expect(parsed.temp).toBe(parsed.tmp)
    expect(parsed.pytest).toContain('-p no:cacheprovider')
    expect(parsed.pytest).toContain('--basetemp=')
    // Temp dir is cleaned up immediately on finish
    expect(existsSync(parsed.tmp)).toBe(false)
  })
})
