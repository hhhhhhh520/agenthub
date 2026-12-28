import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { invalidateAgentCliSessions } from '@/lib/services/cli-session'
import { isAgentPlatform } from '@/lib/adapter/transport'
import { isSessionRunning } from '@/lib/services/session-runner'
import { isSessionLocked } from '@/lib/session-lock'

const XSS_TAG_RE = /<script\b|<iframe\b|javascript:/i

const SAFE_AGENT_SELECT = {
  id: true,
  name: true,
  expertise: true,
  systemPrompt: true,
  platform: true,
  model: true,
  baseUrl: true,
  tools: true,
  isPreset: true,
  isOrchestrator: true,
  accentColor: true,
  capabilities: true,
} as const

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const agent = await prisma.agent.findUnique({
    where: { id },
    select: SAFE_AGENT_SELECT,
  })
  if (!agent) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  }
  return NextResponse.json(agent)
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const body = await request.json()

  const agent = await prisma.agent.findUnique({ where: { id } })
  if (!agent) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  }

  const {
    name,
    expertise,
    systemPrompt,
    platform,
    model,
    baseUrl,
    apiKey,
    clearBaseUrl,
    clearApiKey,
    tools,
    capabilities,
    accentColor,
    providerRef,
  } = body

  if (platform !== undefined && !isAgentPlatform(platform)) {
    return NextResponse.json({ error: 'platform must be claude-code, opencode or codex' }, { status: 400 })
  }
  if (
    (typeof name === 'string' && XSS_TAG_RE.test(name))
    || (typeof expertise === 'string' && XSS_TAG_RE.test(expertise))
  ) {
    return NextResponse.json({ error: 'INVALID_INPUT', message: '名称或专长包含非法脚本标签' }, { status: 400 })
  }
  if (name !== undefined && name !== agent.name && (agent.isPreset || agent.isOrchestrator)) {
    return NextResponse.json(
      { error: 'PRESET_NAME_LOCKED', message: '预设角色与 Orchestrator 不允许修改名称，以免破坏编排路由与任务拆解。' },
      { status: 400 },
    )
  }

  const shouldClearBaseUrl = clearBaseUrl === true
  const shouldClearApiKey = clearApiKey === true
  const identityChanged =
    (name !== undefined && name !== agent.name) ||
    (systemPrompt !== undefined && systemPrompt !== agent.systemPrompt) ||
    (platform !== undefined && platform !== agent.platform) ||
    shouldClearBaseUrl ||
    shouldClearApiKey
  const renamed = typeof name === 'string' && typeof agent.name === 'string' && name !== agent.name && agent.name.length > 0

  // #34 修复 ④:providerRef 路径——服务端解析真 apiKey,前端永远不传明文
  let resolvedApiKey: string | undefined
  let resolvedBaseUrl: string | undefined
  if (providerRef) {
    if (typeof providerRef === 'string') {
      const provider = await prisma.provider.findUnique({
        where: { id: providerRef },
        select: { apiKey: true, baseUrl: true },
      })
      if (!provider) {
        return NextResponse.json({ error: 'providerRef not found' }, { status: 400 })
      }
      resolvedApiKey = provider.apiKey
      resolvedBaseUrl = provider.baseUrl
    } else if (typeof providerRef === 'object' && typeof providerRef.name === 'string') {
      const { resolveProvider } = await import('@/lib/provider-resolve')
      const resolved = await resolveProvider(providerRef.name)
      if (!resolved) {
        return NextResponse.json({ error: 'providerRef not found' }, { status: 400 })
      }
      resolvedApiKey = resolved.apiKey
      resolvedBaseUrl = resolved.baseUrl
    } else {
      return NextResponse.json({ error: 'providerRef must be string id or { name }' }, { status: 400 })
    }
  }

  let updated
  try {
    updated = await prisma.agent.update({
      where: { id },
      data: {
        ...(name !== undefined && { name }),
        ...(expertise !== undefined && { expertise }),
        ...(systemPrompt !== undefined && { systemPrompt }),
        ...(platform !== undefined && { platform }),
        ...(model !== undefined && { model }),
        // baseUrl / apiKey: providerRef 优先，其次显式 clearBaseUrl / clearApiKey，最后非空 body 值
        ...(resolvedBaseUrl !== undefined
          ? { baseUrl: resolvedBaseUrl }
          : shouldClearBaseUrl
            ? { baseUrl: '' }
            : (baseUrl && { baseUrl })),
        ...(resolvedApiKey !== undefined
          ? { apiKey: resolvedApiKey }
          : shouldClearApiKey
            ? { apiKey: '' }
            : (apiKey && { apiKey })),
        ...(tools !== undefined && { tools: JSON.stringify(tools) }),
        ...(capabilities !== undefined && { capabilities: JSON.stringify(capabilities) }),
        ...(accentColor !== undefined && { accentColor }),
      },
      select: SAFE_AGENT_SELECT,
    })
  } catch (e: unknown) {
    if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'P2002') {
      return NextResponse.json({ error: 'DUPLICATE_NAME', message: '智能体名称已存在' }, { status: 409 })
    }
    throw e
  }

  if (renamed && typeof prisma.message?.updateMany === 'function') {
    try {
      await prisma.message.updateMany({
        where: { agentId: agent.name },
        data: { agentId: name },
      })
    } catch {
      // Best-effort historical attribution sync
    }
  }

  // U6: 角色名 / systemPrompt / 平台变了，旧 CLI 会话里的身份记忆就是脏数据。
  // 清掉该 Agent 在所有会话/任务上的 cliSessionId，让下一次执行起全新 CLI 会话。
  if (identityChanged) {
    try {
      await invalidateAgentCliSessions(id)
    } catch (err) {
      console.warn(
        `[agents/:id] 身份变更后清理 cliSessionId 失败: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  return NextResponse.json(updated)
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  const agent = await prisma.agent.findUnique({ where: { id } })
  if (!agent) {
    return NextResponse.json({ error: 'Agent not found' }, { status: 404 })
  }

  if (agent.isPreset) {
    return NextResponse.json({ error: 'Cannot delete preset agent' }, { status: 403 })
  }
  if (agent.isOrchestrator) {
    return NextResponse.json({ error: 'Cannot delete orchestrator agent', message: '不允许删除 Orchestrator 智能体' }, { status: 403 })
  }

  if (typeof prisma.task?.count === 'function') {
    const activeTasks = await prisma.task.count({
      where: { assignedAgentId: id, status: { in: ['pending', 'in_progress', 'reviewing'] } },
    })
    if (activeTasks > 0) {
      return NextResponse.json(
        { error: 'AGENT_HAS_ACTIVE_TASKS', message: `该智能体仍有 ${activeTasks} 个待执行或进行中的任务，请先完成或取消后再删除。` },
        { status: 409 },
      )
    }
  }

  if (typeof prisma.sessionMember?.findMany === 'function') {
    const memberships = await prisma.sessionMember.findMany({
      where: { agentId: id },
      select: { sessionId: true },
    })
    if (memberships.some(m => isSessionRunning(m.sessionId) || isSessionLocked(m.sessionId))) {
      return NextResponse.json(
        { error: 'AGENT_IN_RUNNING_SESSION', message: '该智能体所在会话正在运行中，请先停止后再删除。' },
        { status: 409 },
      )
    }
  }

  await prisma.agent.delete({ where: { id } })
  return NextResponse.json({ success: true })
}
