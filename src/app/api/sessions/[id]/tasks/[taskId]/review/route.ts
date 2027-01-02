import { existsSync } from 'node:fs'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { acquireSessionLock, isSessionLocked } from '@/lib/session-lock'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import { clearSessionCancel, isSessionCancelled } from '@/lib/cancellation'
import { processRegistry } from '@/lib/adapter/process-registry'
import { auditTaskDiffHygiene } from '@/lib/contracts/diff-review-audit'
import {
  computePostFileLineCounts,
  runIndependentCodeReview,
} from '@/lib/services/independent-reviewer'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import { parseReviewState } from '@/lib/u14/review'
import { getTaskDiff, readMeta } from '@/lib/u14/workspace'

/**
 * POST /api/sessions/[id]/tasks/[taskId]/review
 * Run an on-demand independent, fresh-context, read-only code review on a task diff
 * before Accept. Never modifies files on disk.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; taskId: string }> },
) {
  const { id: sessionId, taskId } = await params
  if (isSessionDeleting(sessionId)) {
    return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能发起审阅' }, { status: 409 })
  }
  if (isSessionCancelled(sessionId)) {
    return NextResponse.json({ error: 'SESSION_STOPPING', message: '会话正在停止，请稍后再试' }, { status: 409 })
  }

  let release: () => void
  try {
    release = await acquireSessionLock(sessionId, request.signal)
  } catch {
    if (request.signal.aborted) {
      return NextResponse.json({ error: 'REQUEST_ABORTED', message: '请求已取消' }, { status: 499 })
    }
    return NextResponse.json({ error: 'SESSION_BUSY' }, { status: 429 })
  }

  try {
    if (isSessionDeleting(sessionId)) {
      return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能发起审阅' }, { status: 409 })
    }
    if (isSessionCancelled(sessionId)) {
      return NextResponse.json({ error: 'SESSION_STOPPING', message: '会话正在停止，请稍后再试' }, { status: 409 })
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
    if (review.status !== 'pending') {
      return NextResponse.json(
        { error: 'REVIEW_NOT_PENDING', message: `仅待审任务支持合入前独立复核（当前审查状态：${review.status}）` },
        { status: 400 },
      )
    }

    const diff = await getTaskDiff({
      sessionId,
      taskId,
      baseSha: review.baseSha,
      commitSha: review.commitSha,
      workspaceRoot,
    })
    if (diff.files.length === 0) {
      return NextResponse.json({ error: 'NO_DIFF', message: '该任务无文件变更，无需独立复核' }, { status: 404 })
    }

    const postFileLineCounts = computePostFileLineCounts(paths.integration, review.commitSha, diff.files)
    const staticReview = auditTaskDiffHygiene({
      diff: diff.diff,
      files: diff.files,
      postFileLineCounts,
    })

    // Never pass a deleted/missing task.workspacePath (AcpAdapter would mkdirSync an empty ghost dir).
    const reviewWorkDir =
      (task.workspacePath && existsSync(task.workspacePath) ? task.workspacePath : null)
      ?? (existsSync(paths.integration) ? paths.integration : null)
      ?? (session?.projectDir && existsSync(session.projectDir) ? session.projectDir : null)
    if (!reviewWorkDir) {
      return NextResponse.json({ error: 'WORKSPACE_MISSING', message: '任务工作区已不存在，无法发起独立复核' }, { status: 409 })
    }

    const aiReview = await runIndependentCodeReview({
      sessionId,
      taskId,
      taskDescription: task.description,
      files: diff.files,
      diff: diff.diff,
      staticReport: staticReview,
      workDir: reviewWorkDir,
      commitSha: review.commitSha,
    })

    return NextResponse.json({ ok: true, staticReview, aiReview })
  } catch (err) {
    if (isSessionCancelled(sessionId)) {
      return NextResponse.json({ error: 'SESSION_STOPPING', message: '会话已停止，独立复核已中止' }, { status: 409 })
    }
    return NextResponse.json(
      { error: 'REVIEW_FAILED', message: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  } finally {
    release()
    if (
      isSessionCancelled(sessionId)
      && !isSessionLocked(sessionId)
      && !isSessionDeleting(sessionId)
      && !processRegistry?.hasTrackedProcessByOwnerSession?.(sessionId)
    ) {
      clearSessionCancel(sessionId)
    }
  }
}
