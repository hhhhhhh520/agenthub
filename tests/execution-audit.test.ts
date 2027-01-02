import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { auditChangedFiles, normalizePath } from '@/lib/execution/audit'

const state = vi.hoisted(() => ({
  tempRoot: '',
  rows: new Map<string, Record<string, unknown>>(),
  executeTaskBatch: vi.fn(),
  diffFiles: ['src/app/page.tsx'] as string[],
}))

vi.mock('@/lib/db', () => {
  const prismaMock = {
    session: {
      findUnique: async () => ({ id: 'sess-1', projectDir: '/project', permissionMode: 'auto' }),
      updateMany: async () => ({ count: 1 }),
    },
    task: {
      findMany: async () => structuredClone([...state.rows.values()]),
      findUnique: async ({ where }: { where: { id: string } }) => structuredClone(state.rows.get(where.id) ?? null),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = state.rows.get(String(where.id))
        if (!row) return { count: 0 }
        if (typeof where.status === 'string' && row.status !== where.status) return { count: 0 }
        Object.assign(row, data)
        return { count: 1 }
      },
      update: async () => ({ id: 'sess-1' }),
    },
    message: { create: async () => ({}) },
    sessionMember: { updateMany: async () => ({ count: 0 }) },
    $transaction: async (arg: Promise<unknown>[] | ((tx: typeof prismaMock) => Promise<unknown>)) => (
      typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)
    ),
  }
  return { prisma: prismaMock }
})

vi.mock('@/lib/u14/workspace', () => ({
  ensureSessionWorkspace: async () => ({
    sessionId: 'sess-1', root: '/ws', integration: '/ws/integration',
    tasksDir: '/ws/tasks', backupsDir: '/ws/backups',
    metaPath: '/ws/meta.json', manifestPath: '/ws/manifest.json', emptyHooksDir: '/ws/hooks',
  }),
  createTaskWorktree: async ({ taskId }: { taskId: string }) => {
    const wt = join(state.tempRoot, 'wt', taskId)
    mkdirSync(join(wt, 'src', 'app'), { recursive: true })
    writeFileSync(join(wt, 'src', 'app', 'page.tsx'), 'export default function Page() { return null }\n', 'utf8')
    return { sessionId: 'sess-1', taskId, path: wt, branch: `task/${taskId}`, baseSha: 'base' }
  },
  commitTaskChanges: async () => 'sha-1',
  getTaskDiff: async () => ({ files: state.diffFiles, diff: '+code' }),
  quarantineUndeclared: () => {},
  copySensitiveEvidence: () => {},
  readMeta: () => ({ operation: null, activeBatch: null, acceptedSha: 'base', acceptedOrder: [] }),
  writeMeta: () => {},
  removeTaskWorktree: async () => {},
  removeTaskWorktreeStrict: async () => ({}),
  git: () => '',
}))

vi.mock('@/lib/orchestrator', () => ({
  executeTaskBatch: (...args: unknown[]) => state.executeTaskBatch(...args),
}))
vi.mock('@/lib/orchestrator/scheduler', () => ({ enforceFileOverlap: () => {} }))
vi.mock('@/lib/orchestrator/state-machine', () => ({
  transitionPhase: async () => ({ ok: true }),
  MAX_CORRECTION_RETRIES: 3,
}))
vi.mock('@/lib/cancellation', () => ({ isSessionCancelled: () => false }))

import { handleExecution } from '@/lib/services/execution'

describe('auditChangedFiles & normalizePath (pure U14 audit)', () => {
  it('normalizes Windows backslashes, leading ./ and case', () => {
    expect(normalizePath('.\\Src\\App\\Page.tsx')).toBe('src/app/page.tsx')
  })

  it('passes when all changed files are declared and flags normal undeclared files', () => {
    const ok = auditChangedFiles(['src/app/page.tsx'], [{ declaredFiles: '["./src/app/page.tsx"]' }])
    expect(ok).toEqual({
      status: 'pass',
      changedFiles: ['src/app/page.tsx'],
      batchDeclared: ['./src/app/page.tsx'],
      batchUndeclared: [],
    })

    const extra = auditChangedFiles(
      ['src/app/page.tsx', 'src/extra.ts'],
      [{ declaredFiles: '["src/app/page.tsx"]' }],
    )
    expect(extra.status).toBe('pass')
    expect(extra.batchUndeclared).toEqual(['src/extra.ts'])
  })

  it('reports violation when undeclared sensitive path is modified (including when declaredFiles is empty)', () => {
    const v1 = auditChangedFiles(
      ['src/app/page.tsx', '.env'],
      [{ declaredFiles: '["src/app/page.tsx"]' }],
    )
    expect(v1.status).toBe('violation')
    if (v1.status === 'violation') {
      expect(v1.sensitiveViolations).toEqual(['.env'])
    }

    const v2 = auditChangedFiles(['package.json'], [{ declaredFiles: '[]' }])
    expect(v2.status).toBe('violation')
    if (v2.status === 'violation') {
      expect(v2.sensitiveViolations).toEqual(['package.json'])
    }
  })

  it('allows a sensitive file when explicitly declared in declaredFiles', () => {
    const res = auditChangedFiles(['package.json'], [{ declaredFiles: '["package.json"]' }])
    expect(res.status).toBe('pass')
    expect(res.batchUndeclared).toEqual([])
  })
})

describe('U14 execution audit wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.tempRoot = mkdtempSync(join(tmpdir(), 'u14-exec-audit-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', join(state.tempRoot, 'workspaces'))
    state.rows.clear()
    state.diffFiles = ['src/app/page.tsx']
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(state.tempRoot, { recursive: true, force: true })
  })

  it('preserves Agent tools whitelist when invoking executeTaskBatch', async () => {
    state.rows.set('task-1', {
      id: 'task-1', description: '只读分析', status: 'pending', assignedAgentId: 'a1',
      sessionId: 'sess-1', dependencies: '[]', declaredFiles: '[]',
      correctionCount: 0, trace: '[]', cliSessionId: null, result: null, outputSchema: null,
    })
    state.diffFiles = []
    state.executeTaskBatch.mockResolvedValueOnce({
      results: new Map([['task-1', { result: 'ok', sessionId: 'cli-1' }]]),
      preloadedIds: [],
      failedTaskIds: [],
      failedTaskReasons: {},
    })

    const agents = [
      { id: 'a1', name: '架构师', systemPrompt: 'sp', platform: 'claude-code', expertise: '架构', model: '', baseUrl: '', apiKey: 'key1', tools: '["Read","Grep"]' },
    ]
    await handleExecution('test', 'sess-1', agents, vi.fn())

    const batchAgents = state.executeTaskBatch.mock.calls[0][1] as Array<{ tools?: string }>
    expect(batchAgents[0].tools).toBe('["Read","Grep"]')
  })
})
