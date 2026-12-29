/** Pure workspace feature/path configuration (L0 contract layer, zero internal dependencies). */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_MAX_PARALLEL_TASKS = 3
const MAX_PARALLEL_TASKS_CAP = 32
export const DEFAULT_EXECUTION_DEADLINE_MS = 90 * 60 * 1000
const MIN_EXECUTION_DEADLINE_MS = 60 * 1000
const MAX_EXECUTION_DEADLINE_MS = 12 * 60 * 60 * 1000

export type U14WorkspaceMode = 'auto' | 'fast' | 'copy'
export const DEFAULT_U14_FAST_THRESHOLD = 500

/** U14 defaults on; only an explicit `off` disables it (escape hatch). */
export function isU14Enabled(): boolean {
  return process.env.AGENTHUB_U14_ISOLATION !== 'off'
}

/**
 * U14 workspace initialization mode (Phase 2.11 #3):
 * - `auto` (default): use shared-object native git worktree fast mode for clean
 *   Git repositories at or above `AGENTHUB_U14_FAST_THRESHOLD` tracked files;
 *   fall back to private-git copy mode for non-git, dirty, or small repos.
 * - `fast`: use shared-object fast mode for any clean Git repository.
 * - `copy`: always use legacy full-tree copy mode (escape hatch).
 */
export function getU14WorkspaceMode(env: NodeJS.ProcessEnv = process.env): U14WorkspaceMode {
  const raw = env.AGENTHUB_U14_WORKSPACE_MODE?.trim().toLowerCase()
  if (raw === 'fast' || raw === 'copy' || raw === 'auto') return raw
  return 'auto'
}

export function getU14FastThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENTHUB_U14_FAST_THRESHOLD?.trim()
  if (!raw) return DEFAULT_U14_FAST_THRESHOLD
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_U14_FAST_THRESHOLD
  return parsed
}

export function getWorkspaceRoot(): string {
  return process.env.AGENTHUB_WORKSPACE_ROOT || join(tmpdir(), 'agenthub-workspaces')
}

/**
 * Concurrency semaphore ceiling for parallel tasks within a single batch (2C).
 * Reads `AGENTHUB_MAX_PARALLEL_TASKS`, defaulting to 3 and clamping to [1, 32].
 */
export function getMaxParallelTasks(): number {
  const raw = process.env.AGENTHUB_MAX_PARALLEL_TASKS
  if (!raw) return DEFAULT_MAX_PARALLEL_TASKS
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_PARALLEL_TASKS
  return Math.min(parsed, MAX_PARALLEL_TASKS_CAP)
}

/**
 * Per-turn execution wall-clock deadline (Stage B2).
 * Reads `AGENTHUB_EXECUTION_DEADLINE_MS`, defaulting to 90 minutes (clamped to [1m, 12h]).
 */
export function getExecutionDeadlineMs(): number {
  const raw = process.env.AGENTHUB_EXECUTION_DEADLINE_MS
  if (!raw) return DEFAULT_EXECUTION_DEADLINE_MS
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_EXECUTION_DEADLINE_MS
  return Math.max(MIN_EXECUTION_DEADLINE_MS, Math.min(parsed, MAX_EXECUTION_DEADLINE_MS))
}
