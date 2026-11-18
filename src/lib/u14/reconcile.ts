/** Startup reconciliation for U14 isolated workspaces (best-effort). */
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { prisma } from '@/lib/db'
import { getWorkspaceRoot, isU14Enabled } from '@/lib/u14/config'
import { readMeta, writeMeta, clearOperation, git, gitBuffer, getWorkspacePaths, removeSessionWorkspace } from '@/lib/u14/workspace'
import { withReviewStatus } from '@/lib/u14/review'

interface OperationLog {
  type?: string
  stage?: string
  backupDir?: string
  files?: string[]
  newFiles?: string[]
  targetRevs?: Record<string, string>
  affectedIds?: string[]
  descendantIds?: string[]
  prevAcceptedSha?: string
  prevAcceptedOrder?: string[]
  taskId?: string
}

async function cleanupWorktree(paths: ReturnType<typeof getWorkspacePaths>, taskId: string): Promise<void> {
  try {
    git(['-C', paths.integration, 'worktree', 'remove', '--force', join(paths.tasksDir, taskId)])
  } catch { /* best effort */ }
  try {
    git(['-C', paths.integration, 'branch', '-D', `task/${taskId}`])
  } catch { /* best effort */ }
  await prisma.task.updateMany({ where: { id: taskId }, data: { workspacePath: null } })
}

async function finalizeReview(sessionId: string, paths: ReturnType<typeof getWorkspacePaths>, op: OperationLog): Promise<void> {
  const status = op.type === 'rollback' ? 'rolled_back' : 'accepted'
  const taskUpdate = op.type === 'rollback' ? { status: 'failed' } : {}
  for (const id of op.affectedIds || (op.taskId ? [op.taskId] : [])) {
    const task = await prisma.task.findUnique({ where: { id }, select: { trace: true } })
    if (task) {
      await prisma.task.update({ where: { id }, data: { ...taskUpdate, trace: withReviewStatus(task.trace, status) } })
    }
    await cleanupWorktree(paths, id)
  }
  if (op.type === 'rollback') {
    for (const id of op.descendantIds || []) {
      if ((op.affectedIds || []).includes(id)) continue
      const task = await prisma.task.findUnique({ where: { id }, select: { trace: true } })
      await prisma.task.update({
        where: { id },
        data: { status: 'blocked', trace: task ? withReviewStatus(task.trace, 'pending') : undefined },
      })
      await cleanupWorktree(paths, id)
    }
  }
  void sessionId
}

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
      const op = meta.operation as OperationLog
      const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })

      if (op.type === 'reject') {
        if (op.taskId) {
          const rootTask = await prisma.task.findUnique({ where: { id: op.taskId }, select: { trace: true } })
          if (rootTask) {
            await prisma.task.update({
              where: { id: op.taskId },
              data: { status: 'failed', trace: withReviewStatus(rootTask.trace, 'rejected'), workspacePath: null },
            })
          }
          await cleanupWorktree(paths, op.taskId)
        }
        for (const id of op.descendantIds || []) {
          await prisma.task.updateMany({ where: { id, status: { not: 'failed' } }, data: { status: 'blocked' } })
          await cleanupWorktree(paths, id)
        }
        clearOperation(sessionId)
      } else if (op.stage === 'applied' && op.taskId) {
        await finalizeReview(sessionId, paths, op)
        clearOperation(sessionId)
      } else if (op.stage === 'prepared' && op.type === 'rollback' && op.targetRevs && session?.projectDir) {
        // Replay the rollback target state: write the baseline content or delete.
        for (const rel of op.files || []) {
          const target = join(session.projectDir, rel)
          let content: Buffer | null = null
          try {
            content = gitBuffer(['-C', paths.integration, 'show', `${op.targetRevs[rel]}:${rel}`])
          } catch {
            content = null
          }
          if (content === null) {
            if (existsSync(target)) rmSync(target, { force: true })
          } else {
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, content)
          }
        }
        await finalizeReview(sessionId, paths, op)
        clearOperation(sessionId)
      } else if (op.stage === 'prepared' && op.prevAcceptedSha) {
        // Interrupted Accept: restore the pre-accept files and delete new files.
        if (session?.projectDir && op.backupDir && existsSync(op.backupDir)) {
          for (const rel of op.files || []) {
            const backup = join(op.backupDir, rel)
            if (!existsSync(backup)) continue
            const target = join(session.projectDir, rel)
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, readFileSync(backup))
          }
        }
        if (session?.projectDir) {
          for (const rel of op.newFiles || []) {
            const target = join(session.projectDir, rel)
            if (existsSync(target)) rmSync(target, { force: true })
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
