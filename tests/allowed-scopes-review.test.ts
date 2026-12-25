import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { computeContractHash, type TaskContract } from '@/lib/contracts/task-contract'

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  worktreeFiles: new Map<string, string>(),
  changedInWorktree: [] as string[],
  diffFiles: [] as string[],
  quarantineCalls: [] as string[][],
  evidenceCalls: [] as string[][],
  cleanupCalls: [] as string[],
  transitions: [] as string[],
  events: [] as Array<{ type?: string; content?: string }>,
  executeCalls: 0,
  gateInputs: [] as Array<{ batchUndeclared: string[]; changedFiles: string[] }>,
}))

function makeContract(overrides: { taskId?: string; declaredFiles?: string[]; allowedScopes?: string[]; allowNoChange?: boolean } = {}): TaskContract {
  const taskId = overrides.taskId ?? 'task-scope'
  const declared = overrides.declaredFiles ?? ['frontend/src/App.tsx']
  return {
    version: 1,
    taskId,
    requirementIds: ['r1'],
    intent: { goal: '按契约实现前端', nonGoals: [] },
    capabilities: {
      requiredTools: declared.length > 0 ? ['Read', 'Write'] : ['Read', 'Write'],
      allowedPaths: declared,
      ...(overrides.allowedScopes ? { allowedScopes: overrides.allowedScopes } : {}),
      allowNetwork: false,
      allowBackgroundProcesses: false,
    },
    deliverables: declared.map(p => ({ path: p, kind: 'file', required: true, mustChange: true })),
    acceptance: { commands: [], schemaMode: 'none', allowNoChange: overrides.allowNoChange ?? false },
    budget: { maxCorrections: 3, deadlineMs: 900_000 },
    cleanup: { worktree: true, terminateProcesses: true },
  }
}

function makeTask(contract: TaskContract, overrides: Record<string, unknown> = {}) {
  const workspaceRoot = join(state.tempRoot, 'workspaces')
  const dir = join(workspaceRoot, 'contracts', 's1')
  mkdirSync(dir, { recursive: true })
  const contractPath = join(dir, `${contract.taskId}.json`)
  writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8')
  return {
    id: contract.taskId,
    sessionId: 's1',
    description: contract.intent.goal,
    status: 'pending',
    dependencies: '[]',
    declaredFiles: JSON.stringify(contract.capabilities.allowedPaths),
    assignedAgentId: 'a1',
    cliSessionId: null,
    correctionCount: 0,
    trace: JSON.stringify([
      { ts: 't0', event: 'contract', message: 'v1 test', contract: { contractId: contract.taskId, hash: computeContractHash(contract), version: 1, path: contractPath } },
    ]),
    result: null,
    outputSchema: null,
    workspacePath: null,
    ...overrides,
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
  invalidateCliSession: async () => ({ applied: true }),
}))

vi.mock('@/lib/u14/lifecycle', () => ({
  destroyTaskWorkspace: async ({ taskId }: { taskId: string }) => {
    state.cleanupCalls.push(taskId)
    return { ok: true, status: 'clean', attempts: 1, cleanupState: { directoryExists: false, registrationExists: false, branchExists: false } }
  },
  retryPendingWorkspaceCleanups: async () => ({ cleaned: [], pending: [] }),
  destroySessionWorkspace: async () => ({ ok: true }),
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
    for (const [rel, content] of state.worktreeFiles) {
      const abs = join(wt, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
    return { sessionId: 's1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base-1' }
  },
  commitTaskChanges: async () => 'commit-1',
  getTaskDiff: async () => ({ files: [...state.diffFiles], diff: 'diff --git' }),
  quarantineUndeclared: (_wt: string, _own: string[], _other: string[], _p: string, _d: string, files: string[]) => {
    state.quarantineCalls.push([...files])
  },
  copySensitiveEvidence: ({ files }: { files: string[] }) => {
    state.evidenceCalls.push([...files])
    return []
  },
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async ({ taskId }: { taskId: string }) => {
    state.cleanupCalls.push(taskId)
    return { directoryExists: false, registrationExists: false, branchExists: false }
  },
  git: (args: string[]) => {
    if (args.includes('diff')) return state.changedInWorktree.join('\0')
    if (args.includes('ls-files')) return ''
    return ''
  },
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: async (tasks: Array<{ id: string }>) => {
    state.executeCalls++
    const results = new Map(tasks.map(t => [t.id, { result: 'done', sessionId: 'cli-1' }]))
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
  runCompletionQualityGates: async (input: { batchUndeclared: string[]; changedFiles: string[] }) => {
    state.gateInputs.push({ batchUndeclared: [...input.batchUndeclared], changedFiles: [...input.changedFiles] })
    return { schemaCheck: { valid: true }, structured: { verdict: 'pass', signals: [] } }
  },
}))

import { handleExecutionU14 } from '../src/lib/execution/u14-pipeline'

async function runPipeline() {
  await handleExecutionU14(
    '',
    's1',
    [{ id: 'a1', name: '前端工程师', systemPrompt: '', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) } as never],
    ev => state.events.push(ev),
  )
}

describe('Phase 2.10 P0: allowedScopes extra files pass audit and enter task diff', () => {
  beforeEach(() => {
    state.tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-scopes-review-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    state.rows.clear()
    state.worktreeFiles.clear()
    state.changedInWorktree = []
    state.diffFiles = []
    state.quarantineCalls = []
    state.evidenceCalls = []
    state.cleanupCalls = []
    state.transitions = []
    state.events = []
    state.executeCalls = 0
    state.gateInputs = []
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    if (state.tempRoot) rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('keeps in-scope extra files (quarantines only out-of-scope ones) and includes them in the review diff', async () => {
    const contract = makeContract({ allowedScopes: ['frontend/src/**'] })
    state.rows.set('task-scope', makeTask(contract))
    state.worktreeFiles.set('frontend/src/App.tsx', 'export default function App() { return null }\n')
    state.worktreeFiles.set('frontend/src/components/Aux.tsx', 'export const Aux = () => null\n')
    state.worktreeFiles.set('frontend/scripts/Leaked.tsx', 'export const Leaked = () => null\n')
    state.changedInWorktree = [
      'frontend/src/App.tsx',
      'frontend/src/components/Aux.tsx',
      'frontend/scripts/Leaked.tsx',
    ]
    // Leaked.tsx was quarantined before commit; committed diff has declared + in-scope extra.
    state.diffFiles = ['frontend/src/App.tsx', 'frontend/src/components/Aux.tsx']

    await runPipeline()

    expect(state.quarantineCalls).toEqual([['frontend/scripts/Leaked.tsx']])
    expect(state.rows.get('task-scope')?.status).toBe('completed')
    expect(state.transitions).toContain('done')
    const trace = JSON.parse(String(state.rows.get('task-scope')?.trace || '[]'))
    const review = trace.filter((e: { event?: string }) => e.event === 'review').pop()
    expect(review.status).toBe('pending')
    expect(review.files).toEqual(['frontend/src/App.tsx', 'frontend/src/components/Aux.tsx'])
    expect(review.acceptBlockedReason).toBeUndefined()
    expect(state.evidenceCalls).toEqual([])
    // Gate 2口径一致: in-scope extras are not reported as batchUndeclared.
    expect(state.gateInputs).toHaveLength(1)
    expect(state.gateInputs[0].batchUndeclared).toEqual([])
    expect(state.gateInputs[0].changedFiles).toEqual(['frontend/src/App.tsx', 'frontend/src/components/Aux.tsx'])
  })

  it('still hard-blocks sensitive paths even when they fall inside allowedScopes', async () => {
    const contract = makeContract({ allowedScopes: ['frontend/src/**'] })
    state.rows.set('task-scope', makeTask(contract))
    state.worktreeFiles.set('frontend/src/App.tsx', 'export default function App() { return null }\n')
    state.worktreeFiles.set('frontend/src/.env', 'SECRET=1\n')
    state.changedInWorktree = ['frontend/src/App.tsx', 'frontend/src/.env']
    state.diffFiles = ['frontend/src/App.tsx']

    await runPipeline()

    expect(state.rows.get('task-scope')?.status).toBe('failed')
    expect(state.evidenceCalls).toEqual([['frontend/src/.env']])
    expect(state.transitions).not.toContain('done')
    expect(state.events.some(e => e.content?.includes('[敏感路径越界]'))).toBe(true)
  })

  it('allows tasks with no declared deliverables when extra outputs stay inside allowedScopes (Accept not blocked)', async () => {
    const contract = makeContract({ taskId: 'task-scope-only', declaredFiles: [], allowedScopes: ['frontend/src/**'], allowNoChange: true })
    state.rows.set('task-scope-only', makeTask(contract))
    state.worktreeFiles.set('frontend/src/components/Aux.tsx', 'export const Aux = () => null\n')
    state.changedInWorktree = ['frontend/src/components/Aux.tsx']
    state.diffFiles = ['frontend/src/components/Aux.tsx']

    await runPipeline()

    expect(state.rows.get('task-scope-only')?.status).toBe('completed')
    const trace = JSON.parse(String(state.rows.get('task-scope-only')?.trace || '[]'))
    const review = trace.filter((e: { event?: string }) => e.event === 'review').pop()
    expect(review.status).toBe('pending')
    expect(review.acceptBlockedReason).toBeUndefined()
    expect(review.files).toEqual(['frontend/src/components/Aux.tsx'])
  })
})
