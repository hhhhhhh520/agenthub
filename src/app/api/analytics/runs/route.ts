import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { listLedgerSessionIds, readSessionLedger } from '@/lib/contracts/run-ledger'
import { aggregateRunAnalytics, type SessionRunAnalyticsInput } from '@/lib/contracts/run-analytics'
import { readQueueState } from '@/lib/contracts/execution-queue'
import { isSessionRunning } from '@/lib/services/session-runner'
import { isSessionLocked } from '@/lib/session-lock'

/**
 * GET /api/analytics/runs
 *
 * Aggregates real execution ledgers (`runs/<sessionId>/attempts.jsonl`) across
 * sessions into developer-facing metrics: first-try pass rate, duration,
 * uncached/cached tokens, per-model efficiency, common failure reasons, and
 * recent runs.
 */
export async function GET() {
  const ledgerIds = listLedgerSessionIds()
  const [totalSessions, dbSessions] = await Promise.all([
    prisma.session.count(),
    ledgerIds.length > 0
      ? prisma.session.findMany({
          where: { id: { in: ledgerIds } },
          select: { id: true, title: true, phase: true, projectDir: true },
        })
      : Promise.resolve([]),
  ])

  const sessionById = new Map(dbSessions.map(s => [s.id, s]))
  const inputs: SessionRunAnalyticsInput[] = []

  for (const sessionId of ledgerIds) {
    const attempts = readSessionLedger(sessionId)
    if (attempts.length === 0) continue

    const meta = sessionById.get(sessionId)
    const rawQueue = readQueueState(sessionId)
    const isActive = isSessionRunning(sessionId) || isSessionLocked(sessionId)
    const queueStatus = rawQueue && rawQueue.status === 'running' && !isActive
      ? 'interrupted'
      : rawQueue?.status ?? null
    const resumable = Boolean(
      meta && (queueStatus === 'interrupted' || queueStatus === 'paused_deadline'),
    )

    inputs.push({
      sessionId,
      title: meta?.title || '',
      exists: Boolean(meta),
      phase: meta?.phase,
      projectDir: meta?.projectDir || '',
      queueStatus,
      resumable,
      attempts,
    })
  }

  const report = aggregateRunAnalytics(inputs, totalSessions)
  return NextResponse.json(report)
}
