import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ensureSessionWorkspace,
  createTaskWorktree,
  commitTaskChanges,
  getTaskDiff,
  quarantineUndeclared,
  copySensitiveEvidence,
  readMeta,
  writeMeta,
  writeOperation,
  clearOperation,
  removeTaskWorktree,
  removeTaskWorktreeStrict,
  inspectTaskWorktreeCleanup,
  isTaskWorktreeCleanupComplete,
  removeSessionWorkspace,
  isAcceptPathSafe,
} from '../src/lib/u14/workspace'
import { git } from '../src/lib/u14/git'

let base: string
let projectDir: string
let workspaceRoot: string
let counter = 0

function sid(): string {
  return `s-${Date.now()}-${counter++}`
}

function tryJunction(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, 'junction')
    return true
  } catch {
    return false
  }
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'u14-test-'))
  projectDir = path.join(base, 'project')
  workspaceRoot = path.join(base, 'workspaces')
  fs.mkdirSync(projectDir, { recursive: true })
})

afterEach(() => {
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 })
  } catch {
    // best effort cleanup; Windows may briefly hold git files
  }
})

describe('U14 workspace core', () => {
  it('creates a workspace from a non-git project with baseline commit, meta and manifest', async () => {
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'export const x = 1\n')
    fs.mkdirSync(path.join(projectDir, 'src'))
    fs.writeFileSync(path.join(projectDir, 'src', 'a.ts'), 'export const a = 2\n')

    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    expect(fs.existsSync(path.join(paths.integration, 'index.ts'))).toBe(true)
    expect(fs.existsSync(path.join(paths.integration, 'src', 'a.ts'))).toBe(true)
    expect(fs.existsSync(path.join(paths.integration, 'meta.json'))).toBe(false)
    expect(fs.existsSync(path.join(paths.root, 'meta.json'))).toBe(true)
    expect(fs.existsSync(path.join(paths.root, 'manifest.json'))).toBe(true)

    const meta = readMeta(sessionId, workspaceRoot)
    expect(meta.sessionId).toBe(sessionId)
    expect(meta.baselineSha).toMatch(/^[0-9a-f]{40}$/)
    expect(meta.acceptedSha).toBe(meta.baselineSha)
    expect(meta.lastStableAcceptedSha).toBe(meta.baselineSha)
    expect(meta.acceptedOrder).toEqual([])
    expect(meta.version).toBe(1)

    const subject = git(['log', '-1', '--pretty=%s'], paths.integration).trim()
    expect(subject).toBe('agenthub baseline')

    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'))
    expect(Object.keys(manifest)).toContain('index.ts')
    expect(Object.keys(manifest)).toContain('src/a.ts')
    expect(manifest['index.ts'].sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest['index.ts'].size).toBeGreaterThan(0)

    // user project must never be turned into a git repo
    expect(fs.existsSync(path.join(projectDir, '.git'))).toBe(false)
  })

  it('includes dirty/untracked source, excludes heavy dirs, and tracks .env only in manifest', async () => {
    git(['init', '-b', 'main'], projectDir)
    git(['config', 'user.email', 'u@e.local'], projectDir)
    git(['config', 'user.name', 'u'], projectDir)
    fs.writeFileSync(path.join(projectDir, 'tracked.ts'), 'v1\n')
    git(['add', 'tracked.ts'], projectDir)
    git(['commit', '-m', 'c1'], projectDir)

    fs.writeFileSync(path.join(projectDir, 'tracked.ts'), 'v2 dirty\n')
    fs.writeFileSync(path.join(projectDir, 'untracked.ts'), 'new\n')
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'dep'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'dep', 'i.js'), 'skip\n')
    fs.mkdirSync(path.join(projectDir, '.next'))
    fs.writeFileSync(path.join(projectDir, '.next', 'x'), 'skip\n')
    fs.writeFileSync(path.join(projectDir, '.env.local'), 'SECRET=1\n')
    fs.writeFileSync(path.join(projectDir, 'debug.log'), 'log\n')

    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    expect(fs.readFileSync(path.join(paths.integration, 'tracked.ts'), 'utf8')).toBe('v2 dirty\n')
    expect(fs.existsSync(path.join(paths.integration, 'untracked.ts'))).toBe(true)
    expect(fs.existsSync(path.join(paths.integration, 'node_modules'))).toBe(false)
    expect(fs.existsSync(path.join(paths.integration, '.next'))).toBe(false)
    expect(fs.existsSync(path.join(paths.integration, 'debug.log'))).toBe(false)

    // .env is copied on disk but kept out of the baseline commit
    expect(fs.readFileSync(path.join(paths.integration, '.env.local'), 'utf8')).toBe('SECRET=1\n')
    const tracked = git(['ls-files'], paths.integration)
    expect(tracked).not.toContain('.env.local')

    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'))
    expect(manifest).toHaveProperty('.env.local')
    expect(manifest).not.toHaveProperty('node_modules/dep/i.js')
  })

  it('preserves safe .env template files (.env.example/.sample/.template) in baseline and task worktrees while excluding real .env secrets', async () => {
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '.env*\n!.env.example\n!.env.sample\n!.env.template\n!.env.*.example\n')
    fs.writeFileSync(path.join(projectDir, '.env'), 'REAL_SECRET=do-not-leak\n')
    fs.writeFileSync(path.join(projectDir, '.env.local'), 'LOCAL_SECRET=1\n')
    fs.writeFileSync(path.join(projectDir, '.env.example'), 'API_BASE=http://127.0.0.1:8000\n')
    fs.writeFileSync(path.join(projectDir, '.env.local.example'), 'LOCAL_DEMO=1\n')
    fs.mkdirSync(path.join(projectDir, 'frontend'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'frontend', '.env.example'), 'VITE_API_BASE=http://127.0.0.1:8000\n')
    fs.writeFileSync(path.join(projectDir, 'frontend', '.env.production'), 'PROD_SECRET=1\n')
    fs.mkdirSync(path.join(projectDir, 'backend'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'backend', '.env'), 'DB_SECRET=1\n')
    fs.writeFileSync(path.join(projectDir, 'backend', '.env.sample'), 'DB_URL=sqlite:///demo.db\n')
    fs.writeFileSync(path.join(projectDir, 'backend', '.env.template'), 'PORT=8000\n')

    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    const tracked = git(['ls-files'], paths.integration)
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)

    // Real secret env files stay out of git commits
    expect(tracked).not.toContain('.env')
    expect(tracked).not.toContain('.env.local')
    expect(tracked).not.toContain('frontend/.env.production')
    expect(tracked).not.toContain('backend/.env')

    // Safe template files MUST be committed into base/accepted
    expect(tracked).toContain('.env.example')
    expect(tracked).toContain('.env.local.example')
    expect(tracked).toContain('frontend/.env.example')
    expect(tracked).toContain('backend/.env.sample')
    expect(tracked).toContain('backend/.env.template')

    // Task worktrees receive safe template files but never secret .env files
    const wt = await createTaskWorktree({ sessionId, taskId: 'fe-test', dependencies: [], projectDir, workspaceRoot })
    expect(fs.readFileSync(path.join(wt.path, 'frontend', '.env.example'), 'utf8')).toBe('VITE_API_BASE=http://127.0.0.1:8000\n')
    expect(fs.readFileSync(path.join(wt.path, '.env.example'), 'utf8')).toBe('API_BASE=http://127.0.0.1:8000\n')
    expect(fs.readFileSync(path.join(wt.path, 'backend', '.env.sample'), 'utf8')).toBe('DB_URL=sqlite:///demo.db\n')
    expect(fs.readFileSync(path.join(wt.path, 'backend', '.env.template'), 'utf8')).toBe('PORT=8000\n')
    expect(fs.existsSync(path.join(wt.path, '.env'))).toBe(false)
    expect(fs.existsSync(path.join(wt.path, '.env.local'))).toBe(false)
    expect(fs.existsSync(path.join(wt.path, 'frontend', '.env.production'))).toBe(false)
    expect(fs.existsSync(path.join(wt.path, 'backend', '.env'))).toBe(false)
  })

  it('creates task worktrees from accepted and cherry-picks dependency commits', async () => {
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'export const x=1\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    const a = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    expect(fs.existsSync(path.join(a.path, 'index.ts'))).toBe(true)
    expect(a.branch).toBe('task/a')
    expect(a.baseSha).toMatch(/^[0-9a-f]{40}$/)

    fs.writeFileSync(path.join(a.path, 'a.ts'), 'export const A=1\n')
    const aSha = await commitTaskChanges({ sessionId, taskId: 'a', message: 'feat A', workspaceRoot })
    expect(aSha).toMatch(/^[0-9a-f]{40}$/)

    // B depends on A's pending (not accepted) commit -> cherry-picked into B
    const b = await createTaskWorktree({
      sessionId,
      taskId: 'b',
      dependencies: [{ taskId: 'a', commitSha: aSha }],
      projectDir,
      workspaceRoot,
    })
    expect(fs.readFileSync(path.join(b.path, 'a.ts'), 'utf8')).toBe('export const A=1\n')
    const bLog = git(['log', '--oneline'], b.path)
    expect(bLog).toContain('feat A')
    expect(b.baseSha).toMatch(/^[0-9a-f]{40}$/)

    fs.writeFileSync(path.join(b.path, 'b.ts'), 'export const B=1\n')
    const bSha = await commitTaskChanges({ sessionId, taskId: 'b', message: 'feat B', workspaceRoot })

    // own diff excludes the dependency's changes
    const diff = await getTaskDiff({ sessionId, taskId: 'b', baseSha: b.baseSha, commitSha: bSha, workspaceRoot })
    expect(diff.files).toEqual(['b.ts'])
    expect(diff.diff).toContain('export const B=1')

    // independent task sees accepted only, not A's pending commit
    const c = await createTaskWorktree({ sessionId, taskId: 'c', dependencies: [], projectDir, workspaceRoot })
    expect(fs.existsSync(path.join(c.path, 'a.ts'))).toBe(false)
  }, 30_000)

  it('generates a unified diff and file list between baseSha and commitSha', async () => {
    fs.writeFileSync(path.join(projectDir, 'x.ts'), 'old\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const w = await createTaskWorktree({ sessionId, taskId: 'w', dependencies: [], projectDir, workspaceRoot })
    const baseSha = w.baseSha
    fs.writeFileSync(path.join(w.path, 'x.ts'), 'new\n')
    fs.writeFileSync(path.join(w.path, 'added.ts'), 'added\n')
    const sha = await commitTaskChanges({ sessionId, taskId: 'w', workspaceRoot })

    const diff = await getTaskDiff({ sessionId, taskId: 'w', baseSha, commitSha: sha, workspaceRoot })
    expect(diff.files.sort()).toEqual(['added.ts', 'x.ts'])
    expect(diff.diff).toContain('-old')
    expect(diff.diff).toContain('+new')
    expect(diff.diff).toContain('+added')
  })

  it('copies node_modules per task in copy mode and skips it in none mode', async () => {
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'dep'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'dep', 'i.js'), 'dep\n')
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'x\n')

    const copySession = sid()
    await ensureSessionWorkspace({
      sessionId: copySession,
      projectDir,
      workspaceRoot,
      nodeModulesMode: 'copy',
    })
    const a = await createTaskWorktree({ sessionId: copySession, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    const copied = path.join(a.path, 'node_modules', 'dep', 'i.js')
    expect(fs.existsSync(copied)).toBe(true)
    expect(fs.readFileSync(copied, 'utf8')).toBe('dep\n')
    expect(fs.lstatSync(path.join(a.path, 'node_modules')).isSymbolicLink()).toBe(false)

    const noneSession = sid()
    await ensureSessionWorkspace({
      sessionId: noneSession,
      projectDir,
      workspaceRoot,
      nodeModulesMode: 'none',
    })
    const b = await createTaskWorktree({ sessionId: noneSession, taskId: 'b', dependencies: [], projectDir, workspaceRoot })
    expect(fs.existsSync(path.join(b.path, 'node_modules'))).toBe(false)
  })

  it('reuses nested node_modules (frontend/node_modules) from a dependency worktree only when sibling package.json exists', async () => {
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'x\n')
    const sessionId = sid()
    await ensureSessionWorkspace({
      sessionId,
      projectDir,
      workspaceRoot,
      nodeModulesMode: 'copy',
    })
    // Upstream frontend skeleton task installs nested deps inside its worktree.
    const upstream = await createTaskWorktree({ sessionId, taskId: 'frontend-skeleton', dependencies: [], projectDir, workspaceRoot })
    fs.mkdirSync(path.join(upstream.path, 'frontend', 'node_modules', 'dep'), { recursive: true })
    fs.writeFileSync(path.join(upstream.path, 'frontend', 'package.json'), '{"name":"frontend"}\n')
    fs.writeFileSync(path.join(upstream.path, 'frontend', 'node_modules', 'dep', 'i.js'), 'nested-dep\n')
    // A stray nested node_modules without package.json must not be reused.
    fs.mkdirSync(path.join(upstream.path, 'stray', 'node_modules', 'dep'), { recursive: true })
    fs.writeFileSync(path.join(upstream.path, 'stray', 'node_modules', 'dep', 'i.js'), 'stray\n')
    const upstreamSha = await commitTaskChanges({ sessionId, taskId: 'frontend-skeleton', message: 'frontend skeleton', workspaceRoot })

    const downstream = await createTaskWorktree({
      sessionId,
      taskId: 'frontend-chat',
      dependencies: [{ taskId: 'frontend-skeleton', commitSha: upstreamSha }],
      projectDir,
      workspaceRoot,
    })
    expect(fs.readFileSync(path.join(downstream.path, 'frontend', 'package.json'), 'utf8')).toContain('frontend')
    const reused = path.join(downstream.path, 'frontend', 'node_modules', 'dep', 'i.js')
    expect(fs.existsSync(reused)).toBe(true)
    expect(fs.readFileSync(reused, 'utf8')).toBe('nested-dep\n')
    expect(fs.existsSync(path.join(downstream.path, 'stray', 'node_modules'))).toBe(false)
    // Reused node_modules stays untracked/ignored (never enters git).
    expect(git(['-C', downstream.path, 'ls-files'], downstream.path)).not.toContain('node_modules')
    expect(git(['-C', downstream.path, 'status', '--porcelain'], downstream.path).trim()).toBe('')
  }, 30_000)

  it('persists and clears the operation log atomically', async () => {
    fs.writeFileSync(path.join(projectDir, 'x.ts'), 'x\n')
    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    writeOperation(sessionId, { type: 'accept', stage: 'prepared', taskId: 'a' }, workspaceRoot)
    expect(readMeta(sessionId, workspaceRoot).operation).toMatchObject({
      type: 'accept',
      stage: 'prepared',
      taskId: 'a',
    })

    const meta = readMeta(sessionId, workspaceRoot)
    meta.activeBatch = 'batch-1'
    writeMeta(sessionId, meta, workspaceRoot)
    expect(readMeta(sessionId, workspaceRoot).activeBatch).toBe('batch-1')

    clearOperation(sessionId, workspaceRoot)
    expect(readMeta(sessionId, workspaceRoot).operation).toBeNull()
    expect(fs.existsSync(path.join(paths.root, 'meta.json'))).toBe(true)
  })

  it('copies sensitive changed files into evidence without removing the source', async () => {
    fs.writeFileSync(path.join(projectDir, 'x.ts'), 'x\n')
    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const w = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    fs.writeFileSync(path.join(w.path, '.env.local'), 'SECRET=abc\n')
    fs.mkdirSync(path.join(w.path, 'src'))
    fs.writeFileSync(path.join(w.path, 'src', 'secret.ts'), 'secret\n')

    const written = copySensitiveEvidence({
      sessionId,
      taskId: 'a',
      worktree: w.path,
      files: ['.env.local', 'src/secret.ts'],
      workspaceRoot,
    })
    expect(written.length).toBe(2)
    const evidenceRoot = path.join(paths.root, 'backups', 'evidence', 'a')
    expect(fs.readFileSync(path.join(evidenceRoot, '.env.local'), 'utf8')).toBe('SECRET=abc\n')
    expect(fs.readFileSync(path.join(evidenceRoot, 'src', 'secret.ts'), 'utf8')).toBe('secret\n')
    expect(fs.existsSync(path.join(w.path, '.env.local'))).toBe(true)
  })

  it('removes a task worktree and then the whole session workspace', async () => {
    fs.writeFileSync(path.join(projectDir, 'x.ts'), 'x\n')
    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const w = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    await commitTaskChanges({ sessionId, taskId: 'a', workspaceRoot })

    await removeTaskWorktree({ sessionId, taskId: 'a', workspaceRoot })
    expect(fs.existsSync(w.path)).toBe(false)

    await removeSessionWorkspace(sessionId, workspaceRoot)
    expect(fs.existsSync(paths.root)).toBe(false)
  })

  it('skips ancestor or empty dependency commits when creating a downstream worktree', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const a = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    const aCommit = await commitTaskChanges({ sessionId, taskId: 'a', workspaceRoot })
    expect(aCommit).toBe(a.baseSha)

    // commitSha === baseSha: already in accepted, must be skipped.
    const b = await createTaskWorktree({
      sessionId, taskId: 'b', projectDir, workspaceRoot,
      dependencies: [{ taskId: 'a', commitSha: aCommit }],
    })
    expect(b.baseSha).toBe(a.baseSha)

    // An empty commit is not an ancestor, but has no tree changes: skip it.
    git(['-C', a.path, 'commit', '--allow-empty', '-m', 'empty dependency'], a.path)
    const emptyCommit = git(['-C', a.path, 'rev-parse', 'HEAD']).trim()
    const c = await createTaskWorktree({
      sessionId, taskId: 'c', projectDir, workspaceRoot,
      dependencies: [{ taskId: 'a', commitSha: emptyCommit }],
    })
    expect(c.baseSha).toBe(a.baseSha)
  })

  it('removes a leftover task branch when the worktree directory is already gone', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const first = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    fs.rmSync(first.path, { recursive: true, force: true })

    await removeTaskWorktree({ sessionId, taskId: 'a', workspaceRoot })

    const recreated = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    expect(recreated.path).toBe(first.path)
  })

  it('strict cleanup verifies directory + Git registration + branch are all absent', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const w = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    expect(fs.existsSync(w.path)).toBe(true)

    const state = await removeTaskWorktreeStrict({ sessionId, taskId: 'a', workspaceRoot })

    expect(state).toEqual({ directoryExists: false, registrationExists: false, branchExists: false })
    expect(isTaskWorktreeCleanupComplete(state)).toBe(true)
    expect(inspectTaskWorktreeCleanup({ sessionId, taskId: 'a', workspaceRoot })).toEqual(state)

    // The task id can be reused by the next attempt.
    const recreated = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    expect(recreated.path).toBe(w.path)
  })

  it('strict cleanup clears an orphan directory whose Git registration is already gone', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const w = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })

    // Remove registration and directory, then recreate only the directory:
    // directory exists, registration/branch are the only remaining details.
    git(['-C', paths.integration, 'worktree', 'remove', '--force', w.path])
    fs.mkdirSync(w.path, { recursive: true })
    fs.writeFileSync(path.join(w.path, 'orphan.txt'), 'orphan\n')

    const state = await removeTaskWorktreeStrict({ sessionId, taskId: 'a', workspaceRoot })

    expect(state).toEqual({ directoryExists: false, registrationExists: false, branchExists: false })
    expect(fs.existsSync(w.path)).toBe(false)
  })

  it('cleanup completeness rejects any single residual', () => {
    expect(isTaskWorktreeCleanupComplete({ directoryExists: false, registrationExists: false, branchExists: false })).toBe(true)
    expect(isTaskWorktreeCleanupComplete({ directoryExists: true, registrationExists: false, branchExists: false })).toBe(false)
    expect(isTaskWorktreeCleanupComplete({ directoryExists: false, registrationExists: true, branchExists: false })).toBe(false)
    expect(isTaskWorktreeCleanupComplete({ directoryExists: false, registrationExists: false, branchExists: true })).toBe(false)
  })

  it('refuses to remove a workspace with an unfinished operation', async () => {
    fs.writeFileSync(path.join(projectDir, 'x.ts'), 'x\n')
    const sessionId = sid()
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    writeOperation(sessionId, { type: 'accept', stage: 'prepared', taskId: 'a' }, workspaceRoot)

    await expect(removeSessionWorkspace(sessionId, workspaceRoot)).rejects.toThrow(/unfinished accept operation/)
    expect(fs.existsSync(paths.metaPath)).toBe(true)
  })

  it('squashes incremental retry commits onto baseSha so downstream cherry-pick never hits DU conflicts', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    const wA = await createTaskWorktree({ sessionId, taskId: 'task-a', dependencies: [], projectDir, workspaceRoot })
    fs.mkdirSync(path.join(wA.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wA.path, 'src', 'ChatPanel.test.tsx'), 'attempt 1\n')
    const sha1 = await commitTaskChanges({ sessionId, taskId: 'task-a', baseSha: wA.baseSha, workspaceRoot })
    expect(sha1).not.toBe(wA.baseSha)

    // Incremental retry on the same worktree modifies attempt 1's file and adds a helper.
    fs.writeFileSync(path.join(wA.path, 'src', 'ChatPanel.test.tsx'), 'attempt 2 fixed\n')
    fs.writeFileSync(path.join(wA.path, 'src', 'harness.ts'), 'export const ok = true\n')
    const sha2 = await commitTaskChanges({ sessionId, taskId: 'task-a', baseSha: wA.baseSha, workspaceRoot })
    expect(sha2).not.toBe(sha1)
    expect(git(['-C', wA.path, 'rev-parse', `${sha2}^`]).trim()).toBe(wA.baseSha)

    // Downstream task cherry-picks only the single squashed commit without conflict.
    const wB = await createTaskWorktree({
      sessionId,
      taskId: 'task-b',
      dependencies: [{ taskId: 'task-a', commitSha: sha2, baseSha: wA.baseSha }],
      projectDir,
      workspaceRoot,
    })
    expect(fs.readFileSync(path.join(wB.path, 'src', 'ChatPanel.test.tsx'), 'utf8')).toBe('attempt 2 fixed\n')
    expect(fs.readFileSync(path.join(wB.path, 'src', 'harness.ts'), 'utf8')).toBe('export const ok = true\n')
  }, 20_000)

  it('range-cherry-picks legacy multi-commit dependency branches when baseSha is provided', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    const wA = await createTaskWorktree({ sessionId, taskId: 'legacy-a', dependencies: [], projectDir, workspaceRoot })
    fs.writeFileSync(path.join(wA.path, 'panel.ts'), 'v1\n')
    // Commit twice WITHOUT baseSha (simulating a pre-fix multi-commit branch like B2's 27c440a -> d88e308).
    await commitTaskChanges({ sessionId, taskId: 'legacy-a', workspaceRoot })
    fs.writeFileSync(path.join(wA.path, 'panel.ts'), 'v2\n')
    fs.writeFileSync(path.join(wA.path, 'extra.ts'), 'extra\n')
    const tipSha = await commitTaskChanges({ sessionId, taskId: 'legacy-a', workspaceRoot })

    const wB = await createTaskWorktree({
      sessionId,
      taskId: 'legacy-b',
      dependencies: [{ taskId: 'legacy-a', commitSha: tipSha, baseSha: wA.baseSha }],
      projectDir,
      workspaceRoot,
    })
    expect(fs.readFileSync(path.join(wB.path, 'panel.ts'), 'utf8')).toBe('v2\n')
    expect(fs.readFileSync(path.join(wB.path, 'extra.ts'), 'utf8')).toBe('extra\n')
  }, 20_000)

  it('returns baseSha (no_change) when an incremental retry reverts all changes back to baseSha', async () => {
    fs.writeFileSync(path.join(projectDir, 'base.txt'), 'base\n')
    const sessionId = sid()
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    const wA = await createTaskWorktree({ sessionId, taskId: 'revert-a', dependencies: [], projectDir, workspaceRoot })
    fs.writeFileSync(path.join(wA.path, 'temp.ts'), 'tmp\n')
    await commitTaskChanges({ sessionId, taskId: 'revert-a', baseSha: wA.baseSha, workspaceRoot })

    fs.rmSync(path.join(wA.path, 'temp.ts'))
    const finalSha = await commitTaskChanges({ sessionId, taskId: 'revert-a', baseSha: wA.baseSha, workspaceRoot })
    expect(finalSha).toBe(wA.baseSha)
  })
})

describe('U14 quarantineUndeclared — 8 invariants', () => {
  let sessionId: string
  let paths: ReturnType<typeof getPaths>
  let worktree: string

  function getPaths(s: string) {
    return {
      root: path.join(workspaceRoot, s),
    }
  }

  beforeEach(async () => {
    fs.writeFileSync(path.join(projectDir, 'index.ts'), 'x\n')
    sessionId = sid()
    paths = getPaths(sessionId)
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const w = await createTaskWorktree({ sessionId, taskId: 'a', dependencies: [], projectDir, workspaceRoot })
    worktree = w.path
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'keep.ts'), 'keep\n')
    fs.writeFileSync(path.join(worktree, 'src', 'keep.ts'), 'keep2\n')
    fs.writeFileSync(path.join(worktree, 'stray.ts'), 'stray\n')
    fs.writeFileSync(path.join(worktree, 'src', 'other.ts'), 'other\n')
  })

  function quarantineDir(): string {
    return path.join(paths.root, 'backups', 'undeclared', 'a')
  }

  it('(1)(2)(7)(8) moves undeclared files including other-declared ones, clears the array, hides them', () => {
    const undeclared = ['stray.ts', 'src/other.ts', 'missing.ts']
    const result = quarantineUndeclared(
      worktree,
      ['keep.ts', 'src/keep.ts'],
      ['src/other.ts'],
      projectDir,
      quarantineDir(),
      undeclared,
    )

    expect(result.moved.sort()).toEqual(['src/other.ts', 'stray.ts'])
    expect(result.missing).toEqual(['missing.ts'])
    expect(undeclared.length).toBe(0)
    expect(fs.existsSync(path.join(quarantineDir(), 'stray.ts'))).toBe(true)
    expect(fs.existsSync(path.join(quarantineDir(), 'src', 'other.ts'))).toBe(true)
    // own declared files stay put
    expect(fs.existsSync(path.join(worktree, 'keep.ts'))).toBe(true)
    expect(fs.existsSync(path.join(worktree, 'src', 'keep.ts'))).toBe(true)
    // monitoring can no longer see undeclared files in the worktree
    expect(fs.existsSync(path.join(worktree, 'stray.ts'))).toBe(false)
    expect(fs.existsSync(path.join(worktree, 'src', 'other.ts'))).toBe(false)
  })

  it('(3)(6) mixed protection with Windows-normalized declared paths', () => {
    const undeclared = ['src\\keep.ts', 'stray.ts']
    const result = quarantineUndeclared(
      worktree,
      ['src\\keep.ts'],
      [],
      projectDir,
      quarantineDir(),
      undeclared,
    )
    expect(result.moved).toEqual(['stray.ts'])
    expect(fs.existsSync(path.join(worktree, 'src', 'keep.ts'))).toBe(true)
  })

  it('(4)(5) missing files do not crash and empty input is a no-op', () => {
    const missing = ['does-not-exist.ts']
    expect(() =>
      quarantineUndeclared(worktree, [], [], projectDir, quarantineDir(), missing),
    ).not.toThrow()
    expect(quarantineUndeclared(worktree, [], [], projectDir, quarantineDir(), []).moved).toEqual([])
  })

  it('(2) other task worktree remains untouched', async () => {
    const other = await createTaskWorktree({ sessionId, taskId: 'b', dependencies: [], projectDir, workspaceRoot })
    fs.mkdirSync(path.join(other.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(other.path, 'src', 'other.ts'), 'other\n')
    quarantineUndeclared(worktree, [], ['src/other.ts'], projectDir, quarantineDir(), ['src/other.ts'])
    expect(fs.existsSync(path.join(other.path, 'src', 'other.ts'))).toBe(true)
  })

  it('refuses shared projectDir, its subdir, its ancestor and symlink roots', () => {
    const q = quarantineDir()
    expect(() => quarantineUndeclared(projectDir, [], [], projectDir, q, ['x'])).toThrow()
    expect(() =>
      quarantineUndeclared(path.join(projectDir, 'src'), [], [], projectDir, q, ['x']),
    ).toThrow()
    expect(() => quarantineUndeclared(path.dirname(projectDir), [], [], projectDir, q, ['x'])).toThrow()

    const link = path.join(base, 'linked-project')
    if (tryJunction(projectDir, link)) {
      expect(() => quarantineUndeclared(link, [], [], projectDir, q, ['x'])).toThrow()
    }
  })

  it('refuses a quarantine dir that is the shared projectDir or a symlink', () => {
    expect(() =>
      quarantineUndeclared(worktree, [], [], projectDir, projectDir, ['stray.ts']),
    ).toThrow()
    const link = path.join(base, 'linked-q')
    if (tryJunction(projectDir, link)) {
      expect(() => quarantineUndeclared(worktree, [], [], projectDir, link, ['stray.ts'])).toThrow()
    }
  })
})

describe('U14 accept path guard', () => {
  it('accepts safe relative paths and rejects traversal, absolute, drive, UNC, ADS, reserved and symlink targets', () => {
    const root = path.join(base, 'root')
    fs.mkdirSync(root, { recursive: true })

    expect(isAcceptPathSafe('src/a.ts', root)).toBe(true)
    expect(isAcceptPathSafe('/etc/passwd', root)).toBe(false)
    expect(isAcceptPathSafe('../out.ts', root)).toBe(false)
    expect(isAcceptPathSafe('C:\\evil\\x.ts', root)).toBe(false)
    expect(isAcceptPathSafe('D:/evil', root)).toBe(false)
    expect(isAcceptPathSafe('\\\\server\\share\\x', root)).toBe(false)
    expect(isAcceptPathSafe('a.ts:stream', root)).toBe(false)
    expect(isAcceptPathSafe('CON', root)).toBe(false)
    expect(isAcceptPathSafe('src\\NUL.txt', root)).toBe(false)
    expect(isAcceptPathSafe('trailing. ', root)).toBe(false)
    expect(isAcceptPathSafe('', root)).toBe(false)

    const link = path.join(root, 'escape')
    if (tryJunction(base, link)) {
      expect(isAcceptPathSafe('escape/x.ts', root)).toBe(false)
    }
  })
})
