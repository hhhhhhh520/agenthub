import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { isSessionCancelled } from '@/lib/cancellation'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import { isSessionLocked } from '@/lib/session-lock'
import { isSessionRunning } from '@/lib/services/session-runner'
import { sessionEventBus } from '@/lib/services/session-event-bus'
import {
  appendSteerNote,
  dismissSteerNote,
  readSteerNotes,
  type SteerNote,
} from '@/lib/contracts/session-steer'
import { hasLoneSurrogates } from '@/lib/utils'

function buildSteerResponse(sessionId: string, notes: SteerNote[]) {
  const pendingCount = notes.filter(n => n.status === 'pending').length
  const appliedCount = notes.filter(n => n.status === 'applied').length
  return {
    sessionId,
    isRunning: isSessionRunning(sessionId) || isSessionLocked(sessionId),
    pendingCount,
    appliedCount,
    notes: notes.slice(-30),
  }
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true } })
  if (!session) {
    return NextResponse.json({ error: 'SESSION_NOT_FOUND', message: '会话不存在' }, { status: 404 })
  }
  const notes = readSteerNotes(sessionId)
  return NextResponse.json(buildSteerResponse(sessionId, notes))
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true, phase: true } })
  if (!session) {
    return NextResponse.json({ error: 'SESSION_NOT_FOUND', message: '会话不存在' }, { status: 404 })
  }
  if (isSessionCancelled(sessionId) || isSessionDeleting(sessionId)) {
    return NextResponse.json({ error: 'SESSION_STOPPING', message: '会话正在停止或删除，无法追加插话' }, { status: 409 })
  }

  let body: Record<string, unknown>
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'INVALID_BODY', message: '请求体必须是 JSON 对象' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'INVALID_JSON', message: '无法解析 JSON 请求体' }, { status: 400 })
  }

  const content = typeof body.content === 'string' ? body.content : ''
  const targetTaskId = typeof body.targetTaskId === 'string' && body.targetTaskId.trim()
    ? body.targetTaskId.trim()
    : undefined

  if (!content.trim()) {
    return NextResponse.json({ error: 'EMPTY_CONTENT', message: '插话内容不能为空' }, { status: 400 })
  }
  if (hasLoneSurrogates(content) || (targetTaskId && hasLoneSurrogates(targetTaskId))) {
    return NextResponse.json({ error: 'INVALID_STRING', message: '插话内容包含非法 UTF-16 字符' }, { status: 400 })
  }

  const running = isSessionRunning(sessionId) || isSessionLocked(sessionId)
  if (!running || session.phase !== 'execution') {
    return NextResponse.json(
      {
        error: 'STEER_NOT_EXECUTION',
        message: '仅在任务执行阶段运行中支持插话纠偏；当前请等待当前回复完成后直接发送消息。',
      },
      { status: 409 },
    )
  }

  if (targetTaskId) {
    const task = await prisma.task.findUnique({ where: { id: targetTaskId }, select: { sessionId: true } })
    if (!task || task.sessionId !== sessionId) {
      return NextResponse.json({ error: 'TASK_NOT_FOUND', message: '指定的目标任务不存在于当前会话' }, { status: 404 })
    }
  }

  let note: SteerNote
  try {
    note = appendSteerNote({ sessionId, content, targetTaskId })
  } catch (err) {
    return NextResponse.json(
      { error: 'STEER_REJECTED', message: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    )
  }

  // Persist a user message so mid-flight guidance stays visible in chat history across reloads.
  const userMessage = await prisma.message.create({
    data: {
      role: 'user',
      rawContent: `[运行中插话] ${note.content}`,
      sessionId,
      ...(targetTaskId ? { taskId: targetTaskId } : {}),
    },
  })

  sessionEventBus.publish(sessionId, {
    agentId: 'orchestrator',
    type: 'steer_queued',
    content: JSON.stringify({ note, messageId: userMessage.id }),
  })

  const notes = readSteerNotes(sessionId)
  return NextResponse.json({
    ok: true,
    note,
    messageId: userMessage.id,
    ...buildSteerResponse(sessionId, notes),
  })
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: sessionId } = await params
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true } })
  if (!session) {
    return NextResponse.json({ error: 'SESSION_NOT_FOUND', message: '会话不存在' }, { status: 404 })
  }

  const url = new URL(request.url)
  let noteId = url.searchParams.get('noteId')?.trim() || ''
  if (!noteId) {
    try {
      const parsed = await request.json() as { noteId?: unknown }
      if (typeof parsed?.noteId === 'string') noteId = parsed.noteId.trim()
    } catch {
      // No body provided
    }
  }
  if (!noteId) {
    return NextResponse.json({ error: 'MISSING_NOTE_ID', message: '缺少 noteId 参数' }, { status: 400 })
  }

  const res = dismissSteerNote({ sessionId, noteId })
  if (res.dismissed) {
    sessionEventBus.publish(sessionId, {
      agentId: 'orchestrator',
      type: 'steer_dismissed',
      content: JSON.stringify({ noteId }),
    })
  }
  return NextResponse.json({
    ok: true,
    dismissed: res.dismissed,
    ...buildSteerResponse(sessionId, res.notes),
  })
}
