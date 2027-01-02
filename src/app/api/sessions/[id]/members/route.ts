import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'

// #34: Never leak agent.apiKey (or verbose systemPrompt) through session member responses.
const SAFE_MEMBER_AGENT_SELECT = {
  id: true,
  name: true,
  expertise: true,
  platform: true,
  model: true,
  baseUrl: true,
  tools: true,
  isPreset: true,
  accentColor: true,
  capabilities: true,
  status: true,
} as const

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params
  const members = await prisma.sessionMember.findMany({
    where: { sessionId },
    include: {
      agent: {
        select: SAFE_MEMBER_AGENT_SELECT,
      },
    },
    orderBy: { joinedAt: 'asc' },
  })
  return NextResponse.json(members)
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params
  const body = await request.json().catch(() => null) as { agentId?: unknown; role?: unknown } | null
  const agentId = typeof body?.agentId === 'string' ? body.agentId : ''
  const role = typeof body?.role === 'string' && body.role.trim() ? body.role.trim() : 'member'

  if (!agentId) {
    return NextResponse.json({ error: 'agentId is required' }, { status: 400 })
  }

  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true } })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { id: true } })
  if (!agent) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  }

  try {
    const member = await prisma.sessionMember.create({
      data: { sessionId, agentId, role },
      include: { agent: { select: SAFE_MEMBER_AGENT_SELECT } },
    })
    return NextResponse.json(member, { status: 201 })
  } catch (e: unknown) {
    if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'P2002') {
      return NextResponse.json({ error: 'Agent already in session' }, { status: 409 })
    }
    throw e
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params
  const { searchParams } = new URL(request.url)
  const agentId = searchParams.get('agentId')

  if (!agentId) {
    return NextResponse.json({ error: 'agentId query param is required' }, { status: 400 })
  }

  const member = await prisma.sessionMember.findUnique({
    where: { sessionId_agentId: { sessionId, agentId } },
    include: { agent: { select: { isOrchestrator: true } } },
  })
  if (!member) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 })
  }

  if (member.agent ? member.agent.isOrchestrator : member.role === 'orchestrator') {
    return NextResponse.json({ error: 'Cannot remove orchestrator' }, { status: 403 })
  }

  if (typeof prisma.session?.findUnique === 'function' && typeof prisma.sessionMember?.count === 'function') {
    const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { type: true } })
    if (session?.type === 'private') {
      const remaining = await prisma.sessionMember.count({
        where: { sessionId, agent: { isOrchestrator: false } },
      })
      if (remaining <= 1) {
        return NextResponse.json(
          { error: 'CANNOT_REMOVE_PRIVATE_AGENT', message: '私聊会话必须保留至少一名对话智能体。' },
          { status: 409 },
        )
      }
    }
  }

  if (typeof prisma.task?.count === 'function') {
    const inFlight = await prisma.task.count({
      where: { sessionId, assignedAgentId: agentId, status: { in: ['in_progress', 'reviewing'] } },
    })
    if (inFlight > 0) {
      return NextResponse.json(
        { error: 'AGENT_HAS_IN_FLIGHT_TASKS', message: '该成员在当前会话仍有执行中的任务，请先停止或等待完成后再移除。' },
        { status: 409 },
      )
    }
  }

  await prisma.sessionMember.delete({
    where: { sessionId_agentId: { sessionId, agentId } },
  })
  return NextResponse.json({ success: true })
}
