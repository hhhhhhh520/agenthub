/** Startup reconciliation for U14 isolated workspaces (best-effort). */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { prisma } from '@/lib/db'
import { getWorkspaceRoot, isU14Enabled } from '@/lib/u14/config'
import { readMeta, writeMeta, clearOperation, git, getWorkspacePaths, removeSessionWorkspace } from '@/lib/u14/workspace'
import { withReviewStatus } from '@/lib/u14/review'

export async function reconcileU14Workspaces(validSessionIds: Set<string>): Promise<void> {
  if (!isU14Enabled()) return
  const root = getWorkspaceRoot()
  if (!existsSync(root)) return

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (!validSessionIds.has(entry.name)) {
      try { await removeSessionWorkspace(entry.name) } catch { /* best effort */ }
      continue
    }
    const sessionId = entry.name
    let meta
    try { meta = readMeta(sessionId) } catch { continue }
    const paths = getWorkspacePaths(sessionId)

    if (meta.operation) {
      const op = meta.operation as { type?: string; stage?: string; backupDir?: string; files?: string[]; prevAcceptedSha?: string; prevAcceptedOrder?: string[]; taskId?: string; descendantIds?: string[] }
      if (op.type === 'reject') {
        // Replay descendant invalidation that may have been lost on crash.
        for (const id of op.descendantIds || []) {
          await prisma.task.updateMany({ where: { id, status: { not: 'failed' } }, data: { status: 'blocked' } })
        }
        clearOperation(sessionId)
      } else if (op.stage === 'applied' && op.taskId) {
        // Files and accepted branch are already committed; finalize the review state.
        const task = await prisma.task.findUnique({ where: { id: op.taskId }, select: { trace: true } })
        if (task) {
          const status = op.type === 'rollback' ? 'rolled_back' : 'accepted'
          await prisma.task.update({ where: { id: op.taskId }, data: { trace: withReviewStatus(task.trace, status) } })
        }
        clearOperation(sessionId)
      } else if (op.stage === 'prepared' && op.prevAcceptedSha) {
        // Roll back an interrupted Accept/Rollback: restore projectDir files, reset accepted.
        const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
        if (session?.projectDir && op.backupDir && existsSync(op.backupDir)) {
          for (const rel of op.files || []) {
            const backup = join(op.backupDir, rel)
            if (!existsSync(backup)) continue
            const target = join(session.projectDir, rel)
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, readFileSync(backup))
          }
        }
        try {
          git(['-C', paths.integration, 'reset', '--hard', op.prevAcceptedSha])
          meta.acceptedSha = op.prevAcceptedSha
          meta.acceptedOrder = op.prevAcceptedOrder || []
          writeMeta(sessionId, meta)
        } catch { /* best effort */ }
        clearOperation(sessionId)
      } else {
        clearOperation(sessionId)
      }
    }

    if (meta.activeBatch) {
      try {
        const batch = JSON.parse(meta.activeBatch) as { taskIds?: string[] }
        for (const taskId of batch.taskIds || []) {
          const task = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } })
          if (task?.status === 'in_progress' || task?.status === 'pending') {
            try { git(['-C', paths.integration, 'worktree', 'remove', '--force', join(paths.tasksDir, taskId)]) } catch { /* best effort */ }
            try { git(['-C', paths.integration, 'branch', '-D', `task/${taskId}`]) } catch { /* best effort */ }
          }
        }
        meta.activeBatch = null
        writeMeta(sessionId, meta)
      } catch { /* best effort */ }
    }
  }
}
