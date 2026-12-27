import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'

/**
 * Wiring check for the Accept write path: a transient Windows lock error must
 * be retried by acceptTask (not only by the helper unit test), and an
 * exhausted retry must surface as ACCEPT_FILE_LOCKED.
 */
const state = vi.hoisted(() => ({
  projectDir: '',
  workspaceRoot: '',
  task: null as Record<string, unknown> | null,
  meta: null as Record<string, unknown> | null,
  operation: null as Record<string, unknown> | null,
  writes: [] as string[],
  failWrites: 0,
  updates: [] as Array<Record<string, unknown>>,
}))

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    writeFileSync: (p: string, data: string | Buffer, opts?: unknown) => {
      const target = String(p)
      if (state.failWrites > 0 && target === join(state.projectDir, 'a.txt')) {
        state.failWrites--
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      state.writes.push(target)
      return (actual.writeFileSync as (path: string, data: string | Buffer, options?: unknown) => void)(p, data, opts)
    },
  }
})

vi.mock('@/lib/db', () => ({
  prisma: {
    task: {
      findUnique: async () => state.task,
      findMany: async () => (state.task ? [state.task] : []),
      update: async (args: Record<string, unknown>) => {
        state.updates.push(args)
        return {}
      },
      updateMany: async () => ({ count: 0 }),
    },
    session: {
      findUnique: async () => ({ projectDir: state.projectDir }),
    },
  },
}))

vi.mock('@/lib/u14/config', () => ({
  getWorkspaceRoot: () => state.workspaceRoot,
}))

vi.mock('@/lib/u14/workspace', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/lib/u14/workspace')>()
  return {
    ...actual,
    getTaskDiff: async () => ({ files: ['a.txt'], diff: 'diff --git a/a.txt b/a.txt' }),
    readMeta: () => state.meta,
    writeMeta: (_sessionId: string, meta: Record<string, unknown>) => {
      state.meta = meta
    },
    writeOperation: (_sessionId: string, op: Record<string, unknown>) => {
      state.operation = op
    },
    clearOperation: () => {
      state.operation = null
    },
    removeTaskWorktree: async () => {},
    git: (args: string[]) => (args.includes('rev-parse') ? 'accepted-sha' : ''),
    gitBuffer: (args: string[]) => {
      const spec = args[args.length - 1]
      return Buffer.from(spec.startsWith('base:') ? 'old' : 'new')
    },
  }
})

import { acceptTask, ReviewActionError } from '../src/lib/u14/actions'

let base: string

function reviewTask() {
  const trace = JSON.stringify([{
    ts: new Date().toISOString(),
    event: 'review',
    status: 'pending',
    baseSha: 'base',
    commitSha: 'commit',
    branch: 'task/t1',
    files: ['a.txt'],
    declaredFiles: ['a.txt'],
  }])
  return {
    id: 't1',
    sessionId: 's1',
    status: 'completed',
    dependencies: '[]',
    trace,
    workspacePath: join(base, 'worktrees', 't1'),
  }
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agenthub-accept-lock-'))
  state.projectDir = join(base, 'project')
  state.workspaceRoot = join(base, 'workspaces')
  mkdirSync(state.projectDir)
  mkdirSync(state.workspaceRoot)
  writeFileSync(join(state.projectDir, 'a.txt'), 'old')
  state.task = reviewTask()
  state.meta = {
    version: 1,
    sessionId: 's1',
    projectDir: state.projectDir,
    baselineSha: 'base',
    acceptedSha: 'base',
    lastStableAcceptedSha: 'base',
    acceptedOrder: [],
    activeBatch: null,
    operation: null,
    createdAt: new Date().toISOString(),
    exclusions: [],
    nodeModulesMode: 'copy',
  }
  state.operation = null
  state.writes.length = 0
  state.failWrites = 0
  state.updates.length = 0
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('acceptTask file-lock retry', () => {
  it('retries a transient EBUSY and writes the accepted content', async () => {
    state.failWrites = 1

    await acceptTask('s1', 't1')

    expect(state.writes.filter(p => p === join(state.projectDir, 'a.txt'))).toHaveLength(1)
    expect(readFileSync(join(state.projectDir, 'a.txt'), 'utf8')).toBe('new')
    expect(state.meta?.acceptedOrder).toEqual(['t1'])
    expect(state.operation).toBeNull()
    expect(state.updates.some(u => String(u.data && (u.data as { trace?: string }).trace).includes('"status":"accepted"'))).toBe(true)
  })

  it('fails closed with ACCEPT_FILE_LOCKED after three retries', async () => {
    state.failWrites = Number.POSITIVE_INFINITY

    const err = await acceptTask('s1', 't1').catch(error => error)

    expect(err).toBeInstanceOf(ReviewActionError)
    expect(err.code).toBe('ACCEPT_FILE_LOCKED')
    expect(err.message).toContain('a.txt')
    expect(readFileSync(join(state.projectDir, 'a.txt'), 'utf8')).toBe('old')
    expect(state.updates).toHaveLength(0)
  })
})
