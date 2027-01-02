/**
 * U14 isolated-workspace core: real fs + git operations, free of DB/UI/API.
 *
 * Semantics follow docs/design/u14-isolated-workspace.md §3/§5/§9.
 */
import { createHash } from 'crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'fs'
import { dirname, join, relative, resolve } from 'path'
import { writeJsonAtomic } from '@/lib/contracts/task-contract'
import { DEFAULT_EXCLUSIONS, shouldExclude, writeGitExclude } from './exclusions'
import {
  initFastSharedIntegrationRepo,
  probeFastGitWorkspaceEligibility,
} from './fast-workspace'
import { cherryPickCommitOrRange, configureRepo, git, isAncestorCommit } from './git'
import {
  copyProjectNestedNodeModules,
  copyRootNodeModules,
  reuseNestedNodeModulesFromDependencies,
  trySeedPnpmOffline,
} from './node-modules'
import { applyWorktreeSetup } from './worktree-setup'
import {
  assertAcceptPathSafe,
  assertQuarantineRootSafe,
  assertTaskIdSafe,
  assertWorkspaceRootSafe,
  getWorkspacePaths,
  normalizeRelative,
  samePath,
} from './paths'
import type {
  CommitTaskChangesOptions,
  CopySensitiveEvidenceOptions,
  CreateTaskWorktreeOptions,
  EnsureWorkspaceOptions,
  GetTaskDiffOptions,
  Manifest,
  OperationLog,
  QuarantineResult,
  RemoveTaskWorktreeOptions,
  TaskWorktreeInfo,
  WorkspaceMeta,
  WorkspacePaths,
} from './types'

export {
  isAcceptPathSafe,
  assertAcceptPathSafe,
  assertWorkspaceRootSafe,
  assertQuarantineRootSafe,
  getWorkspacePaths,
} from './paths'
export { DEFAULT_EXCLUSIONS } from './exclusions'
export { git, gitBuffer } from './git'
export type * from './types'

const DEFAULT_NODE_MODULES_MAX = 2 * 1024 * 1024 * 1024

function copyProjectTree(src: string, dest: string): void {
  cpSync(src, dest, {
    recursive: true,
    filter: (sourcePath) => {
      const rel = resolve(src) === resolve(sourcePath) ? '' : relativeOf(src, sourcePath)
      return rel === '' || !shouldExclude(rel)
    },
  })
}

function relativeOf(base: string, target: string): string {
  return normalizeRelative(relative(resolve(base), resolve(target)))
}

/** Separator-agnostic containment check for Windows/posix. */
function isInside(child: string, parent: string): boolean {
  const c = resolve(child).replace(/\\/g, '/')
  const p = resolve(parent).replace(/\\/g, '/')
  return c === p || c.startsWith(p + '/')
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** Walk a tree into `path -> {sha256,size,mode}`. Symlinks and .git are skipped. */
export function buildManifest(root: string): Manifest {
  const result: Manifest = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (entry.name === '.git') continue
        walk(full)
        continue
      }
      if (!entry.isFile()) continue
      const rel = normalizeRelative(relativeOf(root, full))
      const stat = statSync(full)
      result[rel] = { sha256: sha256File(full), size: stat.size, mode: stat.mode }
    }
  }
  walk(root)
  return result
}

/** Atomic JSON write with random suffix, temp cleanup, and Windows NTFS fallback. */
export function atomicWriteJson(file: string, data: unknown): void {
  writeJsonAtomic(file, data)
}

export function readMeta(sessionId: string, workspaceRoot?: string): WorkspaceMeta {
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  if (!existsSync(paths.metaPath)) {
    throw new Error(`Workspace meta not found: ${paths.metaPath}`)
  }
  return JSON.parse(readFileSync(paths.metaPath, 'utf8')) as WorkspaceMeta
}

export function writeMeta(sessionId: string, meta: WorkspaceMeta, workspaceRoot?: string): void {
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  atomicWriteJson(paths.metaPath, meta)
}

export function writeOperation(
  sessionId: string,
  operation: OperationLog,
  workspaceRoot?: string,
): void {
  const meta = readMeta(sessionId, workspaceRoot)
  if (meta.operation && meta.operation.stage !== 'done') {
    throw new Error('Pending U14 operation; run startup recovery before starting another review action')
  }
  meta.operation = operation
  writeMeta(sessionId, meta, workspaceRoot)
}

export function clearOperation(sessionId: string, workspaceRoot?: string): void {
  const meta = readMeta(sessionId, workspaceRoot)
  meta.operation = null
  writeMeta(sessionId, meta, workspaceRoot)
}

/**
 * Create the per-session workspace: copy the current working tree (including
 * dirty/untracked source), init a private git repo, commit `base`, point
 * `accepted` at it and write meta.json + manifest.json.
 */
export async function ensureSessionWorkspace({
  sessionId,
  projectDir,
  workspaceRoot,
  nodeModulesMode = 'copy',
  workspaceMode,
  fastThreshold,
}: EnsureWorkspaceOptions): Promise<WorkspacePaths> {
  const absProject = resolve(projectDir)
  if (!existsSync(absProject) || !statSync(absProject).isDirectory()) {
    throw new Error(`projectDir is not a directory: ${projectDir}`)
  }

  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  assertWorkspaceRootSafe(paths.root, absProject)
  if (existsSync(paths.metaPath)) {
    const meta = readMeta(sessionId, workspaceRoot)
    if (!samePath(meta.projectDir, absProject)) {
      throw new Error(`Workspace for session ${sessionId} belongs to ${meta.projectDir}, not ${absProject}`)
    }
    return paths
  }

  const existedBefore = existsSync(paths.root)
  try {
    mkdirSync(paths.root, { recursive: true, mode: 0o700 })
    mkdirSync(paths.tasksDir, { recursive: true })
    mkdirSync(paths.backupsDir, { recursive: true, mode: 0o700 })
    mkdirSync(join(paths.backupsDir, 'undeclared'), { recursive: true, mode: 0o700 })
    mkdirSync(join(paths.backupsDir, 'evidence'), { recursive: true, mode: 0o700 })
    mkdirSync(paths.emptyHooksDir, { recursive: true })

    let baselineSha = ''
    let manifest: Manifest = {}
    let resolvedMode: 'copy' | 'git-shared' = 'copy'
    let trackedFileCount: number | undefined

    const fastProbe = probeFastGitWorkspaceEligibility(absProject, {
      mode: workspaceMode,
      threshold: fastThreshold,
    })
    if (fastProbe.eligible) {
      try {
        const fastInit = initFastSharedIntegrationRepo(absProject, paths)
        baselineSha = fastInit.baselineSha
        manifest = fastInit.manifest
        resolvedMode = 'git-shared'
        trackedFileCount = fastProbe.trackedFileCount
      } catch (fastErr) {
        console.warn('[u14] git-shared 快速模式初始化失败，自动回退 copy 模式:', fastErr instanceof Error ? fastErr.message : String(fastErr))
        if (existsSync(paths.integration)) {
          rmSync(paths.integration, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
          if (existsSync(paths.integration)) {
            throw new Error(`git-shared 回退清理失败，目录仍存在: ${paths.integration}`)
          }
        }
      }
    }

    if (resolvedMode === 'copy') {
      mkdirSync(paths.integration, { recursive: true })
      copyProjectTree(absProject, paths.integration)
      git(['init', '-b', 'base'], paths.integration)
      configureRepo(paths.integration, paths.emptyHooksDir)
      writeGitExclude(paths.integration)
      git(['add', '-A'], paths.integration)
      git(['commit', '--allow-empty', '-m', 'agenthub baseline'], paths.integration)
      baselineSha = git(['rev-parse', 'HEAD'], paths.integration).trim()
      git(['branch', 'accepted'], paths.integration)
      git(['checkout', 'accepted'], paths.integration)
      manifest = buildManifest(paths.integration)
    }

    const meta: WorkspaceMeta = {
      version: 1,
      sessionId,
      projectDir: absProject,
      baselineSha,
      acceptedSha: baselineSha,
      lastStableAcceptedSha: baselineSha,
      acceptedOrder: [],
      activeBatch: null,
      operation: null,
      createdAt: new Date().toISOString(),
      exclusions: [...DEFAULT_EXCLUSIONS],
      nodeModulesMode,
      workspaceMode: resolvedMode,
      ...(trackedFileCount !== undefined ? { trackedFileCount } : {}),
    }
    atomicWriteJson(paths.manifestPath, manifest)
    atomicWriteJson(paths.metaPath, meta)
    return paths
  } catch (err) {
    if (!existedBefore && existsSync(paths.root)) {
      try { rmSync(paths.root, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    throw err
  }
}

/**
 * Open a task worktree from `accepted`, optionally cherry-picking pending
 * dependency commits, then return the HEAD sha the agent should build on.
 */
function commitIsAncestor(worktree: string, commit: string): boolean {
  try {
    git(['-C', worktree, 'merge-base', '--is-ancestor', commit, 'HEAD'])
    return true
  } catch {
    return false
  }
}

function commitHasChanges(worktree: string, commit: string): boolean {
  try {
    const changed = git([
      '-C', worktree, 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', commit,
    ]).trim()
    return changed.length > 0
  } catch {
    // Let cherry-pick report the real error if the object is unreadable.
    return true
  }
}

export async function createTaskWorktree({
  sessionId,
  taskId,
  dependencies,
  projectDir,
  workspaceRoot,
  nodeModulesMaxBytes = DEFAULT_NODE_MODULES_MAX,
}: CreateTaskWorktreeOptions): Promise<TaskWorktreeInfo> {
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const meta = readMeta(sessionId, workspaceRoot)
  const worktree = join(paths.tasksDir, taskId)
  if (existsSync(worktree)) throw new Error(`Task worktree already exists: ${taskId}`)

  const branch = `task/${taskId}`
  git(['-C', paths.integration, 'worktree', 'add', '-b', branch, worktree, 'accepted'])

  try {
    for (const dep of dependencies) {
      // A completed no-file task has commitSha === baseSha (or an empty
      // commit). Replaying an ancestor/empty commit stops cherry-pick and
      // falsely fails the downstream worktree.
      if (commitIsAncestor(worktree, dep.commitSha)) continue
      if (!commitHasChanges(worktree, dep.commitSha)) continue
      cherryPickCommitOrRange(worktree, dep.commitSha, dep.baseSha, `task ${dep.taskId}`)
    }
    if (meta.nodeModulesMode === 'copy') {
      const absProjectDir = resolve(projectDir)
      const pnpmSeeded = trySeedPnpmOffline(worktree)
      if (!pnpmSeeded.ok) {
        copyRootNodeModules(absProjectDir, worktree, nodeModulesMaxBytes)
        copyProjectNestedNodeModules(absProjectDir, worktree, nodeModulesMaxBytes)
      }
      // Dependency cherry-picks ran first so nested package.json files are
      // present when matching dependency worktrees' node_modules directories.
      reuseNestedNodeModulesFromDependencies({
        worktree,
        dependencyTaskIds: dependencies.map(d => d.taskId),
        tasksDir: paths.tasksDir,
        maxBytes: nodeModulesMaxBytes,
      })
    }
    applyWorktreeSetup({
      projectDir: resolve(projectDir),
      worktree,
      integrationDir: paths.integration,
    })
  } catch (err) {
    // Leave the failed worktree for diagnosis instead of half-cleaning it.
    throw err
  }

  const baseSha = git(['-C', worktree, 'rev-parse', 'HEAD']).trim()
  return { sessionId, taskId, path: worktree, branch, baseSha }
}

/**
 * Commit all (non-ignored) task changes as a single atomic commit relative to
 * `baseSha` (when provided). Squashing prior incremental attempt commits back
 * onto `baseSha` preserves the U14 invariant so downstream cherry-picks and
 * Accept never miss parent commits.
 */
function hasStagedChanges(worktree: string): boolean {
  try {
    git(['-C', worktree, 'diff', '--cached', '--quiet'])
    return false
  } catch {
    return true
  }
}

function parentCommitShas(worktree: string, commitSha: string): string[] {
  try {
    const parts = git(['-C', worktree, 'rev-list', '--parents', '-n', '1', commitSha]).trim().split(/\s+/)
    return parts.slice(1).filter(Boolean)
  } catch {
    return []
  }
}

export async function commitTaskChanges({
  sessionId,
  taskId,
  baseSha,
  message,
  workspaceRoot,
}: CommitTaskChangesOptions): Promise<string> {
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const worktree = join(paths.tasksDir, taskId)
  if (!existsSync(worktree)) throw new Error(`Task worktree not found: ${taskId}`)

  // Re-attach branch if an agent left the worktree in detached HEAD state.
  const currentBranch = git(['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD']).trim()
  if (currentBranch === 'HEAD') {
    git(['-C', worktree, 'checkout', '-B', `task/${taskId}`], worktree)
  }

  const head = git(['-C', worktree, 'rev-parse', 'HEAD']).trim()
  const status = git(['-C', worktree, 'status', '--porcelain']).trim()

  if (baseSha && head.toLowerCase() !== baseSha.toLowerCase()) {
    if (!isAncestorCommit(worktree, baseSha, 'HEAD')) {
      throw new Error(`Task worktree HEAD (${head}) is not a descendant of baseSha (${baseSha})`)
    }
    const parents = parentCommitShas(worktree, head)
    if (!status && parents.length === 1 && parents[0].toLowerCase() === baseSha.toLowerCase()) {
      return head
    }
    git(['-C', worktree, 'reset', '--soft', baseSha], worktree)
    git(['-C', worktree, 'add', '-A'])
    if (!hasStagedChanges(worktree)) return baseSha
  } else if (!status) {
    return head
  } else {
    git(['-C', worktree, 'add', '-A'])
    if (!hasStagedChanges(worktree)) return baseSha || head
  }

  git(['-C', worktree, 'commit', '-m', message || `task ${taskId}`], worktree, {
    env: { GIT_EDITOR: 'true' },
  })
  return git(['-C', worktree, 'rev-parse', 'HEAD']).trim()
}

/** Server-side diff from the task's own baseSha (dependency closure) to its commit. */
export async function getTaskDiff({
  sessionId,
  taskId,
  baseSha,
  commitSha,
  workspaceRoot,
}: GetTaskDiffOptions): Promise<{ files: string[]; diff: string }> {
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const nameOnly = git([
    '-C',
    paths.integration,
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    baseSha,
    commitSha,
  ])
  const files = nameOnly
    .split('\0')
    .map((f) => normalizeRelative(f.trim()))
    .filter(Boolean)
  const diff = git([
    '-C',
    paths.integration,
    'diff',
    '--no-ext-diff',
    baseSha,
    commitSha,
  ])
  return { files, diff }
}

/**
 * Quarantine ordinary undeclared files (including files declared by OTHER
 * tasks) out of a task worktree into `backups/undeclared/<taskId>/`.
 *
 * - Own-declared files are protected in place.
 * - Other-declared files are still moved in THIS worktree (docs §9 invariant 2);
 *   they are not deleted and never enter the commit. The other task's own
 *   worktree is unaffected because this function only touches `worktree`.
 * - Missing files are a no-op (invariant 4); empty input is a no-op (invariant 5).
 * - The passed `undeclaredFiles` array is cleared in place (invariant 7).
 * - Shared projectDir / its subdir / its ancestor / symlink roots are refused.
 */
function isTrackedInRef(worktree: string, ref: string, rel: string): boolean {
  try {
    git(['-C', worktree, 'cat-file', '-e', `${ref}:${rel}`])
    return true
  } catch {
    return false
  }
}

export function quarantineUndeclared(
  worktree: string,
  ownDeclaredFiles: string[],
  _otherDeclaredFiles: string[],
  sharedProjectDir: string,
  quarantineDir: string,
  undeclaredFiles: string[],
  holder?: { undeclared: string[] },
  baseRef = 'HEAD',
): QuarantineResult {
  assertQuarantineRootSafe(worktree, sharedProjectDir)
  assertQuarantineRootSafe(quarantineDir, sharedProjectDir)

  const key = (p: string) => normalizeRelative(p).toLowerCase()
  const own = new Set(ownDeclaredFiles.map(key))
  const other = new Set(_otherDeclaredFiles.map(key))
  const result: QuarantineResult = { moved: [], missing: [], protected: [], otherDeclaredMoved: [] }

  const wtRoot = resolve(worktree)
  const qRoot = resolve(quarantineDir)

  for (const raw of undeclaredFiles) {
    const rel = normalizeRelative(raw)
    if (!rel) continue
    if (own.has(key(rel))) {
      result.protected.push(rel)
      continue
    }

    const segments = rel.split('/').filter(Boolean)
    if (segments.some((s) => s === '..' || s === '.')) {
      throw new Error(`Unsafe undeclared path: ${raw}`)
    }
    const src = resolve(wtRoot, ...segments)
    const dest = resolve(qRoot, ...segments)
    if (!isInside(src, wtRoot)) {
      throw new Error(`Undeclared path escapes worktree: ${raw}`)
    }

    const trackedAtBase = isTrackedInRef(worktree, baseRef, rel)
    if (!existsSync(src)) {
      if (trackedAtBase) {
        try { git(['-C', worktree, 'checkout', baseRef, '--', rel]) } catch { /* best effort */ }
      } else {
        result.missing.push(rel)
      }
      continue
    }
    mkdirSync(dirname(dest), { recursive: true })
    if (existsSync(dest)) {
      try { rmSync(dest, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    if (trackedAtBase) {
      copyFileSync(src, dest)
      git(['-C', worktree, 'checkout', baseRef, '--', rel])
    } else {
      // If an agent self-committed an undeclared file onto the task branch,
      // remove it from index as well so the commit diff stays clean.
      if (lstatSync(src).isDirectory()) {
        cpSync(src, dest, { recursive: true })
      } else {
        copyFileSync(src, dest)
      }
      try { git(['-C', worktree, 'rm', '-rf', '--ignore-unmatch', '--', rel]) } catch { /* untracked */ }
      if (existsSync(src)) {
        try { rmSync(src, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
    result.moved.push(rel)
    if (other.has(key(rel))) result.otherDeclaredMoved.push(rel)
  }

  undeclaredFiles.length = 0
  if (holder) holder.undeclared = []
  return result
}

/** Copy sensitive changed files into `backups/evidence/<taskId>/` before discarding a worktree. */
export function copySensitiveEvidence({
  sessionId,
  taskId,
  worktree,
  files,
  workspaceRoot,
}: CopySensitiveEvidenceOptions): string[] {
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const evidenceRoot = join(paths.backupsDir, 'evidence', taskId)
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 })
  try {
    chmodSync(evidenceRoot, 0o700)
  } catch {
    // best effort on platforms without POSIX mode bits
  }
  const written: string[] = []

  for (const raw of files) {
    const rel = normalizeRelative(raw)
    if (!rel) continue
    assertAcceptPathSafe(rel, worktree)
    const src = resolve(worktree, ...rel.split('/').filter(Boolean))
    if (!existsSync(src) || lstatSync(src).isSymbolicLink()) continue
    const dest = resolve(evidenceRoot, ...rel.split('/').filter(Boolean))
    const destDir = dirname(dest)
    mkdirSync(destDir, { recursive: true, mode: 0o700 })
    try {
      chmodSync(destDir, 0o700)
    } catch {
      // best effort on platforms without POSIX mode bits
    }
    copyFileSync(src, dest)
    try {
      chmodSync(dest, 0o600)
    } catch {
      // best effort on platforms without POSIX mode bits
    }
    written.push(dest)
  }
  return written
}

/** Remove a task worktree and its branch. Idempotent when already gone. */
export async function removeTaskWorktree({
  sessionId,
  taskId,
  workspaceRoot,
}: RemoveTaskWorktreeOptions): Promise<void> {
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const worktree = join(paths.tasksDir, taskId)
  if (existsSync(worktree)) {
    try {
      git(['-C', paths.integration, 'worktree', 'remove', '--force', worktree])
    } catch (err) {
      if (existsSync(worktree)) throw err
      // The directory may already be gone while metadata still needs pruning.
    }
  }
  // A missing directory can still leave a registered worktree and a task
  // branch behind. Prune before deleting the branch so redo can recreate it.
  try { git(['-C', paths.integration, 'worktree', 'prune']) } catch { /* best effort */ }
  try {
    git(['-C', paths.integration, 'branch', '-D', `task/${taskId}`])
  } catch {
    // branch may already be gone
  }
}

// ── Strict cleanup for redo (TODO-NEXT Phase 2.7.4) ──────────────────────────

export interface TaskWorktreeCleanupState {
  directoryExists: boolean
  registrationExists: boolean
  branchExists: boolean
}

export class WorkspaceCleanupError extends Error {
  readonly code = 'WORKSPACE_CLEANUP_FAILED'

  constructor(
    message: string,
    readonly state: TaskWorktreeCleanupState,
    readonly cause?: unknown,
  ) {
    super(message)
    this.name = 'WorkspaceCleanupError'
  }
}

export function isTaskWorktreeCleanupComplete(state: TaskWorktreeCleanupState): boolean {
  return !state.directoryExists && !state.registrationExists && !state.branchExists
}

function listWorktreePaths(integration: string): string[] {
  const output = git(['-C', integration, 'worktree', 'list', '--porcelain'])
  return output
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length).trim())
    .filter(Boolean)
}

/**
 * Inspect all three residuals that make a redo unsafe:
 * worktree directory, git worktree registration and task/<id> branch.
 */
export function inspectTaskWorktreeCleanup({
  sessionId,
  taskId,
  workspaceRoot,
}: RemoveTaskWorktreeOptions): TaskWorktreeCleanupState {
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const worktree = join(paths.tasksDir, taskId)
  const directoryExists = existsSync(worktree)

  let registrationExists = false
  let branchExists = false
  if (existsSync(paths.integration)) {
    try {
      registrationExists = listWorktreePaths(paths.integration).some(path => samePath(path, worktree))
    } catch (err) {
      // Cannot confirm the registration is gone -> fail closed.
      throw new WorkspaceCleanupError(
        `无法读取任务 ${taskId} 的 Git worktree 注册项`,
        { directoryExists, registrationExists: true, branchExists: false },
        err,
      )
    }
    try {
      git(['-C', paths.integration, 'show-ref', '--verify', '--quiet', `refs/heads/task/${taskId}`])
      branchExists = true
    } catch {
      branchExists = false
    }
  }

  return { directoryExists, registrationExists, branchExists }
}

function describeCleanupState(state: TaskWorktreeCleanupState): string {
  const parts: string[] = []
  if (state.directoryExists) parts.push('工作树目录仍存在')
  if (state.registrationExists) parts.push('Git worktree 注册项仍存在')
  if (state.branchExists) parts.push('task 分支仍存在')
  return parts.join('；')
}

/**
 * Redo cleanup transaction precondition: the worktree directory, its Git
 * registration and `task/<id>` branch must all be absent. Any residue throws
 * `WorkspaceCleanupError`; callers must keep task.status and workspacePath.
 */
export async function removeTaskWorktreeStrict(
  opts: RemoveTaskWorktreeOptions,
): Promise<TaskWorktreeCleanupState> {
  const { sessionId, taskId, workspaceRoot } = opts
  assertTaskIdSafe(taskId)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const worktree = join(paths.tasksDir, taskId)

  if (existsSync(worktree) && lstatSync(worktree).isSymbolicLink()) {
    throw new WorkspaceCleanupError(
      `拒绝清理符号链接工作树：${worktree}`,
      { directoryExists: true, registrationExists: false, branchExists: false },
    )
  }

  try {
    await removeTaskWorktree(opts)
  } catch {
    // Fall through to the direct orphan-directory check below. A registered
    // worktree that cannot be removed is reported by the final inspection.
  }

  // `git worktree remove` refuses to touch a directory it does not know about.
  // If the registration is already gone, the directory is an orphan copy that
  // is safe to delete directly (it lives under tasks/<taskId>).
  if (existsSync(worktree)) {
    let registered = true
    try {
      registered = inspectTaskWorktreeCleanup(opts).registrationExists
    } catch {
      registered = true
    }
    if (!registered) {
      if (lstatSync(worktree).isSymbolicLink()) {
        throw new WorkspaceCleanupError(
          `拒绝清理符号链接工作树：${worktree}`,
          { directoryExists: true, registrationExists: false, branchExists: false },
        )
      }
      rmSync(worktree, { recursive: true, force: true, maxRetries: 4 })
    }
  }

  // One retry for the two git-side residuals after a partial first pass.
  if (existsSync(paths.integration)) {
    try {
      const before = inspectTaskWorktreeCleanup(opts)
      if (before.registrationExists) {
        try { git(['-C', paths.integration, 'worktree', 'prune']) } catch { /* inspection reports */ }
      }
      if (before.branchExists) {
        try { git(['-C', paths.integration, 'branch', '-D', `task/${taskId}`]) } catch { /* inspection reports */ }
      }
    } catch {
      // The final inspection below turns an unreadable repo into a cleanup error.
    }
  }

  const state = inspectTaskWorktreeCleanup(opts)
  if (!isTaskWorktreeCleanupComplete(state)) {
    throw new WorkspaceCleanupError(
      `任务 ${taskId} 的工作树清理未完成：${describeCleanupState(state)}`,
      state,
    )
  }
  return state
}

/** Delete the whole session workspace after refusing symlink/overlap roots. */
export async function removeSessionWorkspace(sessionId: string, workspaceRoot?: string): Promise<void> {
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  if (!existsSync(paths.root)) return
  if (lstatSync(paths.root).isSymbolicLink()) {
    throw new Error(`Refusing to remove a symlink workspace root: ${paths.root}`)
  }
  if (existsSync(paths.metaPath)) {
    let meta: ReturnType<typeof readMeta>
    try {
      meta = readMeta(sessionId, workspaceRoot)
    } catch (err) {
      // A corrupt meta must not turn into a recursive delete of an unknown path.
      throw new Error(`Cannot verify workspace root before removal: ${(err as Error).message}`)
    }
    if (meta.operation && meta.operation.stage !== 'done') {
      // The workspace contains the journal and backups needed to repair projectDir.
      throw new Error(`Refusing to remove workspace with unfinished ${meta.operation.type} operation (${meta.operation.stage})`)
    }
    assertWorkspaceRootSafe(paths.root, meta.projectDir)
  }
  rmSync(paths.root, { recursive: true, force: true, maxRetries: 4 })
}
