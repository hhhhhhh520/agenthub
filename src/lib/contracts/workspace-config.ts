/** Pure workspace feature/path configuration (L0 contract layer, zero internal dependencies). */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_MAX_PARALLEL_TASKS = 3
const MAX_PARALLEL_TASKS_CAP = 32

/** U14 defaults on; only an explicit `off` disables it (escape hatch). */
export function isU14Enabled(): boolean {
  return process.env.AGENTHUB_U14_ISOLATION !== 'off'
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
