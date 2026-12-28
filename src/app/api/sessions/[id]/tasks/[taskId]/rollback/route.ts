import { NextResponse } from 'next/server'
import { acquireSessionLock } from '@/lib/session-lock'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import { isU14Enabled } from '@/lib/u14/config'
import { rollbackTask, ReviewActionError } from '@/lib/u14/actions'
import { invalidateCliSession } from '@/lib/services/cli-session'
import { sessionEventBus } from '@/lib/services/session-event-bus'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; taskId: string }> }
) {
  if (!isU14Enabled()) {
    return NextResponse.json({ error: 'ISOLATION_DISABLED' }, { status: 409 })
  }
  const { id: sessionId, taskId } = await params
  if (isSessionDeleting(sessionId)) {
    return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能回滚任务' }, { status: 409 })
  }
  let release: () => void
  try {
    release = await acquireSessionLock(sessionId)
  } catch {
    return NextResponse.json({ error: 'SESSION_BUSY' }, { status: 429 })
  }
  try {
    // A request can pass the fast check above and then wait behind another
    // lock holder. DELETE may mark the session while it is queued.
    if (isSessionDeleting(sessionId)) {
      return NextResponse.json({ error: 'SESSION_DELETING', message: '会话正在删除，不能回滚任务' }, { status: 409 })
    }
    const body = await request.json().catch(() => ({}))
    const result = await rollbackTask(sessionId, taskId, { cascade: body?.cascade === true })
    for (const dep of result.invalidatedDescendants ?? []) {
      try {
        await invalidateCliSession({
          taskId: dep.taskId,
          sessionId,
          agentId: dep.agentId,
          expectedFrom: 'blocked',
        })
      } catch { /* best effort downstream CLI session invalidation */ }
    }
    if (result.phaseReverted) {
      sessionEventBus.publish(sessionId, { agentId: 'orchestrator', type: 'phase_transition', content: 'execution' })
    }
    return NextResponse.json({ ok: true, taskId, ...result }, { status: result.recoveryPending ? 202 : 200 })
  } catch (err) {
    if (err instanceof ReviewActionError) {
      const status = err.code === 'TASK_NOT_FOUND' ? 404
        : err.code === 'ROLLBACK_CASCADE_REQUIRED' || err.code === 'ROLLBACK_CONFLICT' || err.code === 'PROJECT_MISMATCH' || err.code === 'OPERATION_PENDING' ? 409
        : 400
      return NextResponse.json({ error: err.code, message: err.message }, { status })
    }
    throw err
  } finally {
    release()
  }
}
