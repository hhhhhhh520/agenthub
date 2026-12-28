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
  })
  if (!member) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 })
  }

  if (member.role === 'orchestrator') {
    return NextResponse.json({ error: 'Cannot remove orchestrator' }, { status: 403 })
  }

  await prisma.sessionMember.delete({
    where: { sessionId_agentId: { sessionId, agentId } },
  })
  return NextResponse.json({ success: true })
}
