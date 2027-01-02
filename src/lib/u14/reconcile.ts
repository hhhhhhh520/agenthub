/** Startup reconciliation for U14 isolated workspaces (best-effort). */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, lstatSync } from 'fs'
import { dirname, join } from 'path'
import { prisma } from '@/lib/db'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { readMeta, writeMeta, clearOperation, git, getWorkspacePaths } from '@/lib/u14/workspace'
import { cleanupSessionExternalArtifacts, destroySessionWorkspace, destroyTaskWorkspace, retryPendingWorkspaceCleanups } from '@/lib/u14/lifecycle'
import { withReviewStatus } from '@/lib/u14/review'
import { assertAcceptPathSafe, RESERVED_WORKSPACE_DIRS, samePath } from '@/lib/u14/paths'
import { transitionPhase } from '@/lib/orchestrator/state-machine'

interface OperationLog {
  type?: string
  stage?: string
  projectDir?: string
  backupDir?: string
  files?: string[]
  newFiles?: string[]
  absentBefore?: string[]
  affectedIds?: string[]
  descendantIds?: string[]
  prevAcceptedSha?: string
  prevAcceptedOrder?: string[]
  taskId?: string
}

async function cleanupWorktree(paths: ReturnType<typeof getWorkspacePaths>, taskId: string): Promise<boolean> {
  const cleanup = await destroyTaskWorkspace({
    sessionId: paths.sessionId,
    taskId,
    retryDelaysMs: [],
  })
  const freed = Boolean(cleanup.ok || cleanup.slotFreed)
  if (freed) {
    await prisma.task.updateMany({ where: { id: taskId }, data: { workspacePath: null } })
  }
  return freed
}

async function ensureExecutionPhase(sessionId: string): Promise<boolean> {
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { phase: true } })
  if (session?.phase !== 'done') return true
  const phase = await transitionPhase(sessionId, 'execute')
  return phase.ok
}

async function finalizeReview(sessionId: string, paths: ReturnType<typeof getWorkspacePaths>, op: OperationLog): Promise<boolean> {
  const status = op.type === 'rollback' ? 'rolled_back' : 'accepted'
  const taskUpdate = op.type === 'rollback' ? { status: 'failed' } : {}
  let ok = true
  for (const id of op.affectedIds || (op.taskId ? [op.taskId] : [])) {
    const task = await prisma.task.findUnique({ where: { id }, select: { trace: true } })
    if (task) {
      await prisma.task.update({ where: { id }, data: { ...taskUpdate, trace: withReviewStatus(task.trace, status) } })
    }
    if (!(await cleanupWorktree(paths, id))) ok = false
  }
  if (op.type === 'rollback') {
    for (const id of op.descendantIds || []) {
      if ((op.affectedIds || []).includes(id)) continue
      const task = await prisma.task.findUnique({ where: { id }, select: { trace: true } })
      if (task) {
        await prisma.task.updateMany({
          where: { id },
          data: { status: 'blocked', trace: withReviewStatus(task.trace, 'invalidated'), workspacePath: null },
        })
      }
      if (!(await cleanupWorktree(paths, id))) ok = false
    }
  }
  void sessionId
  return ok
}

export async function reconcileU14Workspaces(validSessionIds: Set<string>): Promise<void> {
  // Always finalize/roll back any interrupted review operation journal on startup.
  const root = getWorkspaceRoot()
  if (!existsSync(root)) return

  // Sweep orphaned per-session artifacts under contracts/, proofs/, runs/ whose session no longer exists.
  for (const bucket of ['contracts', 'proofs', 'runs'] as const) {
    const bucketDir = join(root, bucket)
    if (!existsSync(bucketDir)) continue
    try {
      for (const sub of readdirSync(bucketDir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        if (!validSessionIds.has(sub.name)) {
          cleanupSessionExternalArtifacts(sub.name, root)
        }
      }
    } catch {
      // Best-effort orphan sweep
    }
  }

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (RESERVED_WORKSPACE_DIRS.has(entry.name)) continue
    const entryPath = join(root, entry.name)
    try {
      if (lstatSync(entryPath).isSymbolicLink()) continue
    } catch {
      // The entry can disappear or become inaccessible between readdir and lstat.
      // Skip only this entry; never abort recovery for every workspace.
      console.warn(`[u14-reconcile] skipping workspace whose state cannot be read: ${entry.name}`)
      continue
    }
    let meta
    let sessionId = entry.name
    try {
      meta = JSON.parse(readFileSync(join(entryPath, 'meta.json'), 'utf8'))
      if (typeof meta.sessionId === 'string') sessionId = meta.sessionId
    } catch {
      // Cannot verify ownership without meta. Keep the directory so a valid
      // shortened/plain workspace is never destroyed by a transient read error.
      console.warn(`[u14-reconcile] keeping workspace with unreadable meta: ${entry.name}`)
      continue
    }
    if (!validSessionIds.has(sessionId)) {
      try { await destroySessionWorkspace({ sessionId, retryDelaysMs: [] }) } catch { /* best effort */ }
      continue
    }
    const paths = getWorkspacePaths(sessionId)

    try {
    if (meta.operation) {
      const op = meta.operation as OperationLog
      const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
      const boundDir = op.projectDir || meta.projectDir
      const projectDir = boundDir
      const projectMatches = !!boundDir && !!session?.projectDir && samePath(session.projectDir, boundDir)

      if (!projectMatches) {
        // Never write one project's backup into another project; keep the journal.
        console.warn(`[u14-reconcile] session ${sessionId} projectDir changed since operation; keeping journal`)
      } else if (op.type === 'reject') {
        let ok = true
        if (op.taskId) {
          const rootTask = await prisma.task.findUnique({ where: { id: op.taskId }, select: { trace: true } })
          if (rootTask) {
            await prisma.task.updateMany({
              where: { id: op.taskId },
              data: { status: 'failed', trace: withReviewStatus(rootTask.trace, 'rejected'), workspacePath: null },
            })
          }
          if (!(await cleanupWorktree(paths, op.taskId))) ok = false
        }
        for (const id of op.descendantIds || []) {
          const depTask = await prisma.task.findUnique({ where: { id }, select: { trace: true } })
          if (depTask) {
            await prisma.task.updateMany({
              where: { id, status: { not: 'failed' } },
              data: { status: 'blocked', trace: withReviewStatus(depTask.trace, 'invalidated'), workspacePath: null },
            })
          }
          if (!(await cleanupWorktree(paths, id))) ok = false
        }
        if (!(await ensureExecutionPhase(sessionId))) ok = false
        if (ok) clearOperation(sessionId)
      } else if (op.stage === 'applied' && op.taskId) {
        const ok = await finalizeReview(sessionId, paths, op)
        const phaseOk = op.type === 'rollback' ? await ensureExecutionPhase(sessionId) : true
        if (ok && phaseOk) clearOperation(sessionId)
      } else if (op.stage === 'prepared' && op.type === 'rollback' && projectDir) {
        // Prepared = restore the pre-rollback state, not finish the rollback.
        let ok = true
        const absent = new Set(op.absentBefore || [])
        for (const rel of op.files || []) {
          try {
            assertAcceptPathSafe(rel, projectDir)
            const target = join(projectDir, rel)
            if (absent.has(rel)) {
              if (existsSync(target)) rmSync(target, { force: true })
            } else {
              const backup = join(op.backupDir || '', rel)
              if (!op.backupDir || !existsSync(backup)) {
                ok = false
                continue
              }
              mkdirSync(dirname(target), { recursive: true })
              writeFileSync(target, readFileSync(backup))
            }
          } catch { ok = false }
        }
        try {
          try { git(['-C', paths.integration, 'cherry-pick', '--abort']) } catch { /* not in cherry-pick */ }
          git(['-C', paths.integration, 'reset', '--hard', op.prevAcceptedSha!])
          meta.acceptedSha = op.prevAcceptedSha!
          meta.acceptedOrder = op.prevAcceptedOrder || []
        } catch { ok = false }
        if (ok) {
          meta.operation = null
          writeMeta(sessionId, meta)
          clearOperation(sessionId)
        }
      } else if (op.stage === 'prepared' && op.prevAcceptedSha && projectDir) {
        // Interrupted Accept: restore pre-accept files and delete genuinely new files.
        let ok = true
        const newFiles = new Set(op.newFiles || [])
        for (const rel of op.files || []) {
          try {
            assertAcceptPathSafe(rel, projectDir)
            const target = join(projectDir, rel)
            if (newFiles.has(rel)) {
              if (existsSync(target)) rmSync(target, { force: true })
            } else {
              const backup = join(op.backupDir || '', rel)
              if (!op.backupDir || !existsSync(backup)) {
                ok = false
                continue
              }
              mkdirSync(dirname(target), { recursive: true })
              writeFileSync(target, readFileSync(backup))
            }
          } catch { ok = false }
        }
        try {
          try { git(['-C', paths.integration, 'cherry-pick', '--abort']) } catch { /* not in cherry-pick */ }
          git(['-C', paths.integration, 'reset', '--hard', op.prevAcceptedSha])
          meta.acceptedSha = op.prevAcceptedSha
          meta.acceptedOrder = op.prevAcceptedOrder || []
        } catch { ok = false }
        if (ok) {
          writeMeta(sessionId, meta)
          clearOperation(sessionId)
        }
      } else {
        clearOperation(sessionId)
      }
    }

    if (meta.activeBatch) {
      try {
        const batch = JSON.parse(meta.activeBatch) as { taskIds?: string[] }
        const clearedIds: string[] = []
        const remainingIds: string[] = []
        for (const taskId of batch.taskIds || []) {
          const task = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } })
          if (task?.status === 'in_progress' || task?.status === 'reviewing' || task?.status === 'pending') {
            if (task.status === 'reviewing' || task.status === 'in_progress') {
              await prisma.task.updateMany({
                where: { id: taskId, status: { in: ['in_progress', 'reviewing'] } },
                data: { status: 'pending' },
              })
            }
            const cleaned = await destroyTaskWorkspace({ sessionId, taskId, retryDelaysMs: [] })
            if (cleaned.ok || cleaned.slotFreed) {
              await prisma.task.updateMany({ where: { id: taskId }, data: { workspacePath: null } })
              clearedIds.push(taskId)
            } else {
              remainingIds.push(taskId)
            }
          }
        }
        const fresh = readMeta(sessionId)
        fresh.activeBatch = remainingIds.length > 0
          ? JSON.stringify({ acceptedSha: fresh.acceptedSha, taskIds: remainingIds })
          : null
        for (const taskId of clearedIds) {
          if (fresh.taskBaseShas) delete fresh.taskBaseShas[taskId]
          if (fresh.taskDepFingerprints) delete fresh.taskDepFingerprints[taskId]
        }
        writeMeta(sessionId, fresh)
      } catch { /* best effort */ }
    }

    // Retry any leftover cleanup_pending task worktrees recorded in meta.json.
    try {
      await retryPendingWorkspaceCleanups({ sessionId, retryDelaysMs: [] })
    } catch { /* best effort */ }
    } catch (err) {
      console.warn(`[u14-reconcile] session ${sessionId} recovery failed (isolated):`, err instanceof Error ? err.message : String(err))
    }
  }
}
