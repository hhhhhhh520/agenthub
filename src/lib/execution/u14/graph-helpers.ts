/**
 * U14 task-graph, worktree diff path, review map, and TaskContract resolution helpers.
 */
import { MAX_CORRECTION_RETRIES } from '@/lib/contracts/state-machine-spec'
import {
  deriveTaskContractFromTask,
  extractContractTrace,
  loadTaskContract,
  verifyStoredTaskContract,
  type TaskContract,
} from '@/lib/contracts/task-contract'
import { git } from '@/lib/u14/workspace'
import { parseReviewState, type ReviewEvent } from '@/lib/u14/review'

export interface U14TaskRow {
  id: string
  description: string
  status: string
  dependencies: string | null
  declaredFiles: string | null
  assignedAgentId: string | null
  cliSessionId: string | null
  correctionCount: number
  trace: string | null
  result: string | null
  outputSchema: string | null
  workspacePath?: string | null
}

export function parseList(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw || '[]')
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

/** Parse `git diff` + untracked files into normalized relative paths. */
export function changedPaths(worktree: string, baseSha: string): string[] {
  const tracked = git(['-C', worktree, 'diff', '--name-only', '-z', '--no-renames', baseSha])
  const untracked = git(['-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z'])
  const paths: string[] = []
  for (const chunk of [tracked, untracked]) {
    for (const rawPath of chunk.split('\0')) {
      const raw = rawPath.replace(/^"|"$/g, '')
      const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '')
      if (normalized) paths.push(normalized)
    }
  }
  return paths
}

export function dependencyClosure(deps: string[], tasks: U14TaskRow[]): string[] {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const seen = new Set<string>()
  const queue = [...deps]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    for (const next of parseList(byId.get(id)?.dependencies || '[]')) {
      if (!seen.has(next)) queue.push(next)
    }
  }
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: string[] = []
  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return
    visiting.add(id)
    for (const dep of parseList(byId.get(id)?.dependencies || '[]')) {
      if (seen.has(dep)) visit(dep)
    }
    visiting.delete(id)
    visited.add(id)
    ordered.push(id)
  }
  for (const id of seen) visit(id)
  return ordered
}

/** Dependency commits are taken from each upstream task's review event. */
export function dependencyCommits(deps: string[], tasks: U14TaskRow[]): Array<{ taskId: string; commitSha: string; baseSha?: string }> {
  const result: Array<{ taskId: string; commitSha: string; baseSha?: string }> = []
  for (const depId of dependencyClosure(deps, tasks)) {
    const dep = tasks.find(t => t.id === depId)
    if (!dep || dep.status !== 'completed') continue
    const review = parseReviewState(dep.trace, { hasWorkspace: true })
    if (review?.status === 'pending' && review.commitSha && review.commitSha !== review.baseSha) {
      result.push({ taskId: depId, commitSha: review.commitSha, baseSha: review.baseSha })
    }
  }
  return result
}

/** Stable fingerprint of an upstream dependency commit list for worktree reuse checks. */
export function dependencyCommitsFingerprint(
  deps: ReadonlyArray<{ taskId: string; commitSha: string; baseSha?: string }>,
): string {
  return deps.map(d => `${d.taskId}:${d.commitSha}`).join(',')
}

export function reviewByTask(tasks: U14TaskRow[]): Map<string, ReviewEvent | null> {
  const map = new Map<string, ReviewEvent | null>()
  for (const t of tasks) map.set(t.id, parseReviewState(t.trace, { hasWorkspace: !!t.trace?.includes('review') }))
  return map
}

/**
 * Validate that an existing task worktree can be reused incrementally:
 * the checked-out branch must be `task/<taskId>` and `baseSha` must resolve
 * to a real commit inside the worktree. Anything else fails safe (rebuild).
 */
export function isReusableTaskWorktree(worktreePath: string, taskId: string, baseSha: string | null | undefined): boolean {
  if (!baseSha || !/^[0-9a-f]{7,64}$/i.test(baseSha)) return false
  try {
    const branch = git(['-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD']).trim()
    if (branch !== `task/${taskId}`) return false
    const resolved = git(['-C', worktreePath, 'rev-parse', '--verify', `${baseSha}^{commit}`]).trim().toLowerCase()
    return resolved === baseSha.toLowerCase()
  } catch {
    return false
  }
}

export function resolveContractForTask(
  sessionId: string,
  task: U14TaskRow,
  workspaceRoot: string,
): { ok: true; contract: TaskContract } | { ok: false; reason: string } {
  const traceRef = extractContractTrace(task.trace)
  if (traceRef) {
    const verified = verifyStoredTaskContract(sessionId, task.id, traceRef.hash, workspaceRoot)
    if (!verified.ok) {
      return { ok: false, reason: `[${verified.code}] ${verified.reason}` }
    }
    return { ok: true, contract: verified.contract }
  }

  try {
    const stored = loadTaskContract(sessionId, task.id, workspaceRoot)
    if (stored) return { ok: true, contract: stored }
  } catch (err) {
    return { ok: false, reason: `任务契约读取失败：${err instanceof Error ? err.message : String(err)}` }
  }

  return {
    ok: true,
    contract: deriveTaskContractFromTask({
      id: task.id,
      description: task.description,
      declaredFiles: task.declaredFiles,
      outputSchema: task.outputSchema,
      maxCorrections: MAX_CORRECTION_RETRIES,
    }),
  }
}
