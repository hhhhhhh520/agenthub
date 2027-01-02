import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { detectCLIPlatform } from '@/lib/cli-detect'
import { ensureOrchestratorAgent } from '@/lib/app-config'
import { resolveProvider } from '@/lib/provider-resolve'
import { invalidateAgentCliSessions } from '@/lib/services/cli-session'

export async function POST(request: Request) {
  try {
    const { providerName } = await request.json() as { providerName: string }
    if (!providerName || typeof providerName !== 'string') {
      return NextResponse.json({ error: 'providerName is required' }, { status: 400 })
    }

    const resolved = await resolveProvider(providerName)
    if (!resolved) {
      return NextResponse.json({ error: `未找到 ${providerName} 的 API Key` }, { status: 404 })
    }

    const { apiKey, baseUrl, model } = resolved

    // 单一真相源：仅更新 Agent(isOrchestrator=true)，不再双写历史 AppConfig
    const platform = detectCLIPlatform() || 'claude-code'
    let orchAgent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
    if (!orchAgent) {
      await ensureOrchestratorAgent()
      orchAgent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
    }
    if (orchAgent) {
      await prisma.agent.update({
        where: { id: orchAgent.id },
        data: {
          apiKey,
          ...(baseUrl ? { baseUrl } : {}),
          ...(model ? { model } : {}),
          platform,
        },
      })
      try {
        await invalidateAgentCliSessions(orchAgent.id)
      } catch {
        // Best-effort CLI session invalidation after provider/platform change
      }
    }

    return NextResponse.json({ success: true, model, baseUrl: baseUrl ? `${baseUrl.slice(0, 10)}***` : '' })
  } catch (e) {
    console.error('[import-provider] error:', e)
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
