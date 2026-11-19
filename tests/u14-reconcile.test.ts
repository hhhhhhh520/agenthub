import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const faults = vi.hoisted(() => ({
  failRead: '',
  failLstat: '',
}))

const db = vi.hoisted(() => ({
  projectDir: '',
}))

vi.mock('fs', async importOriginal => {
  const fs = await importOriginal<typeof import('fs')>()
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (faults.failRead && String(args[0]) === faults.failRead) {
        throw Object.assign(new Error('metadata temporarily unavailable'), { code: 'EBUSY' })
      }
      return fs.readFileSync(...args)
    },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      if (faults.failLstat && String(args[0]) === faults.failLstat) {
        throw Object.assign(new Error('entry state unavailable'), { code: 'EBUSY' })
      }
      return fs.lstatSync(...args)
    },
  }
})

vi.mock('@/lib/db', () => ({
  prisma: {
    session: { findUnique: async () => ({ projectDir: db.projectDir }) },
    task: {
      findUnique: async () => null,
      update: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
  },
}))
vi.mock('@/lib/orchestrator/state-machine', () => ({ transitionPhase: vi.fn() }))

import { reconcileU14Workspaces } from '@/lib/u14/reconcile'
import {
  ensureSessionWorkspace,
  getWorkspacePaths,
  readMeta,
  writeOperation,
} from '@/lib/u14/workspace'

let roots: string[] = []

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function writeWorkspaceMeta(root: string, sessionId: string): ReturnType<typeof getWorkspacePaths> {
  const paths = getWorkspacePaths(sessionId, root)
  mkdirSync(paths.root, { recursive: true })
  writeFileSync(paths.metaPath, JSON.stringify({
    version: 1,
    sessionId,
    projectDir: join(root, 'project'),
    operation: null,
  }))
  return paths
}

beforeEach(() => {
  vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
  faults.failRead = ''
  faults.failLstat = ''
  db.projectDir = ''
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  faults.failRead = ''
  faults.failLstat = ''
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
})

describe('U14 startup reconciliation data preservation', () => {
  it('keeps a shortened workspace when meta.json is temporarily unreadable', async () => {
    const base = makeRoot('u14-reconcile-read-')
    expect(base.length).toBeLessThan(190)
    const longRoot = join(base, 'w'.repeat(193 - base.length - 1))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', longRoot)
    const sessionId = '6db9afc2-0000-4000-8000-000000000000'
    const paths = writeWorkspaceMeta(longRoot, sessionId)
    expect(paths.root).not.toBe(join(longRoot, sessionId))
    const marker = join(paths.root, 'keep.txt')
    writeFileSync(marker, 'valid workspace data')

    faults.failRead = paths.metaPath
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await reconcileU14Workspaces(new Set([sessionId]))
    faults.failRead = ''

    expect(existsSync(marker)).toBe(true)
    expect(existsSync(paths.metaPath)).toBe(true)
  })

  it('keeps an unreadable plain-UUID workspace even when the session is not live', async () => {
    const root = makeRoot('u14-reconcile-uuid-')
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', root)
    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const paths = writeWorkspaceMeta(root, sessionId)
    const marker = join(paths.root, 'keep.txt')
    writeFileSync(marker, 'valid workspace data')

    faults.failRead = paths.metaPath
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await reconcileU14Workspaces(new Set())
    faults.failRead = ''

    expect(existsSync(marker)).toBe(true)
    expect(existsSync(paths.metaPath)).toBe(true)
  })

  it('recovers a prepared operation even when the isolation flag is off', async () => {
    const base = makeRoot('u14-reconcile-off-')
    const root = join(base, 'workspaces')
    mkdirSync(root)
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', root)
    const project = join(base, 'project')
    mkdirSync(project)
    writeFileSync(join(project, 'readme.txt'), 'baseline')
    const sessionId = 'session-off'
    const paths = await ensureSessionWorkspace({ sessionId, projectDir: project, workspaceRoot: root })
    db.projectDir = project
    const meta = readMeta(sessionId, root)
    writeOperation(sessionId, {
      type: 'accept',
      stage: 'prepared',
      projectDir: project,
      files: [],
      newFiles: [],
      prevAcceptedSha: meta.acceptedSha,
      prevAcceptedOrder: [],
    }, root)
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'off')

    await reconcileU14Workspaces(new Set([sessionId]))

    expect(readMeta(sessionId, root).operation).toBeNull()
    expect(existsSync(paths.integration)).toBe(true)
  })

  it('isolates a transient stat failure to one entry and continues the scan', async () => {
    const root = makeRoot('u14-reconcile-lstat-')
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', root)
    const broken = writeWorkspaceMeta(root, 'session-a')
    const healthy = writeWorkspaceMeta(root, 'session-b')

    faults.failLstat = broken.root
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(reconcileU14Workspaces(new Set(['session-a', 'session-b']))).resolves.toBeUndefined()

    expect(existsSync(broken.metaPath)).toBe(true)
    expect(existsSync(healthy.metaPath)).toBe(true)
    expect(warn).toHaveBeenCalled()
  })
})
