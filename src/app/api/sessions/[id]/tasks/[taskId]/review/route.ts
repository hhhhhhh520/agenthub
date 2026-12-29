import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { acquireSessionLock } from '@/lib/session-lock'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import { auditTaskDiffHygiene } from '@/lib/contracts/diff-review-audit'
import {
  computePostFileLineCounts,
  runIndependentCodeReview,
} from '@/lib/services/independent-reviewer'
import { getWorkspaceRoot, isU14Enabled } from '@/lib/u14/config'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import { parseReviewState } from '@/lib/u14/review'
import { getTaskDiff, readMeta } from '@/lib/u14/workspace'

/**
 * POST /api/sessions/[id]/tasks/[taskId]/review
 * Run an on-demand independent, fresh-context, read-only code review on a task diff
 * before Accept. Never modifies files on disk.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string; taskId: string }> },
) {
  if (!isU14Enabled()) {
    return NextResponse.json({ error: 'ISOLATION_DISABLED' }, { status: 409 })
  }
  const { id: sessionId, taskId } = await params
  if (isSessionDeleting(sessionId)) {
    return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能发起审阅' }, { status: 409 })
  }

  let release: () => void
  try {
    release = await acquireSessionLock(sessionId)
  } catch {
    return NextResponse.json({ error: 'SESSION_BUSY' }, { status: 429 })
  }

  try {
    if (isSessionDeleting(sessionId)) {
      return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能发起审阅' }, { status: 409 })
    }
    const task = await prisma.task.findUnique({ where: { id: taskId } })
    if (!task || task.sessionId !== sessionId) {
      return NextResponse.json({ error: 'TASK_NOT_FOUND', message: '任务不存在' }, { status: 404 })
    }
    if (task.status !== 'completed' && task.status !== 'reviewing') {
      return NextResponse.json(
        { error: 'REVIEW_PRECONDITION', message: `仅已完成任务支持独立复核（当前状态：${task.status}）` },
        { status: 400 },
      )
    }

    const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
    const workspaceRoot = getWorkspaceRoot()
    const paths = getWorkspacePaths(sessionId, workspaceRoot)
    try {
      const meta = readMeta(sessionId, workspaceRoot)
      if (session?.projectDir && !samePath(meta.projectDir, session.projectDir)) {
        return NextResponse.json({ error: 'PROJECT_MISMATCH', message: '该任务属于另一个项目目录' }, { status: 409 })
      }
    } catch { /* no meta */ }

    const review = parseReviewState(task.trace, { hasWorkspace: !!task.workspacePath })
    if (!review?.baseSha || !review.commitSha) {
      return NextResponse.json({ error: 'NO_DIFF', message: '该任务没有可供审阅的代码差异' }, { status: 404 })
    }

    const diff = await getTaskDiff({
      sessionId,
      taskId,
      baseSha: review.baseSha,
      commitSha: review.commitSha,
      workspaceRoot,
    })
    const postFileLineCounts = computePostFileLineCounts(paths.integration, review.commitSha, diff.files)
    const staticReview = auditTaskDiffHygiene({
      diff: diff.diff,
      files: diff.files,
      postFileLineCounts,
    })

    const reviewWorkDir = task.workspacePath || paths.integration
    const aiReview = await runIndependentCodeReview({
      sessionId,
      taskId,
      taskDescription: task.description,
      files: diff.files,
      diff: diff.diff,
      staticReport: staticReview,
      workDir: reviewWorkDir,
    })

    return NextResponse.json({ ok: true, staticReview, aiReview })
  } catch (err) {
    return NextResponse.json(
      { error: 'REVIEW_FAILED', message: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  } finally {
    release()
  }
}
