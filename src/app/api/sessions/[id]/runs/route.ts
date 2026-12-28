import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import {
  checkSessionBudget,
  readSessionLedger,
  summarizeSessionLedger,
} from '@/lib/contracts/run-ledger'
import { readQueueState } from '@/lib/contracts/execution-queue'
import { isSessionRunning } from '@/lib/services/session-runner'
import { isSessionLocked } from '@/lib/session-lock'

/**
 * GET /api/sessions/[id]/runs
 *
 * Exposes the immutable per-attempt telemetry ledger (duration, tokens, cost,
 * model/platform breakdown, proof outcome, failure fingerprint), session budget
 * status, and durable execution-queue checkpoint (`resumable` flag).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const session = await prisma.session.findUnique({
    where: { id },
    select: { id: true, phase: true },
  })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  const attempts = readSessionLedger(id)
  const summary = summarizeSessionLedger(attempts)
  const budget = checkSessionBudget(attempts)
  const rawQueueState = readQueueState(id)
  const isActive = isSessionRunning(id) || isSessionLocked(id)
  const queueState = rawQueueState && rawQueueState.status === 'running' && !isActive
    ? { ...rawQueueState, status: 'interrupted' as const, activeBatchTaskIds: [] }
    : rawQueueState
  const resumable = Boolean(
    queueState && (queueState.status === 'interrupted' || queueState.status === 'paused_deadline'),
  )

  return NextResponse.json({
    sessionId: id,
    phase: session.phase,
    resumable,
    queueState,
    summary,
    budget,
    attempts,
  })
}
