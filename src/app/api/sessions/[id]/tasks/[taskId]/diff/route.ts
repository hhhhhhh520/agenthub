import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { parseReviewState } from '@/lib/u14/review'
import { getTaskDiff } from '@/lib/u14/workspace'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { isU14Enabled } from '@/lib/u14/config'
import { readMeta } from '@/lib/u14/workspace'
import { samePath } from '@/lib/u14/paths'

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
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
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
  const diff = await getTaskDiff({
    sessionId, taskId,
    baseSha: review.baseSha,
    commitSha: review.commitSha,
    workspaceRoot: getWorkspaceRoot(),
  })
  return NextResponse.json({ ...diff, review, status: task.status })
}
