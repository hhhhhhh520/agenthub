/**
 * Durable in-process background session execution runner (2C).
 *
 * Owns the full lifecycle of a session execution turn independently of the
 * originating HTTP SSE connection:
 * - Creates the per-session `EventLogger` wired into `sessionEventBus`.
 * - Runs the workload in an independent async job (not bound to ReadableStream).
 * - Guarantees `eventLogger.flush()`, subscriber close notification, and
 *   `releaseLock()` in `finally` even if the client disconnects, times out, or
 *   reloads mid-run.
 */
import * as cancellation from '@/lib/cancellation'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import * as sessionLock from '@/lib/session-lock'
import { processRegistry } from '@/lib/adapter/process-registry'
import { createEventLogger, type EventLogger } from './event-log'
import { sessionEventBus, type SessionBusEvent } from './session-event-bus'

function safeIsSessionLocked(sessionId: string): boolean {
  try {
    const fn = (sessionLock as { isSessionLocked?: (id: string) => boolean }).isSessionLocked
    return typeof fn === 'function' ? fn(sessionId) : false
  } catch {
    return false
  }
}

function safePruneIdleCancelSignal(sessionId: string): void {
  try {
    const fn = (cancellation as { pruneIdleCancelSignal?: (id: string) => void }).pruneIdleCancelSignal
    if (typeof fn === 'function') fn(sessionId)
  } catch {
    // Partial test mocks may omit pruneIdleCancelSignal
  }
}

export type SessionRunStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface SessionRunHandle {
  runId: string
  sessionId: string
  startedAt: number
  getStatus: () => SessionRunStatus
  /** Resolves after `eventLogger.flush()` completes and before `releaseLock()`. */
  beforeLockRelease: Promise<void>
  /** Resolves after the run has fully finished, flushed, and released the session lock. */
  done: Promise<void>
}

export interface StartSessionRunParams {
  sessionId: string
  releaseLock: () => void
  execute: (sendEvent: EventLogger['sendEvent']) => Promise<void>
  /** Optional custom friendly error mapper for user-visible error frames. */
  formatError?: (err: unknown) => string
}

const globalForRunner = globalThis as unknown as {
  __agenthubActiveRuns?: Map<string, SessionRunHandle>
}
const activeRuns =
  globalForRunner.__agenthubActiveRuns ?? (globalForRunner.__agenthubActiveRuns = new Map<string, SessionRunHandle>())

function defaultFormatError(error: unknown): string {
  const errMsg = error instanceof Error ? error.message : String(error)
  if (errMsg.includes('400') || errMsg.includes('Param')) {
    return 'AI 服务暂时不可用，请检查 API 配置后重试'
  }
  if (errMsg.includes('timeout') || errMsg.includes('超时')) {
    return '请求超时，请稍后重试'
  }
  if (errMsg.includes('ECONNREFUSED') || errMsg.includes('fetch')) {
    return '无法连接到 AI 服务，请检查网络连接'
  }
  return '处理消息时出错，请稍后重试'
}

export function isSessionRunning(sessionId: string): boolean {
  return activeRuns.has(sessionId)
}

export function getActiveSessionRun(sessionId: string): SessionRunHandle | undefined {
  return activeRuns.get(sessionId)
}

export async function waitForSessionRun(sessionId: string): Promise<void> {
  const run = activeRuns.get(sessionId)
  if (run) await run.done
}

/**
 * Start a background session run that owns `releaseLock` from this point on.
 * Subscribers on `sessionEventBus` (including the originating SSE stream and
 * any reconnected `/events?live=1` clients) receive every emitted frame live.
 */
export function startSessionRun(params: StartSessionRunParams): SessionRunHandle {
  const { sessionId, releaseLock, execute, formatError = defaultFormatError } = params
  sessionEventBus.clearRecentTerminal(sessionId)
  const runId = crypto.randomUUID()
  const startedAt = Date.now()
  let status: SessionRunStatus = 'running'

  let resolveBeforeLockRelease!: () => void
  const beforeLockRelease = new Promise<void>(resolve => {
    resolveBeforeLockRelease = resolve
  })

  const emitBus = (event: SessionBusEvent) => {
    sessionEventBus.publish(sessionId, event)
  }

  const done = (async () => {
    let eventLogger: EventLogger | undefined
    try {
      eventLogger = await createEventLogger(sessionId, {
        stream: (event) => {
          emitBus(event as SessionBusEvent)
        },
      })
      await execute(eventLogger.sendEvent)
      status = cancellation.isSessionCancelled(sessionId) ? 'cancelled' : 'completed'
    } catch (error) {
      if (cancellation.isSessionCancelled(sessionId)) {
        status = 'cancelled'
        const stopped = '执行已停止'
        if (eventLogger) {
          eventLogger.sendEvent({ agentId: 'orchestrator', type: 'text', content: stopped })
          eventLogger.sendEvent({ agentId: 'orchestrator', type: 'done', content: stopped })
        } else {
          emitBus({ agentId: 'orchestrator', type: 'text', content: stopped })
          emitBus({ agentId: 'orchestrator', type: 'done', content: stopped })
        }
      } else {
        status = 'failed'
        console.error('[SessionRunner] Error:', error)
        const friendlyMsg = formatError(error)
        if (eventLogger) {
          eventLogger.sendEvent({ agentId: 'orchestrator', type: 'error', content: friendlyMsg })
        } else {
          emitBus({ agentId: 'orchestrator', type: 'error', content: friendlyMsg })
        }
      }
    } finally {
      try {
        if (eventLogger) await eventLogger.flush()
      } catch (err) {
        console.warn('[SessionRunner] eventLogger.flush failed:', err instanceof Error ? err.message : err)
      }
      if (activeRuns.get(sessionId)?.runId === runId) {
        activeRuns.delete(sessionId)
      }
      // Notify detached `/events?live=1` subscribers (e.g. single-agent reload) that the run finished.
      emitBus({ agentId: 'orchestrator', type: 'run_finished', content: status })
      resolveBeforeLockRelease()
      releaseLock()
      // If a /stop returned 202 while an acceptance command or long cleanup was finishing,
      // clear the sticky cancel flag ONLY once the session lock is genuinely idle (no queued
      // waiter took ownership via releaseLock handoff), no processes linger, and no DELETE is active.
      const fullyIdle = !safeIsSessionLocked(sessionId)
        && !isSessionDeleting(sessionId)
        && !processRegistry?.hasTrackedProcessByOwnerSession?.(sessionId)
      if (fullyIdle) {
        if (cancellation.isSessionCancelled(sessionId)) {
          cancellation.clearSessionCancel(sessionId)
        } else {
          safePruneIdleCancelSignal(sessionId)
        }
      }
    }
  })()

  const handle: SessionRunHandle = {
    runId,
    sessionId,
    startedAt,
    getStatus: () => status,
    beforeLockRelease,
    done,
  }
  activeRuns.set(sessionId, handle)
  return handle
}
