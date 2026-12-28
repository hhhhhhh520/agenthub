import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { resolveProvider } from '@/lib/provider-resolve'
import { invalidateAgentCliSessions } from '@/lib/services/cli-session'

function mapAgentTypeToPlatform(agentType?: unknown): 'claude-code' | 'opencode' | 'codex' {
  if (typeof agentType !== 'string') return 'claude-code'
  const lower = agentType.toLowerCase()
  if (lower === 'opencode') return 'opencode'
  if (lower === 'codex') return 'codex'
  return 'claude-code'
}

export async function POST(request: Request) {
  const { provider, agentId, agentType } = await request.json().catch(() => ({})) as {
    provider?: string
    agentId?: string
    agentType?: string
  }

  if (!provider) {
    return NextResponse.json({ error: 'Missing provider name', message: '缺少服务商名称' }, { status: 400 })
  }

  // Resolve real apiKey from all sources (never trust browser-sent apiKey)
  const resolved = await resolveProvider(provider)

  if (!resolved) {
    return NextResponse.json(
      { error: `Provider "${provider}" not found`, message: `未找到包含有效密钥的服务商「${provider}」` },
      { status: 404 },
    )
  }

  const targetPlatform = mapAgentTypeToPlatform(agentType)

  // If agentId provided, update that agent's provider config with real apiKey
  if (agentId) {
    try {
      const agent = await prisma.agent.update({
        where: { id: agentId },
        data: { baseUrl: resolved.baseUrl, model: resolved.model, apiKey: resolved.apiKey },
        select: { id: true, name: true },
      })
      return NextResponse.json({ success: true, agent })
    } catch {
      return NextResponse.json({ error: 'Agent not found', message: '目标智能体不存在' }, { status: 404 })
    }
  }

  // No agentId — upsert custom agent with this provider config instead of crashing on P2002
  try {
    const existing = typeof prisma.agent?.findUnique === 'function'
      ? await prisma.agent.findUnique({ where: { name: provider } })
      : null
    if (existing) {
      if (existing.isPreset || existing.isOrchestrator) {
        return NextResponse.json(
          { error: 'DUPLICATE_PRESET_NAME', message: `名称「${provider}」与预设角色冲突，请先在编辑页手动选择服务商` },
          { status: 409 },
        )
      }
      const updated = await prisma.agent.update({
        where: { id: existing.id },
        data: {
          platform: targetPlatform,
          model: resolved.model,
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
        },
        select: { id: true, name: true, expertise: true, platform: true },
      })
      if (existing.platform !== targetPlatform) {
        try { await invalidateAgentCliSessions(existing.id) } catch { /* best effort */ }
      }
      return NextResponse.json({ success: true, updated: true, agent: updated }, { status: 200 })
    }

    const agent = await prisma.agent.create({
      data: {
        name: provider,
        expertise: 'general',
        systemPrompt: `You are ${provider}, a helpful AI assistant.`,
        platform: targetPlatform,
        model: resolved.model,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
      },
      select: { id: true, name: true, expertise: true, platform: true },
    })
    return NextResponse.json({ success: true, agent }, { status: 201 })
  } catch (e: unknown) {
    if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'P2002') {
      return NextResponse.json({ error: 'DUPLICATE_NAME', message: `智能体「${provider}」已存在` }, { status: 409 })
    }
    return NextResponse.json({ error: 'Failed to create agent', message: '导入创建智能体失败' }, { status: 500 })
  }
}
