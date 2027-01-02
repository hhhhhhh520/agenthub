import { NextResponse } from 'next/server'
import { isSessionCancelled } from '@/lib/cancellation'
import { acquireSessionLock } from '@/lib/session-lock'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import { ReviewActionError } from '@/lib/u14/actions'
import { acceptAllTasks, previewAcceptAll } from '@/lib/u14/accept-all'
import { hasLoneSurrogates } from '@/lib/utils'

function mapReviewErrorStatus(code: string): number {
  if (
    code === 'ACCEPT_CONFLICT'
    || code === 'ACCEPT_FILE_LOCKED'
    || code === 'MERGE_CONFLICT'
    || code === 'PROJECT_MISMATCH'
    || code === 'OPERATION_PENDING'
    || code === 'DIRTY_WORKTREE'
    || code === 'BRANCH_EXISTS'
    || code === 'NOT_A_GIT_REPO'
    || code === 'NOTHING_TO_ACCEPT'
    || code === 'REVIEW_NOT_READY'
  ) {
    return 409
  }
  if (code === 'SESSION_NOT_FOUND' || code === 'TASK_NOT_FOUND') return 404
  return 400
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params
  if (isSessionDeleting(sessionId)) {
    return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除' }, { status: 409 })
  }
  try {
    const preview = await previewAcceptAll(sessionId)
    return NextResponse.json(preview)
  } catch (err) {
    if (err instanceof ReviewActionError) {
      return NextResponse.json(
        { error: err.code, message: err.message },
        { status: mapReviewErrorStatus(err.code) },
      )
    }
    throw err
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params
  if (isSessionDeleting(sessionId)) {
    return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能合入任务' }, { status: 409 })
  }
  if (isSessionCancelled(sessionId)) {
    return NextResponse.json({ error: 'SESSION_STOPPING', message: '会话正在停止，请稍后再合入' }, { status: 409 })
  }

  let body: Record<string, unknown> = {}
  try {
    const raw = await request.text()
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: 'INVALID_BODY', message: '请求体必须是 JSON 对象' }, { status: 400 })
      }
      body = parsed as Record<string, unknown>
    }
  } catch {
    return NextResponse.json({ error: 'INVALID_JSON', message: '无法解析 JSON 请求体' }, { status: 400 })
  }

  const branchMode = body.branchMode === 'new_branch' ? 'new_branch' : 'current'
  const branchName = typeof body.branchName === 'string' ? body.branchName : undefined
  const commitMessage = typeof body.commitMessage === 'string' ? body.commitMessage : undefined
  const prTitle = typeof body.prTitle === 'string' ? body.prTitle : undefined
  const force = body.force === true
  const allowEarlyAccept = body.allowEarlyAccept === true
  const createPr = body.createPr === true

  for (const field of [branchName, commitMessage, prTitle]) {
    if (field && hasLoneSurrogates(field)) {
      return NextResponse.json({ error: 'INVALID_STRING', message: '输入包含非法 UTF-16 字符' }, { status: 400 })
    }
  }

  let release: () => void
  try {
    release = await acquireSessionLock(sessionId, request.signal)
  } catch (err) {
    if ((err as { name?: unknown })?.name === 'AbortError') {
      return NextResponse.json({ error: 'ABORTED', message: '请求已取消' }, { status: 499 })
    }
    return NextResponse.json({ error: 'SESSION_BUSY', message: '会话正在执行，请稍后再合入' }, { status: 429 })
  }

  try {
    if (isSessionDeleting(sessionId)) {
      return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能合入任务' }, { status: 409 })
    }
    if (isSessionCancelled(sessionId)) {
      return NextResponse.json({ error: 'SESSION_STOPPING', message: '会话正在停止，请稍后再合入' }, { status: 409 })
    }
    const result = await acceptAllTasks(sessionId, {
      branchMode,
      branchName,
      commitMessage,
      force,
      allowEarlyAccept,
      createPr,
      prTitle,
    })
    const status = result.partial ? 409 : result.recoveryPending ? 202 : 200
    return NextResponse.json(result, { status })
  } catch (err) {
    if (err instanceof ReviewActionError) {
      return NextResponse.json(
        { error: err.code, message: err.message },
        { status: mapReviewErrorStatus(err.code) },
      )
    }
    throw err
  } finally {
    release()
  }
}
