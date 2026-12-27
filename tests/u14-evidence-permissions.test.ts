import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'

/**
 * Evidence is a copy of files the Agent tried to touch but was not allowed to
 * accept (e.g. `.env*`). The directory holding it must be private, not just
 * the individual files.
 */
const fsCalls = vi.hoisted(() => ({
  mkdir: [] as Array<{ path: string; mode?: number }>,
  chmod: [] as Array<{ path: string; mode: number }>,
}))

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    mkdirSync: (p: string, opts?: { recursive?: boolean; mode?: number }) => {
      fsCalls.mkdir.push({ path: p, mode: opts?.mode })
      return (actual.mkdirSync as (path: string, options?: { recursive?: boolean; mode?: number }) => string | undefined)(p, opts)
    },
    chmodSync: (p: string, mode: number) => {
      fsCalls.chmod.push({ path: p, mode })
      return (actual.chmodSync as (path: string, mode: number) => void)(p, mode)
    },
  }
})

import { copySensitiveEvidence, ensureSessionWorkspace } from '../src/lib/u14/workspace'

let base: string
let projectDir: string
let workspaceRoot: string
let counter = 0

function sid(): string {
  return `s-evidence-${Date.now()}-${counter++}`
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agenthub-evidence-mode-'))
  projectDir = join(base, 'project')
  workspaceRoot = join(base, 'workspaces')
  mkdirSync(projectDir)
  mkdirSync(workspaceRoot)
  fsCalls.mkdir.length = 0
  fsCalls.chmod.length = 0
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('sensitive evidence permissions', () => {
  it('creates backups/evidence with 0o700 and keeps copied evidence private', async () => {
    writeFileSync(join(projectDir, 'x.ts'), 'x\n')
    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    expect(fsCalls.mkdir).toContainEqual({
      path: join(paths.backupsDir, 'evidence'),
      mode: 0o700,
    })

    const evidenceDir = join(paths.backupsDir, 'evidence', 'task-1')
    writeFileSync(join(projectDir, 'x.ts'), 'x\n')
    const worktree = join(base, 'worktree')
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.env.local'), 'SECRET=abc\n')
    mkdirSync(join(worktree, 'src'))
    writeFileSync(join(worktree, 'src', 'secret.ts'), 'secret\n')

    const written = copySensitiveEvidence({
      sessionId,
      taskId: 'task-1',
      worktree,
      files: ['.env.local', 'src/secret.ts'],
      workspaceRoot,
    })

    expect(written).toHaveLength(2)
    expect(fsCalls.chmod).toContainEqual({ path: evidenceDir, mode: 0o700 })
    expect(fsCalls.chmod).toContainEqual({ path: join(evidenceDir, 'src'), mode: 0o700 })
    expect(fsCalls.chmod).toContainEqual({ path: join(evidenceDir, '.env.local'), mode: 0o600 })
    expect(fsCalls.chmod).toContainEqual({ path: join(evidenceDir, 'src', 'secret.ts'), mode: 0o600 })
  })
})
