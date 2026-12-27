import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db'
import { processRegistry } from '@/lib/adapter/process-registry'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params
  let body: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const { requestId, behavior, updatedInput, message, agentId } = body

  if (typeof requestId !== 'string' || !requestId || typeof agentId !== 'string' || !agentId) {
    return Response.json({ error: 'Missing required fields: requestId, behavior, agentId' }, { status: 400 })
  }
  if (behavior !== 'allow' && behavior !== 'deny') {
    return Response.json({ error: 'behavior must be "allow" or "deny"' }, { status: 400 })
  }

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  if (!session) {
    return Response.json({ error: 'Session not found' }, { status: 404 })
  }

  const success = processRegistry.respondPermissionByRequestId(requestId, {
    behavior,
    updatedInput: updatedInput && typeof updatedInput === 'object' && !Array.isArray(updatedInput)
      ? (updatedInput as Record<string, unknown>)
      : undefined,
    message: typeof message === 'string' ? message : undefined,
  }, sessionId)
  if (!success) {
    return Response.json({ error: 'Permission request not found or already expired' }, { status: 404 })
  }

  return Response.json({ ok: true })
}
