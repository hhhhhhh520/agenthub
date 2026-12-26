/**
 * U14 review-state helpers (pure; no DB/UI/API).
 *
 * `Task.trace` remains the single source of truth for review state — no schema
 * changes. The latest `event: "review"` entry wins.
 */

import { isPathInAllowedScopes } from '@/lib/contracts/file-scopes'

export type ReviewStatus = 'pending' | 'accepted' | 'rejected' | 'rolled_back' | 'not_applicable' | 'invalidated'

export interface ReviewEvent {
  ts: string
  event: 'review'
  status: ReviewStatus
  baseSha?: string
  commitSha?: string
  branch?: string
  files?: string[]
  declaredFiles?: string[]
  undeclared?: string[]
  cleanedUndeclared?: string[]
  acceptBlockedReason?: 'no_declared_files'
  message?: string
  invalidatedBy?: string
}

export interface BuildReviewEventInput {
  baseSha: string
  commitSha: string
  branch: string
  files: string[]
  declaredFiles: string[]
  undeclared: string[]
  cleanedUndeclared: string[]
  /** Optional allowed directory scopes covering extra in-scope outputs. */
  allowedScopes?: string[]
}

/** Build the review event written together with Task.completed in one DB write. */
export function buildReviewEvent(input: BuildReviewEventInput): ReviewEvent {
  const inAllowedScope =
    input.files.length > 0
    && input.declaredFiles.length === 0
    && isPathInAllowedScopes(input.files[0], input.allowedScopes)
    && input.files.every(f => isPathInAllowedScopes(f, input.allowedScopes))
  const review: ReviewEvent = {
    ts: new Date().toISOString(),
    event: 'review',
    // A task with no files and no declared files has nothing to merge (PM
    // confirmation, system verification, pure discussion). Do not leave it in
    // pending: it would look like a blocked review and an unaccepted
    // dependency forever.
    status: input.files.length === 0 && input.declaredFiles.length === 0 ? 'not_applicable' : 'pending',
    baseSha: input.baseSha,
    commitSha: input.commitSha,
    branch: input.branch,
    files: input.files,
    declaredFiles: input.declaredFiles,
    undeclared: input.undeclared,
    cleanedUndeclared: input.cleanedUndeclared,
  }
  if (input.declaredFiles.length === 0 && input.files.length > 0 && !inAllowedScope) {
    review.acceptBlockedReason = 'no_declared_files'
  }
  return review
}

/** A dependency is satisfied when it is merged or has nothing to merge. */
export function isDependencySatisfied(review: ReviewEvent | null): boolean {
  return review?.status === 'accepted' || review?.status === 'not_applicable'
}

interface ParseOptions {
  /** Whether the task still has an isolated worktree/branch with a commit. */
  hasWorkspace?: boolean
}

/**
 * Return the effective review state. Completed tasks created before U14 (no
 * review event, no workspace) are treated as not_applicable.
 */
export function parseReviewState(rawTrace: string | null | undefined, opts: ParseOptions = {}): ReviewEvent | null {
  let entries: unknown[] = []
  try {
    entries = JSON.parse(rawTrace || '[]')
  } catch {
    entries = []
  }
  const reviews = entries.filter((e): e is ReviewEvent =>
    !!e && typeof e === 'object' && (e as { event?: unknown }).event === 'review'
  )
  if (reviews.length > 0) return reviews[reviews.length - 1]
  if (opts.hasWorkspace) {
    return { ts: new Date().toISOString(), event: 'review', status: 'pending' }
  }
  return { ts: new Date().toISOString(), event: 'review', status: 'not_applicable' }
}

/** Update the latest review entry's status, preserving all other trace entries. */
export function withReviewStatus(rawTrace: string | null | undefined, status: ReviewStatus): string {
  let entries: Array<Record<string, unknown>> = []
  try {
    entries = JSON.parse(rawTrace || '[]')
  } catch {
    entries = []
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.event === 'review') {
      entries[i] = { ...entries[i], status }
      break
    }
  }
  return JSON.stringify(entries)
}

export interface CanAcceptResult {
  ok: boolean
  reason?: string
}

interface DependencyRow {
  id: string
  dependencies?: string | null
}

function parseDependencyIds(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw || '[]')
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

/** All transitive prerequisites, excluding the task itself. */
export function collectTransitiveDependencies(taskId: string, tasks: DependencyRow[]): string[] {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const seen = new Set<string>()
  const stack = [...parseDependencyIds(byId.get(taskId)?.dependencies)]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (id === taskId || seen.has(id)) continue
    seen.add(id)
    for (const next of parseDependencyIds(byId.get(id)?.dependencies)) {
      if (!seen.has(next)) stack.push(next)
    }
  }
  return [...seen].sort()
}

/**
 * Accept must check the whole dependency graph, not just direct deps. A
 * no-file task can be not_applicable while its own upstream code task is still
 * pending review; checking only the no-file task would let B bypass A.
 */
export function canAcceptTaskWithGraph(
  review: ReviewEvent | null,
  taskId: string,
  tasks: DependencyRow[],
  accepted: Set<string>,
): CanAcceptResult {
  return canAcceptTask(review, collectTransitiveDependencies(taskId, tasks), accepted)
}

/**
 * Preconditions for Accept. When `accepted` is omitted we assume every declared
 * dependency has already been accepted (used by the UI summary); the API must
 * pass the real set.
 */
export function canAcceptTask(
  review: ReviewEvent | null,
  dependencies: string[] = [],
  accepted?: Set<string>
): CanAcceptResult {
  // The graph-aware helper below is the path used by the API; this lower-level
  // function stays dependency-parameterized for callers that already resolved
  // the closure.

  if (!review) return { ok: false, reason: 'no review state' }
  if (review.status !== 'pending') return { ok: false, reason: `review status is ${review.status}` }
  if (review.acceptBlockedReason === 'no_declared_files') {
    return { ok: false, reason: 'no_declared_files' }
  }
  if (!review.commitSha) return { ok: false, reason: 'missing commitSha' }
  if (accepted) {
    const missing = dependencies.filter(dep => !accepted.has(dep))
    if (missing.length > 0) return { ok: false, reason: `dependencies not accepted: ${missing.join(', ')}` }
  }
  return { ok: true }
}
