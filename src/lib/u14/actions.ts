/** U14 review actions: Accept / Reject / Rollback. Used by API routes. */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { prisma } from '@/lib/db'
import { git, gitBuffer, getWorkspacePaths, readMeta, writeMeta, writeOperation, clearOperation, getTaskDiff } from '@/lib/u14/workspace'
import { cherryPickCommitOrRange } from '@/lib/u14/git'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { assertAcceptPathSafe, samePath } from '@/lib/u14/paths'
import { parseReviewState, canAcceptTaskWithGraph, withReviewStatus, isDependencySatisfied, type ReviewEvent } from '@/lib/u14/review'
import { appendTrace } from '@/lib/contracts/task-trace'
import { transitionPhase } from '@/lib/orchestrator/state-machine'

export class ReviewActionError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = 'ReviewActionError'
  }
}

/**
 * Windows can briefly hold a handle on a project file (editor, AV, indexer)
 * while Accept writes it back. Retry only transient lock errors with the
 * schedule frozen in the U14 design (§11), then fail closed.
 */
export const FILE_LOCK_RETRY_DELAYS = [100, 300, 900] as const
const RETRYABLE_FILE_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

function retryableFileLockCode(err: unknown): string | null {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && RETRYABLE_FILE_LOCK_CODES.has(code) ? code : null
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function retryFileOperation<T>(
  rel: string,
  operation: () => T,
  delaysMs: readonly number[] = FILE_LOCK_RETRY_DELAYS,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation()
    } catch (err) {
      const code = retryableFileLockCode(err)
      if (!code) throw err
      if (attempt >= delaysMs.length) {
        throw new ReviewActionError('ACCEPT_FILE_LOCKED', `file_locked: ${rel} (${code})`)
      }
      await sleep(delaysMs[attempt])
    }
  }
}

interface TaskRow {
  id: string
  sessionId: string
  status: string
  assignedAgentId?: string | null
  dependencies: string | null
  trace: string | null
  workspacePath: string | null
}

export interface InvalidatedDescendantRef {
  taskId: string
  agentId: string | null
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function hash(content: string | Buffer | null): string | null {
  if (content === null) return null
  return createHash('sha256').update(content).digest('hex')
}

function isLikelyBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192)
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function stripCrlfBytes(buf: Buffer): Buffer {
  if (!buf.includes(0x0d)) return buf
  const out = Buffer.allocUnsafe(buf.length)
  let j = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue
    out[j++] = buf[i]
  }
  return out.subarray(0, j)
}

/**
 * Compare baseline/expected Git blob bytes against live `projectDir` bytes.
 * In `git-shared` fast mode, Git objects store LF while Windows `core.autocrlf=true`
 * checkouts hold CRLF on disk; treat pure CRLF↔LF differences on non-binary text
 * files as unmodified, while still failing closed on real edits or binary diffs.
 */
export function buffersEqualForConflictCheck(
  expected: Buffer | null,
  actual: Buffer | null,
  workspaceMode?: 'copy' | 'git-shared',
): boolean {
  if (expected === null || actual === null) return expected === actual
  if (hash(expected) === hash(actual)) return true
  if (workspaceMode !== 'git-shared') return false
  if (isLikelyBinary(expected) || isLikelyBinary(actual)) return false
  return hash(stripCrlfBytes(expected)) === hash(stripCrlfBytes(actual))
}

function readProjectFile(projectDir: string, rel: string): Buffer | null {
  const full = join(projectDir, rel)
  if (!existsSync(full)) return null
  return readFileSync(full)
}

function isGitMissingPathError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  const stderr = typeof (err as { stderr?: unknown })?.stderr === 'string'
    ? (err as { stderr: string }).stderr
    : (Buffer.isBuffer((err as { stderr?: unknown })?.stderr) ? (err as { stderr: Buffer }).stderr.toString('utf8') : '')
  const combined = `${msg}\n${stderr}`
  return /Not a valid object name|does not exist|exists on disk, but not in|path .* not in/i.test(combined)
}

function gitShow(integration: string, rev: string, rel: string): Buffer | null {
  try {
    return gitBuffer(['-C', integration, 'show', `${rev}:${rel}`])
  } catch {
    return null
  }
}

function gitShowStrict(integration: string, rev: string, rel: string): Buffer {
  return gitBuffer(['-C', integration, 'show', `${rev}:${rel}`])
}

/** Transitive descendants of a task within a session. */
function collectDescendants(all: TaskRow[], rootId: string): TaskRow[] {
  const byId = new Map(all.map(t => [t.id, t]))
  const seen = new Set<string>()
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const task of all) {
      if (seen.has(task.id) || task.id === current) continue
      if (parseList(task.dependencies).includes(current)) {
        seen.add(task.id)
        queue.push(task.id)
      }
    }
  }
  return [...seen].map(id => byId.get(id)!).filter(Boolean)
}

function commitHasStrict(integration: string, rev: string, rel: string): boolean {
  try {
    git(['-C', integration, 'cat-file', '-e', `${rev}:${rel}`])
    return true
  } catch (err) {
    if (isGitMissingPathError(err)) return false
    throw err
  }
}

function backupFiles(projectDir: string, backupDir: string, files: string[]): void {
  mkdirSync(backupDir, { recursive: true })
  for (const rel of files) {
    const content = readProjectFile(projectDir, rel)
    if (content === null) continue
    const target = join(backupDir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

async function loadTask(
  sessionId: string,
  taskId: string,
  explicitWorkspaceRoot?: string,
): Promise<{ task: TaskRow; review: ReviewEvent; workspaceRoot: string; paths: ReturnType<typeof getWorkspacePaths> }> {
  const task = await prisma.task.findUnique({ where: { id: taskId } }) as TaskRow | null
  if (!task || task.sessionId !== sessionId) throw new ReviewActionError('TASK_NOT_FOUND', 'Task not found')
  const hasWorkspace = !!task.workspacePath
  const review = parseReviewState(task.trace, { hasWorkspace })
  if (!review) throw new ReviewActionError('NO_REVIEW', 'No review state')
  const workspaceRoot = explicitWorkspaceRoot || getWorkspaceRoot()
  return { task, review, workspaceRoot, paths: getWorkspacePaths(sessionId, workspaceRoot) }
}

async function acceptedTaskIds(sessionId: string): Promise<Set<string>> {
  const tasks = await prisma.task.findMany({ where: { sessionId }, select: { id: true, status: true, trace: true, workspacePath: true } })
  return new Set(tasks
    .filter(t => t.status === 'completed' && isDependencySatisfied(parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })))
    .map(t => t.id))
}

function assertAllAcceptPathsSafe(files: string[], projectDir: string): void {
  for (const rel of files) {
    try {
      assertAcceptPathSafe(rel, projectDir)
    } catch (err) {
      throw new ReviewActionError('UNSAFE_PATH', err instanceof Error ? err.message : `Unsafe path: ${rel}`)
    }
  }
}

function restoreBackedUpProjectFiles(
  projectDir: string,
  backupDir: string,
  files: string[],
  deleteIfAbsent: Set<string>,
): boolean {
  let consistent = true
  for (const rel of files) {
    const target = join(projectDir, rel)
    try {
      if (deleteIfAbsent.has(rel)) {
        if (existsSync(target)) rmSync(target, { force: true })
        continue
      }
      const backup = join(backupDir, rel)
      if (existsSync(backup)) {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, readFileSync(backup))
      } else if (existsSync(target)) {
        rmSync(target, { force: true })
      }
    } catch {
      consistent = false
    }
  }
  return consistent
}

async function removeWorktreeAndBranch(paths: ReturnType<typeof getWorkspacePaths>, taskId: string, workspaceRoot: string): Promise<boolean> {
  const res = await destroyTaskWorkspace({
    sessionId: paths.sessionId,
    taskId,
    workspaceRoot,
    retryDelaysMs: [100, 300],
  })
  return Boolean(res.ok || res.slotFreed)
}

function assertNoPendingOperation(sessionId: string, workspaceRoot: string): void {
  const meta = readMeta(sessionId, workspaceRoot)
  if (meta.operation && meta.operation.stage !== 'done') {
    throw new ReviewActionError('OPERATION_PENDING', 'Previous review operation is not recovered yet')
  }
}

async function assertWorkspaceMatchesProject(sessionId: string, workspaceRoot: string): Promise<string> {
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
  if (!session?.projectDir) throw new ReviewActionError('NO_PROJECT_DIR', 'Session has no projectDir')
  let meta
  try { meta = readMeta(sessionId, workspaceRoot) } catch { return session.projectDir }
  if (!samePath(meta.projectDir, session.projectDir)) {
    throw new ReviewActionError('PROJECT_MISMATCH', `Workspace belongs to ${meta.projectDir}, session is now ${session.projectDir}`)
  }
  return session.projectDir
}

export async function acceptTask(
  sessionId: string,
  taskId: string,
  opts: { force?: boolean; workspaceRoot?: string } = {},
): Promise<{ recoveryPending: boolean }> {
  const { task, review, workspaceRoot, paths } = await loadTask(sessionId, taskId, opts.workspaceRoot)
  const projectDir = await assertWorkspaceMatchesProject(sessionId, workspaceRoot)
  assertNoPendingOperation(sessionId, workspaceRoot)
  if (task.status !== 'completed') {
    throw new ReviewActionError('ACCEPT_PRECONDITION', `Only completed tasks can be accepted (status=${task.status})`)
  }
  const [accepted, graph] = await Promise.all([
    acceptedTaskIds(sessionId),
    prisma.task.findMany({ where: { sessionId }, select: { id: true, dependencies: true } }),
  ])
  const check = canAcceptTaskWithGraph(review, taskId, graph, accepted)
  if (!check.ok) throw new ReviewActionError('ACCEPT_PRECONDITION', check.reason || 'Cannot accept')

  const diff = await getTaskDiff({ sessionId, taskId, baseSha: review.baseSha!, commitSha: review.commitSha!, workspaceRoot })
  assertAllAcceptPathsSafe(diff.files, projectDir)

  const metaBefore = readMeta(sessionId, workspaceRoot)

  // Conflict preflight before any write or operation journal.
  if (!opts.force) {
    for (const rel of diff.files) {
      const base = gitShow(paths.integration, review.baseSha!, rel)
      const current = readProjectFile(projectDir, rel)
      if (!buffersEqualForConflictCheck(base, current, metaBefore.workspaceMode)) {
        throw new ReviewActionError('ACCEPT_CONFLICT', `file_modified: ${rel}`)
      }
    }
  }

  const opId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const backupDir = join(paths.backupsDir, `accept-${opId}`)
  const newFiles = diff.files.filter(rel => !existsSync(join(projectDir, rel)))
  backupFiles(projectDir, backupDir, diff.files)
  const operation = {
    type: 'accept', stage: 'prepared', taskId, opId, projectDir, files: diff.files, newFiles, backupDir,
    prevAcceptedSha: metaBefore.acceptedSha, prevAcceptedOrder: [...metaBefore.acceptedOrder],
  }
  writeOperation(sessionId, operation, workspaceRoot)

  const hasCommitDelta = !!review.baseSha
    && review.commitSha!.toLowerCase() !== review.baseSha.toLowerCase()
    && diff.files.length > 0

  if (hasCommitDelta) {
    try {
      cherryPickCommitOrRange(paths.integration, review.commitSha!, review.baseSha, `task ${taskId}`, git)
    } catch {
      let resetOk = true
      try {
        try { git(['-C', paths.integration, 'cherry-pick', '--abort']) } catch { /* ignore */ }
        git(['-C', paths.integration, 'reset', '--hard', metaBefore.acceptedSha])
      } catch {
        resetOk = false
      }
      if (resetOk) {
        clearOperation(sessionId, workspaceRoot)
      }
      throw new ReviewActionError('MERGE_CONFLICT', 'cherry-pick conflict')
    }
  }

  // Write merged HEAD (not raw review.commitSha) so 3-way merges preserve earlier
  // accepted edits to the same file; on any write error (e.g. file lock), roll back
  // both projectDir and accepted branch cleanly so the session never deadlocks.
  try {
    for (const rel of diff.files) {
      assertAcceptPathSafe(rel, projectDir)
      const target = join(projectDir, rel)
      if (!commitHasStrict(paths.integration, 'HEAD', rel)) {
        if (existsSync(target)) await retryFileOperation(rel, () => rmSync(target, { force: true }))
        continue
      }
      const content = gitShowStrict(paths.integration, 'HEAD', rel)
      mkdirSync(dirname(target), { recursive: true })
      await retryFileOperation(rel, () => writeFileSync(target, content))
    }
  } catch (err) {
    const restored = restoreBackedUpProjectFiles(projectDir, backupDir, diff.files, new Set(newFiles))
    let resetOk = true
    try {
      try { git(['-C', paths.integration, 'cherry-pick', '--abort']) } catch { /* ignore */ }
      git(['-C', paths.integration, 'reset', '--hard', metaBefore.acceptedSha])
    } catch {
      resetOk = false
    }
    if (restored && resetOk) {
      clearOperation(sessionId, workspaceRoot)
    }
    throw err
  }

  // Re-read meta so the operation journal is not overwritten with a stale null.
  const meta = readMeta(sessionId, workspaceRoot)
  meta.acceptedSha = git(['-C', paths.integration, 'rev-parse', 'HEAD']).trim()
  meta.acceptedOrder = [...meta.acceptedOrder, taskId]
  meta.lastStableAcceptedSha = meta.acceptedSha
  meta.operation = { ...(meta.operation || operation), stage: 'applied' }
  writeMeta(sessionId, meta, workspaceRoot)

  await prisma.task.update({
    where: { id: taskId },
    data: { trace: withReviewStatus(task.trace, 'accepted') },
  })
  const removed = await removeWorktreeAndBranch(paths, taskId, workspaceRoot)
  let pathCleared = true
  if (removed) {
    try {
      await prisma.task.update({ where: { id: taskId }, data: { workspacePath: null } })
    } catch {
      pathCleared = false
    }
  }
  // Keep the journal if cleanup is incomplete; startup recovery will retry it.
  if (removed && pathCleared) clearOperation(sessionId, workspaceRoot)
  return { recoveryPending: !(removed && pathCleared) }
}

export async function rejectTask(sessionId: string, taskId: string): Promise<{ recoveryPending: boolean; phaseReverted?: boolean; invalidatedDescendants?: InvalidatedDescendantRef[] }> {
  const { task, review, workspaceRoot, paths } = await loadTask(sessionId, taskId)
  await assertWorkspaceMatchesProject(sessionId, workspaceRoot)
  assertNoPendingOperation(sessionId, workspaceRoot)
  if (task.status !== 'completed') {
    throw new ReviewActionError('REJECT_PRECONDITION', `Only completed tasks can be rejected (status=${task.status})`)
  }
  if (review.status !== 'pending') throw new ReviewActionError('REJECT_PRECONDITION', 'Only pending tasks can be rejected')

  const all = await prisma.task.findMany({ where: { sessionId } }) as TaskRow[]
  const descendants = collectDescendants(all, taskId)
  const acceptedDownstream = descendants.filter(t =>
    parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })?.status === 'accepted'
  )
  if (acceptedDownstream.length > 0) {
    throw new ReviewActionError('REJECT_ACCEPTED_DOWNSTREAM', acceptedDownstream.map(t => t.id).join(', '))
  }

  writeOperation(sessionId, { type: 'reject', stage: 'prepared', taskId, descendantIds: descendants.map(t => t.id) }, workspaceRoot)
  let cleanupOk = true
  if (!(await removeWorktreeAndBranch(paths, taskId, workspaceRoot))) cleanupOk = false

  const trace = appendTrace(withReviewStatus(task.trace, 'rejected'), {
    ts: new Date().toISOString(), event: 'error', message: 'review rejected',
  })
  const updated = await prisma.task.updateMany({
    where: { id: taskId, status: 'completed' },
    data: { status: 'failed', trace, workspacePath: null },
  })
  if (updated.count !== 1) {
    clearOperation(sessionId, workspaceRoot)
    throw new ReviewActionError('REJECT_PRECONDITION', 'Task status changed concurrently before reject')
  }

  for (const dep of descendants) {
    if (!(await removeWorktreeAndBranch(paths, dep.id, workspaceRoot))) cleanupOk = false
    const depTrace = appendTrace(withReviewStatus(dep.trace || '[]', 'invalidated'), {
      ts: new Date().toISOString(), event: 'blocked', message: `invalidated_by: ${taskId}`,
    })
    await prisma.task.updateMany({
      where: { id: dep.id },
      data: { status: 'blocked', trace: depTrace, workspacePath: null },
    })
  }
  let phaseReverted = false
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { phase: true } })
  if (session?.phase === 'done') {
    const phase = await transitionPhase(sessionId, 'execute')
    if (!phase.ok) cleanupOk = false
    else phaseReverted = true
  }
  if (cleanupOk) clearOperation(sessionId, workspaceRoot)
  const invalidatedDescendants: InvalidatedDescendantRef[] = descendants.map(d => ({
    taskId: d.id,
    agentId: d.assignedAgentId ?? null,
  }))
  return { recoveryPending: !cleanupOk, phaseReverted, invalidatedDescendants }
}

export async function rollbackTask(sessionId: string, taskId: string, opts: { cascade?: boolean } = {}): Promise<{ recoveryPending: boolean; phaseReverted?: boolean; invalidatedDescendants?: InvalidatedDescendantRef[] }> {
  const { review, workspaceRoot, paths } = await loadTask(sessionId, taskId)
  const projectDir = await assertWorkspaceMatchesProject(sessionId, workspaceRoot)
  assertNoPendingOperation(sessionId, workspaceRoot)
  if (review.status !== 'accepted') throw new ReviewActionError('ROLLBACK_PRECONDITION', 'Only accepted tasks can be rolled back')

  const all = await prisma.task.findMany({ where: { sessionId } }) as TaskRow[]
  const downstream = collectDescendants(all, taskId)
  const acceptedDownstream = downstream.filter(t =>
    parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })?.status === 'accepted'
  )
  if (acceptedDownstream.length > 0 && !opts.cascade) {
    throw new ReviewActionError('ROLLBACK_CASCADE_REQUIRED', acceptedDownstream.map(t => t.id).join(', '))
  }

  const meta = readMeta(sessionId, workspaceRoot)
  const affectedIds = [taskId, ...(opts.cascade ? acceptedDownstream.map(t => t.id) : [])]
  const plans: Array<{ id: string; baseSha: string; commitSha: string; files: string[] }> = []
  for (const id of affectedIds) {
    const row = all.find(t => t.id === id)
    const r = row ? parseReviewState(row.trace, { hasWorkspace: !!row.workspacePath }) : null
    if (!r?.baseSha || !r.commitSha) continue
    const d = await getTaskDiff({ sessionId, taskId: id, baseSha: r.baseSha, commitSha: r.commitSha, workspaceRoot })
    plans.push({ id, baseSha: r.baseSha, commitSha: r.commitSha, files: d.files })
  }
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
  if (!session?.projectDir) throw new ReviewActionError('NO_PROJECT_DIR', 'Session has no projectDir')

  // Preflight against the FINAL accepted state, not the root task's post-state:
  // a downstream task may have legitimately touched the same file afterwards.
  for (const rel of new Set(plans.flatMap(p => p.files))) {
    const expected = gitShow(paths.integration, meta.acceptedSha, rel)
    if (!buffersEqualForConflictCheck(expected, readProjectFile(projectDir, rel), meta.workspaceMode)) {
      throw new ReviewActionError('ROLLBACK_CONFLICT', `file_modified: ${rel}`)
    }
  }

  const allFiles = [...new Set(plans.flatMap(p => p.files))]
  assertAllAcceptPathsSafe(allFiles, projectDir)
  const opId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const backupDir = join(paths.backupsDir, `rollback-${opId}`)
  backupFiles(projectDir, backupDir, allFiles)
  const absentBefore = allFiles.filter(rel => !existsSync(join(projectDir, rel)))
  writeOperation(sessionId, {
    type: 'rollback', stage: 'prepared', taskId, projectDir, files: allFiles, backupDir,
    affectedIds, descendantIds: downstream.map(t => t.id), absentBefore,
    prevAcceptedSha: meta.acceptedSha, prevAcceptedOrder: [...meta.acceptedOrder],
  }, workspaceRoot)

  // Rebuild `accepted` FIRST from baseline + remaining accepted tasks (using
  // cherryPickCommitOrRange so multi-commit branches replay cleanly), then apply
  // the resulting `HEAD` state to `projectDir` so retained tasks' edits to shared
  // files are never clobbered by an older `plan.baseSha`.
  try {
    git(['-C', paths.integration, 'checkout', '-B', 'accepted', meta.baselineSha])
    const remaining = meta.acceptedOrder.filter(id => !affectedIds.includes(id))
    for (const id of remaining) {
      if (id.startsWith('sync:')) {
        const syncSha = id.slice('sync:'.length)
        if (/^[0-9a-f]{7,64}$/i.test(syncSha)) {
          cherryPickCommitOrRange(paths.integration, syncSha, undefined, 'project sync', git)
        }
        continue
      }
      const row = all.find(t => t.id === id)
      const r = row ? parseReviewState(row.trace, { hasWorkspace: !!row.workspacePath }) : null
      if (r?.commitSha && (!r.baseSha || r.commitSha.toLowerCase() !== r.baseSha.toLowerCase())) {
        cherryPickCommitOrRange(paths.integration, r.commitSha, r.baseSha, `task ${id}`, git)
      }
    }
  } catch {
    let resetOk = true
    try {
      try { git(['-C', paths.integration, 'cherry-pick', '--abort']) } catch { /* not in cherry-pick */ }
      git(['-C', paths.integration, 'reset', '--hard', meta.acceptedSha])
    } catch {
      resetOk = false
    }
    if (resetOk) {
      clearOperation(sessionId, workspaceRoot)
    }
    throw new ReviewActionError('ROLLBACK_REBUILD_FAILED', 'failed to rebuild accepted')
  }

  try {
    for (const rel of allFiles) {
      assertAcceptPathSafe(rel, projectDir)
      const target = join(projectDir, rel)
      if (!commitHasStrict(paths.integration, 'HEAD', rel)) {
        if (existsSync(target)) await retryFileOperation(rel, () => rmSync(target, { force: true }))
      } else {
        const rebuilt = gitShowStrict(paths.integration, 'HEAD', rel)
        mkdirSync(dirname(target), { recursive: true })
        await retryFileOperation(rel, () => writeFileSync(target, rebuilt))
      }
    }
  } catch (err) {
    const consistent = restoreBackedUpProjectFiles(projectDir, backupDir, allFiles, new Set(absentBefore))
    let resetOk = true
    try {
      git(['-C', paths.integration, 'reset', '--hard', meta.acceptedSha])
    } catch {
      resetOk = false
    }
    if (consistent && resetOk) {
      clearOperation(sessionId, workspaceRoot)
    }
    throw err
  }

  const freshMeta = readMeta(sessionId, workspaceRoot)
  freshMeta.acceptedSha = git(['-C', paths.integration, 'rev-parse', 'HEAD']).trim()
  freshMeta.acceptedOrder = freshMeta.acceptedOrder.filter(id => !affectedIds.includes(id))
  freshMeta.lastStableAcceptedSha = freshMeta.acceptedSha
  freshMeta.operation = {
    ...(freshMeta.operation || {}),
    type: freshMeta.operation?.type || 'rollback',
    stage: 'applied',
  }
  writeMeta(sessionId, freshMeta, workspaceRoot)

  let cleanupOk = true
  for (const id of affectedIds) {
    const row = all.find(t => t.id === id)
    if (!row) continue
    await prisma.task.update({
      where: { id },
      data: { status: 'failed', trace: appendTrace(withReviewStatus(row.trace, 'rolled_back'), { ts: new Date().toISOString(), event: 'error', message: 'review rolled back' }) },
    })
    if (!(await removeWorktreeAndBranch(paths, id, workspaceRoot))) cleanupOk = false
    else await prisma.task.updateMany({ where: { id }, data: { workspacePath: null } })
  }
  for (const dep of downstream) {
    // Affected tasks were already marked rolled_back above; do not overwrite
    // their review state with a stale trace loaded before the rollback.
    if (affectedIds.includes(dep.id)) continue
    if (!(await removeWorktreeAndBranch(paths, dep.id, workspaceRoot))) cleanupOk = false
    const fresh = await prisma.task.findUnique({ where: { id: dep.id }, select: { trace: true } })
    const depTrace = appendTrace(withReviewStatus(fresh?.trace || '[]', 'invalidated'), {
      ts: new Date().toISOString(), event: 'blocked', message: `invalidated_by: ${taskId}`,
    })
    await prisma.task.updateMany({
      where: { id: dep.id },
      data: { status: 'blocked', trace: depTrace, workspacePath: null },
    })
  }
  let phaseReverted = false
  const s = await prisma.session.findUnique({ where: { id: sessionId }, select: { phase: true } })
  if (s?.phase === 'done') {
    const phase = await transitionPhase(sessionId, 'execute')
    if (!phase.ok) cleanupOk = false
    else phaseReverted = true
  }
  if (cleanupOk) clearOperation(sessionId, workspaceRoot)
  const invalidatedDescendants: InvalidatedDescendantRef[] = downstream
    .filter(d => !affectedIds.includes(d.id))
    .map(d => ({ taskId: d.id, agentId: d.assignedAgentId ?? null }))
  return { recoveryPending: !cleanupOk, phaseReverted, invalidatedDescendants }
}
