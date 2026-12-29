/**
 * U14 isolated-workspace core types.
 *
 * Pure data contracts only: no DB, no UI, no API. See
 * docs/design/u14-isolated-workspace.md §3/§5/§9 for the semantics.
 */

export type NodeModulesMode = 'copy' | 'none'
export type WorkspaceInitMode = 'copy' | 'git-shared'

/** All paths are absolute. The layout is relative to `root`. */
export interface WorkspacePaths {
  sessionId: string
  /** `<workspaceRoot>/<sessionId>` */
  root: string
  /** `<root>/integration` — private git repo + accepted worktree */
  integration: string
  /** `<root>/tasks` — one git worktree per task */
  tasksDir: string
  /** `<root>/backups` */
  backupsDir: string
  /** `<root>/meta.json` */
  metaPath: string
  /** `<root>/manifest.json` */
  manifestPath: string
  /** `<root>/empty-hooks` — used for core.hooksPath */
  emptyHooksDir: string
}

export interface OperationLog {
  type: string
  stage: string
  [key: string]: unknown
}

export type WorkspaceLifecycleState = 'active' | 'cleanup_pending' | 'clean'

export interface TaskCleanupRecord {
  state: WorkspaceLifecycleState
  attempts: number
  updatedAt: string
  lastError?: string
  slotFreed?: boolean
  evacuatedPaths?: string[]
  evidence?: {
    directoryExists: boolean
    registrationExists: boolean
    branchExists: boolean
  }
}

export interface WorkspaceMeta {
  version: 1
  sessionId: string
  projectDir: string
  baselineSha: string
  acceptedSha: string
  lastStableAcceptedSha: string
  acceptedOrder: string[]
  activeBatch: string | null
  operation: OperationLog | null
  createdAt: string
  exclusions: string[]
  nodeModulesMode: NodeModulesMode
  /** Phase 2.11 #3 workspace initialization backend (`copy` | `git-shared`). */
  workspaceMode?: WorkspaceInitMode
  /** Tracked file count observed when fast shared-object mode was selected. */
  trackedFileCount?: number
  /** Phase 2.9 resource ownership state (`active` | `cleanup_pending` | `clean`). */
  workspaceState?: WorkspaceLifecycleState
  /** Per-task cleanup status & retry evidence. */
  taskCleanup?: Record<string, TaskCleanupRecord>
  /** Original worktree baseline sha per unfinished task (survives across execution turns). */
  taskBaseShas?: Record<string, string>
  /** Fingerprint of dependency commit SHAs used when building each unfinished task's worktree. */
  taskDepFingerprints?: Record<string, string>
}

export interface ManifestEntry {
  sha256: string
  /** Git blob OID populated in `git-shared` fast mode (avoids synchronous full-tree SHA-256). */
  gitBlob?: string
  size: number
  mode: number
}

/** path (forward-slash, relative to integration root) -> hash metadata */
export type Manifest = Record<string, ManifestEntry>

export interface TaskDependency {
  taskId: string
  commitSha: string
  /** Optional baseline sha of the dependency branch (defense-in-depth for multi-commit ranges). */
  baseSha?: string
}

export interface TaskWorktreeInfo {
  sessionId: string
  taskId: string
  /** absolute path of the task git worktree */
  path: string
  /** `task/<taskId>` */
  branch: string
  /** HEAD after dependency cherry-picks; the caller then runs the agent */
  baseSha: string
}

export interface EnsureWorkspaceOptions {
  sessionId: string
  projectDir: string
  workspaceRoot?: string
  nodeModulesMode?: NodeModulesMode
  /** Optional override for `AGENTHUB_U14_WORKSPACE_MODE` (`auto` | `fast` | `copy`). */
  workspaceMode?: 'auto' | 'fast' | 'copy'
  /** Optional override for `AGENTHUB_U14_FAST_THRESHOLD` tracked file threshold. */
  fastThreshold?: number
}

export interface CreateTaskWorktreeOptions {
  sessionId: string
  taskId: string
  dependencies: TaskDependency[]
  projectDir: string
  workspaceRoot?: string
  /** default 2 GiB; a larger project node_modules fails closed */
  nodeModulesMaxBytes?: number
}

export interface CommitTaskChangesOptions {
  sessionId: string
  taskId: string
  /** Original baseline sha of the task worktree; enforces the single-commit-per-task invariant across incremental retries. */
  baseSha?: string
  message?: string
  workspaceRoot?: string
}

export interface GetTaskDiffOptions {
  sessionId: string
  taskId: string
  baseSha: string
  commitSha: string
  workspaceRoot?: string
}

export interface CopySensitiveEvidenceOptions {
  sessionId: string
  taskId: string
  worktree: string
  files: string[]
  workspaceRoot?: string
}

export interface RemoveTaskWorktreeOptions {
  sessionId: string
  taskId: string
  workspaceRoot?: string
}

export interface QuarantineResult {
  /** relative paths actually moved into the quarantine dir */
  moved: string[]
  /** relative paths that did not exist (no-op, never throws) */
  missing: string[]
  /** relative paths skipped because they are own-declared */
  protected: string[]
  /** subset of `moved` that belonged to another task's declaredFiles */
  otherDeclaredMoved: string[]
}
