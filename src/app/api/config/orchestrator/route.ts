import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { maskApiKey } from '@/lib/utils'
import { isAgentPlatform } from '@/lib/adapter/transport'
import { ensureOrchestratorAgent } from '@/lib/app-config'
import { invalidateAgentCliSessions } from '@/lib/services/cli-session'

async function findOrEnsureOrchestratorAgent() {
  let orchAgent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
  if (!orchAgent) {
    await ensureOrchestratorAgent()
    orchAgent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
  }
  return orchAgent
}

export async function GET() {
  try {
    // Read-only GET: never mutate DB on a read probe.
    const orchAgent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
    return NextResponse.json({
      apiKey: orchAgent?.apiKey ? maskApiKey(orchAgent.apiKey) : '',
      model: orchAgent?.model || '',
      baseUrl: orchAgent?.baseUrl || '',
      platform: orchAgent?.platform || 'claude-code',
    })
  } catch (e) {
    console.error('[orchestrator] GET error:', e)
    return NextResponse.json({ apiKey: '', model: '', baseUrl: '', platform: 'claude-code', hasApiKey: false })
  }
}

export async function POST(request: Request) {
  try {
    const raw: unknown = await request.json().catch(() => null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    const body = raw as { apiKey?: string; clearApiKey?: boolean; model?: string; baseUrl?: string; platform?: string }

    if (body.platform !== undefined && !isAgentPlatform(body.platform)) {
      return NextResponse.json({ error: 'platform must be claude-code, opencode or codex' }, { status: 400 })
    }

    const orchAgent = await findOrEnsureOrchestratorAgent()
    if (orchAgent) {
      const updateData: Record<string, string> = {}
      // Preserve saved apiKey when empty string is sent unless caller explicitly sets clearApiKey: true.
      if (body.clearApiKey === true) {
        updateData.apiKey = ''
      } else if (typeof body.apiKey === 'string' && body.apiKey.trim().length > 0) {
        updateData.apiKey = body.apiKey.trim()
      }
      if (body.model !== undefined) updateData.model = body.model
      if (body.baseUrl !== undefined) updateData.baseUrl = body.baseUrl
      if (body.platform !== undefined) updateData.platform = body.platform
      const platformChanged = body.platform !== undefined && body.platform !== orchAgent.platform
      if (Object.keys(updateData).length > 0) {
        await prisma.agent.update({ where: { id: orchAgent.id }, data: updateData })
      }
      if (platformChanged) {
        try {
          await invalidateAgentCliSessions(orchAgent.id)
        } catch {
          // Best-effort CLI session invalidation
        }
      }
    }

    return NextResponse.json({ success: true })
  } catch (e) {
    console.error('[orchestrator] POST error:', e)
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
