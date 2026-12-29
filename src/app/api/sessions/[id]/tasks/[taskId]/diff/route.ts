import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { auditTaskDiffHygiene } from '@/lib/contracts/diff-review-audit'
import {
  computePostFileLineCounts,
  parseLatestCodeReview,
} from '@/lib/services/independent-reviewer'
import { parseReviewState } from '@/lib/u14/review'
import { getTaskDiff, readMeta } from '@/lib/u14/workspace'
import { getWorkspaceRoot, isU14Enabled } from '@/lib/u14/config'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import { evaluateSessionReviewReadiness } from '@/lib/review-readiness'

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; taskId: string }> }
) {
  if (!isU14Enabled()) {
    return NextResponse.json({ error: 'ISOLATION_DISABLED' }, { status: 409 })
  }
  const { id: sessionId, taskId } = await params
  const task = await prisma.task.findUnique({ where: { id: taskId } })
  if (!task || task.sessionId !== sessionId) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 })
  }
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true, phase: true } })
  try {
    const meta = readMeta(sessionId, getWorkspaceRoot())
    if (session?.projectDir && !samePath(meta.projectDir, session.projectDir)) {
      return NextResponse.json({ error: 'PROJECT_MISMATCH', message: '该任务属于另一个项目目录' }, { status: 409 })
    }
  } catch { /* no workspace */ }
  const review = parseReviewState(task.trace, { hasWorkspace: !!task.workspacePath })
  if (!review?.baseSha || !review.commitSha) {
    return NextResponse.json({ error: 'NO_DIFF', review }, { status: 404 })
  }
  const workspaceRoot = getWorkspaceRoot()
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  const [diff, sessionTasks] = await Promise.all([
    getTaskDiff({
      sessionId, taskId,
      baseSha: review.baseSha,
      commitSha: review.commitSha,
      workspaceRoot,
    }),
    typeof prisma.task?.findMany === 'function'
      ? prisma.task.findMany({ where: { sessionId }, select: { id: true, status: true, result: true } })
      : Promise.resolve([]),
  ])
  const readiness = evaluateSessionReviewReadiness({
    phase: session?.phase,
    tasks: sessionTasks,
  })
  const postFileLineCounts = paths?.integration
    ? computePostFileLineCounts(paths.integration, review.commitSha, diff.files)
    : undefined
  const staticReview = auditTaskDiffHygiene({
    diff: diff.diff,
    files: diff.files,
    postFileLineCounts,
  })
  const aiReview = parseLatestCodeReview(task.trace)
  return NextResponse.json({
    ...diff,
    review,
    status: task.status,
    readiness,
    staticReview,
    aiReview,
  })
}
