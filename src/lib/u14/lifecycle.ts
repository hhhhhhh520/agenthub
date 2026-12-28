/**
 * Unified U14 Resource Ownership & Workspace Lifecycle Manager (Phase 2.9).
 *
 * Design reference: docs/design/task-execution-contract.md §5
 *
 * Every task/session workspace teardown path (Accept/Reject/Rollback, pipeline
 * correction, redo route, session DELETE, startup reconciliation) MUST go
 * through this module instead of calling `removeTaskWorktree*` or
 * `removeSessionWorkspace` directly.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { processRegistry } from '@/lib/adapter/process-registry'
import { terminateProcessesForTask } from '@/lib/adapter/process-tree'
import { getWorkspaceRoot } from './config'
import { getWorkspacePaths } from './paths'
import type { WorkspaceLifecycleState } from './types'
import {
  git,
  inspectTaskWorktreeCleanup,
  readMeta,
  writeMeta,
  removeSessionWorkspace,
  removeTaskWorktreeStrict,
  type TaskWorktreeCleanupState,
  WorkspaceCleanupError,
} from './workspace'

/** v1 retry schedule per design §5.3: 1s / 3s / 9s (shortened under Vitest unless overridden). */
export const PRODUCTION_CLEANUP_RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const
const TEST_DEFAULT_RETRY_DELAYS_MS = [10, 20, 40] as const

export interface LifecycleCleanupHooks {
  reapProcesses?: (worktreePath: string, taskId: string) => Promise<void>
  removeWorktree?: () => Promise<TaskWorktreeCleanupState>
}

export interface DestroyTaskWorkspaceOptions {
  sessionId: string
  taskId: string
  workspaceRoot?: string
  retryDelaysMs?: readonly number[]
  hooks?: LifecycleCleanupHooks
}

export interface WorkspaceCleanupResult {
  ok: boolean
  status: 'clean' | 'cleanup_pending'
  attempts: number
  error?: string
  /** True when `tasks/<taskId>`, Git worktree registration, and `task/<taskId>` branch are clear even if an evacuated directory remains in `cleanup_pending`. */
  slotFreed?: boolean
  cleanupState: TaskWorktreeCleanupState
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function resolveWorktreePath(sessionId: string, taskId: string, workspaceRoot: string): string {
  try {
    const paths = getWorkspacePaths(sessionId, workspaceRoot)
    if (paths?.tasksDir) return join(paths.tasksDir, taskId)
  } catch {
    // Fallback when workspace module is partially mocked in unit tests
  }
  return join(workspaceRoot, sessionId, 'tasks', taskId)
}

function deriveOverallWorkspaceState(
  tasksDir: string,
  taskCleanup: Record<string, { state: WorkspaceLifecycleState }>,
): WorkspaceLifecycleState {
  const states = Object.values(taskCleanup)
  if (states.some(s => s.state === 'cleanup_pending')) {
    return 'cleanup_pending'
  }
  try {
    if (existsSync(tasksDir)) {
      const remaining = readdirSync(tasksDir, { withFileTypes: true }).filter(e => e.isDirectory())
      if (remaining.length > 0) return 'active'
    }
  } catch {
    // Ignore directory read errors
  }
  return 'clean'
}

function sweepEvacuatedPaths(paths: string[] | undefined): string[] {
  if (!paths || paths.length === 0) return []
  const remaining: string[] = []
  for (const p of paths) {
    if (!p || !existsSync(p)) continue
    try {
      rmSync(p, { recursive: true, force: true, maxRetries: 2 })
    } catch {
      // Still locked or ACL-restricted
    }
    if (existsSync(p)) remaining.push(p)
  }
  return remaining
}

function getExistingEvacuatedPaths(
  sessionId: string,
  taskId: string,
  workspaceRoot: string,
): string[] {
  try {
    const meta = readMeta(sessionId, workspaceRoot)
    return Array.isArray(meta?.taskCleanup?.[taskId]?.evacuatedPaths)
      ? meta.taskCleanup![taskId].evacuatedPaths!
      : []
  } catch {
    return []
  }
}

function updateTaskCleanupMeta(
  sessionId: string,
  taskId: string,
  workspaceRoot: string,
  record: {
    state: WorkspaceLifecycleState
    attempts: number
    lastError?: string
    slotFreed?: boolean
    evacuatedPaths?: string[]
    evidence?: TaskWorktreeCleanupState
  },
): void {
  try {
    const meta = readMeta(sessionId, workspaceRoot)
    if (!meta || typeof meta !== 'object') return
    const nextMap = { ...(meta.taskCleanup || {}) }
    nextMap[taskId] = {
      state: record.state,
      attempts: record.attempts,
      updatedAt: new Date().toISOString(),
      ...(record.lastError ? { lastError: record.lastError } : {}),
      ...(record.slotFreed !== undefined ? { slotFreed: record.slotFreed } : {}),
      ...(record.evacuatedPaths && record.evacuatedPaths.length > 0 ? { evacuatedPaths: record.evacuatedPaths } : {}),
      ...(record.evidence ? { evidence: record.evidence } : {}),
    }
    meta.taskCleanup = nextMap
    let tasksDir = join(workspaceRoot, sessionId, 'tasks')
    try {
      const p = getWorkspacePaths(sessionId, workspaceRoot)
      if (p?.tasksDir) tasksDir = p.tasksDir
    } catch { /* ignore */ }
    meta.workspaceState = deriveOverallWorkspaceState(tasksDir, nextMap)
    writeMeta(sessionId, meta, workspaceRoot)
  } catch {
    // Workspace meta may not exist yet or may be mocked in lightweight unit tests.
  }
}

function extractCleanupState(err: unknown): TaskWorktreeCleanupState {
  const candidate = (err as { state?: Partial<TaskWorktreeCleanupState> } | undefined)?.state
  if (
    candidate
    && typeof candidate.directoryExists === 'boolean'
    && typeof candidate.registrationExists === 'boolean'
    && typeof candidate.branchExists === 'boolean'
  ) {
    return {
      directoryExists: candidate.directoryExists,
      registrationExists: candidate.registrationExists,
      branchExists: candidate.branchExists,
    }
  }
  return {
    directoryExists: true,
    registrationExists: true,
    branchExists: true,
  }
}

/**
 * Single authoritative teardown entry for a task worktree:
 * 1. Mark `cleanup_pending` in workspace `meta.json`
 * 2. Cancel registered ACP/CLI session & process tree for `(sessionId, worktreePath)`
 * 3. Scan OS process table for `taskId` / `worktreePath` / Claude-encoded slug and kill survivors
 * 4. Remove git worktree + prune registration + delete `task/<taskId>` branch + verify all 3 are gone
 * 5. Retry on lock/residue with backoff; mark `clean` on success or keep `cleanup_pending` on failure
 */
export async function destroyTaskWorkspace(
  opts: DestroyTaskWorkspaceOptions,
): Promise<WorkspaceCleanupResult> {
  const workspaceRoot = opts.workspaceRoot || getWorkspaceRoot()
  const delays = opts.retryDelaysMs
    ?? (process.env.VITEST ? TEST_DEFAULT_RETRY_DELAYS_MS : PRODUCTION_CLEANUP_RETRY_DELAYS_MS)
  const worktreePath = resolveWorktreePath(opts.sessionId, opts.taskId, workspaceRoot)

  // Step 1: mark cleanup_pending before touching processes or filesystem,
  // preserving any prior evacuatedPaths so earlier evacuations never leak.
  const priorEvacuated = getExistingEvacuatedPaths(opts.sessionId, opts.taskId, workspaceRoot)
  updateTaskCleanupMeta(opts.sessionId, opts.taskId, workspaceRoot, {
    state: 'cleanup_pending',
    attempts: 0,
    ...(priorEvacuated.length > 0 ? { evacuatedPaths: priorEvacuated } : {}),
  })

  let lastError = ''
  let lastState: TaskWorktreeCleanupState = {
    directoryExists: false,
    registrationExists: false,
    branchExists: false,
  }
  let attempts = 0

  for (let round = 0; round <= delays.length; round++) {
    attempts = round + 1

    // Step 2 & 3: cancel ACP session + kill registered tree + scan system-wide task residuals
    if (opts.hooks?.reapProcesses) {
      await opts.hooks.reapProcesses(worktreePath, opts.taskId)
    } else {
      try {
        await processRegistry.cancelByTaskWorkDir(opts.sessionId, worktreePath, {
          graceMs: 2_000,
          forceMs: 3_000,
        })
      } catch {
        // Registry cancel is best-effort; OS scan below still runs.
      }
      if (existsSync(worktreePath)) {
        await terminateProcessesForTask(worktreePath, opts.taskId)
      }
    }

    // Step 4: strict worktree + registration + branch removal & 3-part verification
    try {
      const state = opts.hooks?.removeWorktree
        ? await opts.hooks.removeWorktree()
        : await removeTaskWorktreeStrict({
            sessionId: opts.sessionId,
            taskId: opts.taskId,
            workspaceRoot,
          })

      const normalizedState: TaskWorktreeCleanupState = state && typeof state.directoryExists === 'boolean'
        ? state
        : { directoryExists: false, registrationExists: false, branchExists: false }

      if (!normalizedState.directoryExists && !normalizedState.registrationExists && !normalizedState.branchExists) {
        const remainingEvacuated = sweepEvacuatedPaths(
          getExistingEvacuatedPaths(opts.sessionId, opts.taskId, workspaceRoot),
        )
        if (remainingEvacuated.length > 0) {
          updateTaskCleanupMeta(opts.sessionId, opts.taskId, workspaceRoot, {
            state: 'cleanup_pending',
            attempts,
            slotFreed: true,
            evacuatedPaths: remainingEvacuated,
            lastError: `历史腾退目录仍待清理 (${remainingEvacuated.length} 个)`,
            evidence: normalizedState,
          })
          return {
            ok: false,
            status: 'cleanup_pending',
            attempts,
            slotFreed: true,
            error: `历史腾退目录仍待清理 (${remainingEvacuated.length} 个)`,
            cleanupState: normalizedState,
          }
        }
        updateTaskCleanupMeta(opts.sessionId, opts.taskId, workspaceRoot, {
          state: 'clean',
          attempts,
          evidence: normalizedState,
        })
        return {
          ok: true,
          status: 'clean',
          attempts,
          slotFreed: true,
          cleanupState: normalizedState,
        }
      }

      lastState = normalizedState
      lastError = new WorkspaceCleanupError(
        `任务 ${opts.taskId} 工作树清理仍有残留`,
        normalizedState,
      ).message
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      lastState = extractCleanupState(err)
    }

    if (round < delays.length) {
      await sleep(delays[round])
    }
  }

  // Step 5: if a nested ACL-restricted child (e.g. Windows sandbox 0o700 cache dir) blocked recursive
  // deletion, attempt an atomic same-volume evacuation to `<sessionRoot>/cleanup-pending/` so the task's
  // worktree/branch slot is freed for immediate correction/redo while keeping `cleanup_pending` truthful.
  let slotFreed = false
  let evacuatedPaths = sweepEvacuatedPaths(
    getExistingEvacuatedPaths(opts.sessionId, opts.taskId, workspaceRoot),
  )
  if (!opts.hooks?.removeWorktree && existsSync(worktreePath)) {
    try {
      if (!lstatSync(worktreePath).isSymbolicLink()) {
        const paths = getWorkspacePaths(opts.sessionId, workspaceRoot)
        const evacRoot = join(paths.root, 'cleanup-pending')
        mkdirSync(evacRoot, { recursive: true })
        const evacTarget = join(evacRoot, `${opts.taskId}-${Date.now()}`)
        renameSync(worktreePath, evacTarget)
        evacuatedPaths = [...evacuatedPaths, evacTarget]

        if (existsSync(paths.integration)) {
          try { git(['-C', paths.integration, 'worktree', 'prune']) } catch { /* inspect below */ }
          try { git(['-C', paths.integration, 'branch', '-D', `task/${opts.taskId}`]) } catch { /* inspect below */ }
        }
        const afterEvac = inspectTaskWorktreeCleanup({
          sessionId: opts.sessionId,
          taskId: opts.taskId,
          workspaceRoot,
        })
        lastState = afterEvac
        if (!afterEvac.directoryExists && !afterEvac.registrationExists && !afterEvac.branchExists) {
          slotFreed = true
        }
      }
    } catch {
      // If an active open file handle prevents directory rename, fall through with slotFreed=false.
    }
  }

  // Step 6: preserve cleanup_pending state & evidence for retry without throwing over task status
  updateTaskCleanupMeta(opts.sessionId, opts.taskId, workspaceRoot, {
    state: 'cleanup_pending',
    attempts,
    lastError,
    slotFreed,
    evacuatedPaths,
    evidence: lastState,
  })

  return {
    ok: false,
    status: 'cleanup_pending',
    attempts,
    slotFreed,
    error: lastError,
    cleanupState: lastState,
  }
}

/** Retry all tasks currently recorded as `cleanup_pending` in a session's `meta.json`. */
export async function retryPendingWorkspaceCleanups(opts: {
  sessionId: string
  workspaceRoot?: string
  retryDelaysMs?: readonly number[]
}): Promise<{ cleaned: string[]; pending: string[] }> {
  const workspaceRoot = opts.workspaceRoot || getWorkspaceRoot()
  let pendingEntries: Array<[string, NonNullable<ReturnType<typeof readMeta>['taskCleanup']>[string]]> = []
  try {
    const meta = readMeta(opts.sessionId, workspaceRoot)
    pendingEntries = Object.entries(meta.taskCleanup || {})
      .filter(([, rec]) => rec?.state === 'cleanup_pending')
  } catch {
    return { cleaned: [], pending: [] }
  }

  const cleaned: string[] = []
  const pending: string[] = []
  for (const [taskId, rec] of pendingEntries) {
    // When `slotFreed` is already true, only evacuated directories are pending deletion;
    // NEVER touch `tasks/<taskId>` because a new retry attempt may now own that slot.
    if (rec.slotFreed && Array.isArray(rec.evacuatedPaths)) {
      const remaining = sweepEvacuatedPaths(rec.evacuatedPaths)
      if (remaining.length === 0) {
        updateTaskCleanupMeta(opts.sessionId, taskId, workspaceRoot, {
          state: 'clean',
          attempts: (rec.attempts || 0) + 1,
          evidence: rec.evidence,
        })
        cleaned.push(taskId)
      } else {
        updateTaskCleanupMeta(opts.sessionId, taskId, workspaceRoot, {
          state: 'cleanup_pending',
          attempts: (rec.attempts || 0) + 1,
          lastError: rec.lastError,
          slotFreed: true,
          evacuatedPaths: remaining,
          evidence: rec.evidence,
        })
        pending.push(taskId)
      }
      continue
    }

    const res = await destroyTaskWorkspace({
      sessionId: opts.sessionId,
      taskId,
      workspaceRoot,
      retryDelaysMs: opts.retryDelaysMs,
    })
    if (res.ok) cleaned.push(taskId)
    else pending.push(taskId)
  }
  return { cleaned, pending }
}

/** Check whether a specific task currently has an unresolved `cleanup_pending` lock. */
export function isTaskCleanupPending(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): boolean {
  try {
    const meta = readMeta(sessionId, workspaceRoot || getWorkspaceRoot())
    return meta?.taskCleanup?.[taskId]?.state === 'cleanup_pending'
  } catch {
    return false
  }
}

const SAFE_ARTIFACT_SID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Remove per-session external artifact directories (`contracts/<sid>`,
 * `proofs/<sid>`, `runs/<sid>`, and `<tmpdir>/agenthub-scratch/<sid>`).
 * Best-effort: never throws on missing/locked files.
 */
export function cleanupSessionExternalArtifacts(sessionId: string, workspaceRoot?: string): void {
  if (!SAFE_ARTIFACT_SID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') return
  const root = workspaceRoot || getWorkspaceRoot()
  const targets = [
    join(root, 'contracts', sessionId),
    join(root, 'proofs', sessionId),
    join(root, 'runs', sessionId),
    join(tmpdir(), 'agenthub-scratch', sessionId),
  ]
  for (const dir of targets) {
    try {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
      }
    } catch {
      // Best-effort artifact cleanup
    }
  }
}

/**
 * Destroy an entire session workspace safely:
 * 1. Cancel session-owned processes
 * 2. Reap processes & remove every task worktree under `<root>/tasks`
 * 3. Remove the session workspace root (still refuses unfinished review journals)
 * 4. Remove per-session external artifacts (contracts/proofs/runs/scratch)
 */
export async function destroySessionWorkspace(opts: {
  sessionId: string
  workspaceRoot?: string
  retryDelaysMs?: readonly number[]
}): Promise<void> {
  const workspaceRoot = opts.workspaceRoot || getWorkspaceRoot()
  let paths: ReturnType<typeof getWorkspacePaths> | null = null
  try {
    paths = getWorkspacePaths(opts.sessionId, workspaceRoot)
  } catch {
    paths = null
  }

  if (paths && existsSync(paths.tasksDir)) {
    try {
      const entries = readdirSync(paths.tasksDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        await destroyTaskWorkspace({
          sessionId: opts.sessionId,
          taskId: entry.name,
          workspaceRoot,
          retryDelaysMs: opts.retryDelaysMs,
        })
      }
    } catch {
      // Best-effort per-task sweep before full root removal
    }
  }

  await removeSessionWorkspace(opts.sessionId, workspaceRoot)
  cleanupSessionExternalArtifacts(opts.sessionId, workspaceRoot)
}
