import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeFastGitWorkspaceEligibility } from '@/lib/u14/fast-workspace'
import { buffersEqualForConflictCheck } from '@/lib/u14/actions'
import { git, gitBuffer } from '@/lib/u14/git'
import {
  commitTaskChanges,
  createTaskWorktree,
  ensureSessionWorkspace,
  getTaskDiff,
  readMeta,
  removeSessionWorkspace,
  removeTaskWorktreeStrict,
} from '@/lib/u14/workspace'

function initRepo(dir: string): string {
  git(['init', '-b', 'main'], dir)
  git(['config', 'user.email', 'dev@local'], dir)
  git(['config', 'user.name', 'Dev'], dir)
  writeFileSync(join(dir, 'index.ts'), 'export const v = 1\n', 'utf8')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'core.ts'), 'export const core = true\n', 'utf8')
  git(['add', '-A'], dir)
  git(['commit', '-m', 'initial commit'], dir)
  return git(['rev-parse', 'HEAD'], dir).trim()
}

describe('Phase 2.11 #3: Shared-object native git worktree large-repo fast mode', () => {
  let base = ''
  let projectDir = ''
  let workspaceRoot = ''

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agenthub-p211-fast-'))
    projectDir = join(base, 'repo')
    workspaceRoot = join(base, 'workspaces')
    mkdirSync(projectDir, { recursive: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    try { rmSync(base, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('probes eligibility accurately: rejects non-git, dirty trees, below-threshold auto, and copy escape hatch', () => {
    // 1. Non-git directory
    writeFileSync(join(projectDir, 'a.ts'), 'export {}\n')
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'fast' })).toEqual({
      eligible: false,
      reason: 'not_git_repo',
    })

    // 2. Clean Git repo
    const headSha = initRepo(projectDir)
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'copy' })).toEqual({
      eligible: false,
      reason: 'mode_copy',
    })
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'auto', threshold: 500 })).toEqual({
      eligible: false,
      reason: 'below_threshold',
      trackedFileCount: 3,
    })
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'fast' })).toEqual({
      eligible: true,
      headSha,
      trackedFileCount: 3,
    })
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'auto', threshold: 2 })).toEqual({
      eligible: true,
      headSha,
      trackedFileCount: 3,
    })

    // 3. Dirty tracked file falls back to copy mode so WIP edits are captured
    writeFileSync(join(projectDir, 'index.ts'), 'export const v = 2 // dirty\n', 'utf8')
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'fast' })).toEqual({
      eligible: false,
      reason: 'dirty_worktree',
    })

    // 4. Clean tracked + untracked source file also falls back to copy mode
    git(['checkout', '--', 'index.ts'], projectDir)
    writeFileSync(join(projectDir, 'wip.ts'), 'export const wip = true\n', 'utf8')
    expect(probeFastGitWorkspaceEligibility(projectDir, { mode: 'fast' })).toEqual({
      eligible: false,
      reason: 'dirty_worktree',
    })
  }, 30_000)

  it('runs full U14 worktree/commit/diff/dependency-cherry-pick/cleanup lifecycle in git-shared mode without touching projectDir/.git', async () => {
    const headSha = initRepo(projectDir)
    const userBranchesBefore = git(['branch', '--list'], projectDir)
    const userWorktreesBefore = git(['worktree', 'list'], projectDir)

    const sessionId = 'fast-sess-1'
    const paths = await ensureSessionWorkspace({
      sessionId,
      projectDir,
      workspaceRoot,
      workspaceMode: 'fast',
    })

    const meta = readMeta(sessionId, workspaceRoot)
    expect(meta.workspaceMode).toBe('git-shared')
    expect(meta.baselineSha).toBe(headSha)
    expect(meta.acceptedSha).toBe(headSha)
    expect(meta.trackedFileCount).toBe(2)

    // Alternates points to projectDir/.git/objects; origin remote is stripped (no accidental push to user repo)
    const alternatesPath = join(paths.integration, '.git', 'objects', 'info', 'alternates')
    expect(existsSync(alternatesPath)).toBe(true)
    expect(git(['-C', paths.integration, 'remote']).trim()).toBe('')

    // Fast manifest comes from git ls-tree (gitBlob populated, zero sync file hashing)
    const manifest = JSON.parse(readFileSync(paths.manifestPath, 'utf8'))
    expect(manifest['index.ts'].gitBlob).toMatch(/^[0-9a-f]{40}$/)
    expect(manifest['src/core.ts'].gitBlob).toMatch(/^[0-9a-f]{40}$/)

    // Task 1 creates a new file on native worktree
    const wt1 = await createTaskWorktree({
      sessionId,
      taskId: 'task-fast-1',
      dependencies: [],
      projectDir,
      workspaceRoot,
    })
    writeFileSync(join(wt1.path, 'src', 'feature.ts'), 'export const feat = 1\n', 'utf8')
    const sha1 = await commitTaskChanges({
      sessionId,
      taskId: 'task-fast-1',
      baseSha: wt1.baseSha,
      workspaceRoot,
    })
    const diff1 = await getTaskDiff({
      sessionId,
      taskId: 'task-fast-1',
      baseSha: wt1.baseSha,
      commitSha: sha1,
      workspaceRoot,
    })
    expect(diff1.files).toEqual(['src/feature.ts'])

    // Task 2 depends on Task 1 and receives src/feature.ts via cherry-pick
    const wt2 = await createTaskWorktree({
      sessionId,
      taskId: 'task-fast-2',
      dependencies: [{ taskId: 'task-fast-1', commitSha: sha1, baseSha: wt1.baseSha }],
      projectDir,
      workspaceRoot,
    })
    expect(readFileSync(join(wt2.path, 'src', 'feature.ts'), 'utf8')).toContain('feat = 1')

    // Strict cleanup & session removal leave user's projectDir and projectDir/.git 100% untouched
    await removeTaskWorktreeStrict({ sessionId, taskId: 'task-fast-2', workspaceRoot })
    await removeTaskWorktreeStrict({ sessionId, taskId: 'task-fast-1', workspaceRoot })
    await removeSessionWorkspace(sessionId, workspaceRoot)

    expect(existsSync(paths.root)).toBe(false)
    expect(existsSync(join(projectDir, 'src', 'feature.ts'))).toBe(false)
    expect(git(['branch', '--list'], projectDir)).toBe(userBranchesBefore)
    expect(git(['worktree', 'list'], projectDir)).toBe(userWorktreesBefore)
    expect(git(['status', '--porcelain'], projectDir).trim()).toBe('')
  }, 30_000)

  it('auto-switches to git-shared mode above threshold and preserves full file index on 550-file repo', async () => {
    git(['init', '-b', 'main'], projectDir)
    git(['config', 'user.email', 'dev@local'], projectDir)
    git(['config', 'user.name', 'Dev'], projectDir)
    mkdirSync(join(projectDir, 'packages'), { recursive: true })
    for (let i = 0; i < 550; i++) {
      const bucket = join(projectDir, 'packages', `mod-${Math.floor(i / 50)}`)
      mkdirSync(bucket, { recursive: true })
      writeFileSync(join(bucket, `file_${i}.ts`), `export const n_${i} = ${i}\n`, 'utf8')
    }
    git(['add', '-A'], projectDir)
    git(['commit', '-m', 'seed 550 files'], projectDir)

    const sessionId = 'fast-large-auto'
    const paths = await ensureSessionWorkspace({
      sessionId,
      projectDir,
      workspaceRoot,
      // Default mode='auto' and threshold=500 -> should auto-pick git-shared
    })
    const meta = readMeta(sessionId, workspaceRoot)
    expect(meta.workspaceMode).toBe('git-shared')
    expect(meta.trackedFileCount).toBe(550)

    const manifest = JSON.parse(readFileSync(paths.manifestPath, 'utf8'))
    expect(Object.keys(manifest)).toHaveLength(550)

    await removeSessionWorkspace(sessionId, workspaceRoot)
  }, 30_000)

  it('treats CRLF vs LF text files as unmodified in git-shared conflict preflight while still failing on real edits and binary diffs', async () => {
    // Pure buffer semantics
    const lfText = Buffer.from('export const a = 1\nexport const b = 2\n', 'utf8')
    const crlfText = Buffer.from('export const a = 1\r\nexport const b = 2\r\n', 'utf8')
    const editedCrlf = Buffer.from('export const a = 9\r\nexport const b = 2\r\n', 'utf8')
    const binLf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x01])
    const binCrlf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x01])

    expect(buffersEqualForConflictCheck(lfText, crlfText, 'git-shared')).toBe(true)
    expect(buffersEqualForConflictCheck(lfText, crlfText, 'copy')).toBe(false)
    expect(buffersEqualForConflictCheck(lfText, editedCrlf, 'git-shared')).toBe(false)
    expect(buffersEqualForConflictCheck(binLf, binCrlf, 'git-shared')).toBe(false)
    expect(buffersEqualForConflictCheck(null, null, 'git-shared')).toBe(true)
    expect(buffersEqualForConflictCheck(lfText, null, 'git-shared')).toBe(false)

    // Real Git repo with LF object database and CRLF working tree checkout (Windows core.autocrlf=true)
    git(['init', '-b', 'main'], projectDir)
    git(['config', 'user.email', 'dev@local'], projectDir)
    git(['config', 'user.name', 'Dev'], projectDir)
    git(['config', 'core.autocrlf', 'true'], projectDir)
    writeFileSync(join(projectDir, 'index.ts'), 'export const a = 1\r\nexport const b = 2\r\n', 'utf8')
    git(['add', 'index.ts'], projectDir)
    git(['commit', '-m', 'seed crlf checkout'], projectDir)
    // Re-checkout to guarantee working tree holds CRLF while Git object holds LF
    rmSync(join(projectDir, 'index.ts'))
    git(['checkout', '--', 'index.ts'], projectDir)

    const sessionId = 'fast-crlf-check'
    const paths = await ensureSessionWorkspace({
      sessionId,
      projectDir,
      workspaceRoot,
      workspaceMode: 'fast',
    })
    const meta = readMeta(sessionId, workspaceRoot)
    expect(meta.workspaceMode).toBe('git-shared')

    const gitObjBytes = gitBuffer(['-C', paths.integration, 'show', `${meta.baselineSha}:index.ts`])
    const diskBytes = readFileSync(join(projectDir, 'index.ts'))
    expect(gitObjBytes.includes(0x0d)).toBe(false)
    expect(diskBytes.includes(0x0d)).toBe(true)

    // Clean Windows CRLF working tree must pass conflict check without false ACCEPT_CONFLICT
    expect(buffersEqualForConflictCheck(gitObjBytes, diskBytes, meta.workspaceMode)).toBe(true)
    // Any genuine content modification on disk must still trigger conflict
    writeFileSync(join(projectDir, 'index.ts'), 'export const a = 999\r\nexport const b = 2\r\n', 'utf8')
    expect(buffersEqualForConflictCheck(gitObjBytes, readFileSync(join(projectDir, 'index.ts')), meta.workspaceMode)).toBe(false)

    await removeSessionWorkspace(sessionId, workspaceRoot)
  }, 30_000)
})
