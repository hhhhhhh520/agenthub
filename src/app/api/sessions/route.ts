import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { hasLoneSurrogates } from '@/lib/utils'
import { isPermissionMode } from '@/lib/permission-mode'
import { getWorkspaceRoot } from '@/lib/contracts/workspace-config'

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const showArchived = searchParams.get('archived') === 'true'
  const sessions = await prisma.session.findMany({
    where: showArchived ? { isArchived: true } : { isArchived: false },
    orderBy: { updatedAt: 'desc' },
    // P4 T5 审查整改: 列表是仪表盘轮询端点,不发 decisionTrace(内部 analytics)——既防泄漏又是 payload 减负
    omit: { decisionTrace: true },
    include: {
      _count: { select: { messages: true, members: true } },
      members: { select: { agentId: true, agent: { select: { name: true, accentColor: true } } } },
    },
  })
  return NextResponse.json(sessions)
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const { title, type, agentIds, projectDir, permissionMode, useDefaultWorkspace } = body
  if (title !== undefined && typeof title !== 'string') {
    return NextResponse.json({ error: 'title must be a string' }, { status: 400 })
  }
  if (title && hasLoneSurrogates(title)) {
    return NextResponse.json({ error: '标题包含无效编码，请使用 UTF-8 编码发送请求' }, { status: 400 })
  }
  if (type !== undefined && type !== 'group' && type !== 'private') {
    return NextResponse.json({ error: 'type must be group or private' }, { status: 400 })
  }
  if (projectDir !== undefined && typeof projectDir !== 'string') {
    return NextResponse.json({ error: 'projectDir must be a string' }, { status: 400 })
  }
  if (projectDir && hasLoneSurrogates(projectDir)) {
    return NextResponse.json({ error: '项目目录包含无效编码，请使用 UTF-8 编码发送请求' }, { status: 400 })
  }
  if (permissionMode !== undefined && !isPermissionMode(permissionMode)) {
    return NextResponse.json({ error: 'permissionMode must be default or auto' }, { status: 400 })
  }
  if (useDefaultWorkspace !== undefined && typeof useDefaultWorkspace !== 'boolean') {
    return NextResponse.json({ error: 'useDefaultWorkspace must be a boolean' }, { status: 400 })
  }

  // P3 #17: private session 的 agentIds 必须在 create 之前校验完成——失败不能留下空会话。
  let privateAgentIds: string[] | null = null
  if (type === 'private') {
    if (!Array.isArray(agentIds) || agentIds.length === 0 || !agentIds.every(id => typeof id === 'string')) {
      return NextResponse.json({ error: 'Private session requires at least one agentId' }, { status: 400 })
    }
    privateAgentIds = [...new Set(agentIds)]
    const agents = await prisma.agent.findMany({ where: { id: { in: privateAgentIds } } })
    if (agents.length !== privateAgentIds.length) {
      return NextResponse.json({ error: 'No valid agents found for provided agentIds' }, { status: 400 })
    }
  }

  let effectiveProjectDir = typeof projectDir === 'string' ? projectDir.trim() : ''
  if (!effectiveProjectDir && useDefaultWorkspace === true && type !== 'private') {
    const dateSlug = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const shortId = randomUUID().slice(0, 8)
    effectiveProjectDir = join(getWorkspaceRoot(), 'projects', `project-${dateSlug}-${shortId}`)
    mkdirSync(effectiveProjectDir, { recursive: true })
  }

  const session = await prisma.session.create({
    data: {
      title: title || '新会话',
      type: type || 'group',
      projectDir: effectiveProjectDir,
      permissionMode: permissionMode ?? 'default',
    },
  })

  // 保存最近打开的目录
  if (effectiveProjectDir) {
    const normalizedDir = effectiveProjectDir.replace(/\\/g, '/')
    try {
      await prisma.recentDir.upsert({
        where: { path: normalizedDir },
        update: { lastUsed: new Date(), useCount: { increment: 1 } },
        create: { path: normalizedDir },
      })
    } catch {
      // 静默失败，不影响主流程
    }
  }

  // Private sessions: only add explicit agentIds, no auto-add preset agents
  if (type === 'private') {
    await prisma.sessionMember.createMany({
      data: privateAgentIds!.map(agentId => ({
        sessionId: session.id,
        agentId,
        role: 'member',
      })),
    })
    return NextResponse.json(session)
  }

  // If agentIds provided, add only those agents
  if (Array.isArray(agentIds) && agentIds.length > 0) {
    const agents = await prisma.agent.findMany({ where: { id: { in: agentIds } } })
    await prisma.sessionMember.createMany({
      data: agents.map(agent => ({
        sessionId: session.id,
        agentId: agent.id,
        role: agent.name === '架构师' ? 'orchestrator' : 'member',
      })),
    })

  } else {
    // No agentIds: add all preset agents (legacy behavior)
    const presetAgents = await prisma.agent.findMany({ where: { isPreset: true } })
    if (presetAgents.length > 0) {
      await prisma.sessionMember.createMany({
        data: presetAgents.map(agent => ({
          sessionId: session.id,
          agentId: agent.id,
          role: agent.name === '架构师' ? 'orchestrator' : 'member',
        })),
      })

    }
  }

  return NextResponse.json(session)
}
