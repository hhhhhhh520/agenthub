import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'

const ALLOWED_POST_ROLES = new Set(['user', 'agent', 'orchestrator'])

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const messages = await prisma.message.findMany({
    // 内部审批记录（system）不回给聊天 UI；服务端 gate 直接查 DB，不依赖此接口。
    where: { sessionId: id, role: { not: 'system' } },
    orderBy: { createdAt: 'asc' },
    include: {
      replyTo: { select: { id: true, rawContent: true, role: true } },
      // Never expose raw server filesystem `Attachment.path` to clients.
      attachments: {
        select: { id: true, filename: true, mimeType: true, size: true, createdAt: true },
      },
    },
  })

  return NextResponse.json(messages)
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params
  let body: Record<string, unknown>
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { role, rawContent, agentId, taskId, replyToId } = body

  if (typeof role !== 'string' || typeof rawContent !== 'string') {
    return NextResponse.json({ error: 'role and rawContent are required' }, { status: 400 })
  }
  if (!ALLOWED_POST_ROLES.has(role)) {
    return NextResponse.json({ error: 'Invalid message role' }, { status: 400 })
  }
  if (agentId !== undefined && agentId !== null && typeof agentId !== 'string') {
    return NextResponse.json({ error: 'agentId must be a string' }, { status: 400 })
  }
  if (taskId !== undefined && taskId !== null && typeof taskId !== 'string') {
    return NextResponse.json({ error: 'taskId must be a string' }, { status: 400 })
  }
  if (replyToId !== undefined && replyToId !== null && typeof replyToId !== 'string') {
    return NextResponse.json({ error: 'replyToId must be a string' }, { status: 400 })
  }

  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true } })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  if (typeof taskId === 'string' && taskId) {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { sessionId: true } })
    if (!task || task.sessionId !== sessionId) {
      return NextResponse.json({ error: 'Referenced task not found in this session' }, { status: 400 })
    }
  }

  if (typeof replyToId === 'string' && replyToId) {
    const target = await prisma.message.findUnique({ where: { id: replyToId } })
    if (!target) {
      return NextResponse.json({ error: 'Referenced message not found' }, { status: 400 })
    }
    if (target.sessionId !== sessionId) {
      return NextResponse.json({ error: 'Referenced message belongs to different session' }, { status: 400 })
    }
  }

  const message = await prisma.message.create({
    data: {
      role,
      rawContent,
      sessionId,
      agentId: typeof agentId === 'string' ? agentId : undefined,
      taskId: typeof taskId === 'string' ? taskId : undefined,
      replyToId: typeof replyToId === 'string' ? replyToId : undefined,
    },
  })
  return NextResponse.json(message, { status: 201 })
}
