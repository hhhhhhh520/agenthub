/**
 * Durable per-session execution queue checkpoint with lease & heartbeat (Stage B2).
 *
 * Pure L0 contract module (zero DB / subprocess / upper-layer dependencies).
 * Persists active run ownership, batch progress, and lease expiration atomically
 * so crashes/restarts are deterministically detected on startup reconciliation
 * and surfaced as resumable runs.
 *
 * Persistence path (v1, zero Prisma schema change):
 *   <AGENTHUB_WORKSPACE_ROOT>/runs/<sessionId>/queue-state.json
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './task-contract'
import { getWorkspaceRoot } from './workspace-config'

export type QueueRunStatus =
  | 'running'
  | 'paused_deadline'
  | 'interrupted'
  | 'budget_exceeded'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface QueueRunState {
  version: 1
  sessionId: string
  runId: string
  status: QueueRunStatus
  ownerPid: number
  leaseExpiresAt: string
  heartbeatAt: string
  startedAt: string
  updatedAt: string
  activeBatchTaskIds: string[]
  completedCount: number
  totalCount: number
  lastError?: string
}

export const DEFAULT_QUEUE_LEASE_TTL_MS = 90_000
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function assertSafeSessionId(sessionId: string): void {
  if (!sessionId || !SAFE_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error(`Unsafe sessionId for execution queue: ${JSON.stringify(sessionId)}`)
  }
}

export function getQueueStatePath(sessionId: string, workspaceRoot?: string): string {
  assertSafeSessionId(sessionId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'runs', sessionId, 'queue-state.json')
}

export function readQueueState(sessionId: string, workspaceRoot?: string): QueueRunState | null {
  if (!sessionId || !SAFE_ID_RE.test(sessionId)) return null
  const path = getQueueStatePath(sessionId, workspaceRoot)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<QueueRunState> | null
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || parsed.sessionId !== sessionId) {
      return null
    }
    if (typeof parsed.runId !== 'string' || typeof parsed.status !== 'string') return null
    return {
      version: 1,
      sessionId: parsed.sessionId,
      runId: parsed.runId,
      status: parsed.status as QueueRunStatus,
      ownerPid: typeof parsed.ownerPid === 'number' ? parsed.ownerPid : 0,
      leaseExpiresAt: typeof parsed.leaseExpiresAt === 'string' ? parsed.leaseExpiresAt : '',
      heartbeatAt: typeof parsed.heartbeatAt === 'string' ? parsed.heartbeatAt : '',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      activeBatchTaskIds: Array.isArray(parsed.activeBatchTaskIds)
        ? parsed.activeBatchTaskIds.filter((id): id is string => typeof id === 'string')
        : [],
      completedCount: typeof parsed.completedCount === 'number' ? parsed.completedCount : 0,
      totalCount: typeof parsed.totalCount === 'number' ? parsed.totalCount : 0,
      ...(typeof parsed.lastError === 'string' && parsed.lastError ? { lastError: parsed.lastError } : {}),
    }
  } catch {
    return null
  }
}

export function isQueueLeaseExpired(state: QueueRunState, nowMs = Date.now()): boolean {
  const expires = Date.parse(state.leaseExpiresAt)
  if (!Number.isFinite(expires)) return true
  return expires <= nowMs
}

export function markQueueRunStarted(input: {
  sessionId: string
  runId: string
  totalCount: number
  completedCount: number
  leaseTtlMs?: number
  workspaceRoot?: string
  nowMs?: number
}): QueueRunState {
  const now = input.nowMs ?? Date.now()
  const ttl = Math.max(10_000, input.leaseTtlMs ?? DEFAULT_QUEUE_LEASE_TTL_MS)
  const iso = new Date(now).toISOString()
  const state: QueueRunState = {
    version: 1,
    sessionId: input.sessionId,
    runId: input.runId,
    status: 'running',
    ownerPid: process.pid,
    leaseExpiresAt: new Date(now + ttl).toISOString(),
    heartbeatAt: iso,
    startedAt: iso,
    updatedAt: iso,
    activeBatchTaskIds: [],
    completedCount: input.completedCount,
    totalCount: input.totalCount,
  }
  writeJsonAtomic(getQueueStatePath(input.sessionId, input.workspaceRoot), state)
  return state
}

export function renewQueueLease(input: {
  sessionId: string
  runId: string
  activeBatchTaskIds: string[]
  completedCount: number
  totalCount: number
  leaseTtlMs?: number
  workspaceRoot?: string
  nowMs?: number
}): QueueRunState | null {
  const existing = readQueueState(input.sessionId, input.workspaceRoot)
  if (!existing || existing.runId !== input.runId || existing.status !== 'running') {
    return null
  }
  const now = input.nowMs ?? Date.now()
  const ttl = Math.max(10_000, input.leaseTtlMs ?? DEFAULT_QUEUE_LEASE_TTL_MS)
  const iso = new Date(now).toISOString()
  const next: QueueRunState = {
    ...existing,
    ownerPid: process.pid,
    heartbeatAt: iso,
    updatedAt: iso,
    leaseExpiresAt: new Date(now + ttl).toISOString(),
    activeBatchTaskIds: [...input.activeBatchTaskIds],
    completedCount: input.completedCount,
    totalCount: input.totalCount,
  }
  writeJsonAtomic(getQueueStatePath(input.sessionId, input.workspaceRoot), next)
  return next
}

export function markQueueRunFinished(input: {
  sessionId: string
  runId: string
  status: Exclude<QueueRunStatus, 'running'>
  completedCount: number
  totalCount: number
  lastError?: string
  workspaceRoot?: string
  nowMs?: number
}): QueueRunState {
  const existing = readQueueState(input.sessionId, input.workspaceRoot)
  const now = input.nowMs ?? Date.now()
  const iso = new Date(now).toISOString()
  const next: QueueRunState = {
    version: 1,
    sessionId: input.sessionId,
    runId: input.runId,
    status: input.status,
    ownerPid: process.pid,
    leaseExpiresAt: iso,
    heartbeatAt: existing?.heartbeatAt || iso,
    startedAt: existing?.startedAt || iso,
    updatedAt: iso,
    activeBatchTaskIds: [],
    completedCount: input.completedCount,
    totalCount: input.totalCount,
    ...(input.lastError ? { lastError: input.lastError.slice(0, 1000) } : {}),
  }
  writeJsonAtomic(getQueueStatePath(input.sessionId, input.workspaceRoot), next)
  return next
}

/**
 * Scan `<workspaceRoot>/runs/*` on startup and mark any stale `'running'`
 * checkpoints (expired lease or different owner PID) as `'interrupted'`.
 */
export function reconcileStaleQueueRuns(
  workspaceRoot?: string,
  opts?: { nowMs?: number; currentPid?: number; validSessionIds?: ReadonlySet<string> },
): { interruptedSessionIds: string[] } {
  const root = workspaceRoot || getWorkspaceRoot()
  const runsDir = join(root, 'runs')
  if (!existsSync(runsDir)) return { interruptedSessionIds: [] }

  const nowMs = opts?.nowMs ?? Date.now()
  const currentPid = opts?.currentPid ?? process.pid
  const validSessionIds = opts?.validSessionIds
  const interruptedSessionIds: string[] = []

  let entries: string[] = []
  try {
    entries = readdirSync(runsDir)
  } catch {
    return { interruptedSessionIds: [] }
  }

  for (const sessionId of entries) {
    if (!SAFE_ID_RE.test(sessionId)) continue
    if (validSessionIds && !validSessionIds.has(sessionId)) continue
    try {
      const state = readQueueState(sessionId, root)
      if (!state || state.status !== 'running') continue
      const stalePid = state.ownerPid !== currentPid
      const expired = isQueueLeaseExpired(state, nowMs)
      if (!stalePid && !expired) continue
      const iso = new Date(nowMs).toISOString()
      const next: QueueRunState = {
        ...state,
        status: 'interrupted',
        updatedAt: iso,
        activeBatchTaskIds: [],
        lastError: stalePid
          ? `宿主进程已重启（原 PID=${state.ownerPid}，当前 PID=${currentPid}），任务可断点续跑`
          : '执行租约已过期，任务可断点续跑',
      }
      writeJsonAtomic(getQueueStatePath(sessionId, root), next)
      interruptedSessionIds.push(sessionId)
    } catch {
      // Single malformed session never blocks startup reconciliation of others.
    }
  }

  return { interruptedSessionIds }
}
