import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { parseReviewState } from '@/lib/u14/review'
import { getTaskDiff } from '@/lib/u14/workspace'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { isU14Enabled } from '@/lib/u14/config'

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
