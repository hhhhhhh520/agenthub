/**
 * In-process per-session live event bus (2C).
 *
 * Decouples background session execution (`SessionRunner`) from individual HTTP
 * SSE connections so that:
 * - The originating `POST /api/sessions/[id]/chat` stream is just one subscriber.
 * - Page reloads, secondary browser tabs, and `redo` runs subscribe via
 *   `GET /api/sessions/[id]/events?live=1` and receive real-time events with zero
 *   polling delay while DB persistence (`AgentProcessEvent`) remains the durable
 *   replay source of truth across restarts.
 */

export interface SessionBusEvent {
  agentId: string
  type: string
  content: string
  messageId?: string
  seq?: number
  replay?: boolean
  data?: Record<string, unknown>
}

export type SessionBusListener = (event: SessionBusEvent) => void

class SessionEventBus {
  private readonly listeners = new Map<string, Set<SessionBusListener>>()

  subscribe(sessionId: string, listener: SessionBusListener): () => void {
    let set = this.listeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.listeners.set(sessionId, set)
    }
    set.add(listener)

    let unsubscribed = false
    return () => {
      if (unsubscribed) return
      unsubscribed = true
      const current = this.listeners.get(sessionId)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.listeners.delete(sessionId)
      }
    }
  }

  publish(sessionId: string, event: SessionBusEvent): void {
    const set = this.listeners.get(sessionId)
    if (!set || set.size === 0) return
    // Snapshot so listeners unsubscribing during dispatch do not perturb iteration.
    for (const listener of [...set]) {
      try {
        listener(event)
      } catch (err) {
        console.warn(
          `[session-event-bus] subscriber error sessionId=${sessionId}:`,
          err instanceof Error ? err.message : err,
        )
      }
    }
  }

  getSubscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0
  }
}

const globalForBus = globalThis as unknown as {
  __agenthubSessionEventBus?: SessionEventBus
}

export const sessionEventBus =
  globalForBus.__agenthubSessionEventBus ?? new SessionEventBus()

if (process.env.NODE_ENV !== 'production') {
  globalForBus.__agenthubSessionEventBus = sessionEventBus
}
