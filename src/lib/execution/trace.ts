export interface TraceEntry {
  ts: string
  event:
    | 'start'
    | 'error'
    | 'retry'
    | 'success'
    | 'blocked'
    | 'correction'
    | 'monitor'
    | 'preflight'
    | 'audit_unavailable'
    | 'review'
    | 'verification'
  agent?: string
  message?: string
  attempt?: number
  duration_ms?: number
  /** Structured system-verification decision (TODO-NEXT Phase 2.7.1). */
  verification?: {
    status: 'pass' | 'fail'
    marker: string | null
    summary: string
    reason?: string
  }
}

/**
 * Reserved for U14: a trace entry for the future `review` event.
 * Type only — nothing emits this event on the production execution path yet.
 */
export type ReviewTraceEntry = TraceEntry & { event: 'review' }

export function appendTrace(existing: string, entry: TraceEntry): string {
  try {
    const arr = JSON.parse(existing || '[]')
    arr.push(entry)
    return JSON.stringify(arr)
  } catch {
    return JSON.stringify([entry])
  }
}
