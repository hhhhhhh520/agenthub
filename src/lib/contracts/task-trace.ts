/** Pure Task.trace schema and JSON append helper (L0 contract layer, zero internal dependencies). */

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
    | 'contract'
    | 'proof'
    | 'cleanup'
  agent?: string
  message?: string
  attempt?: number
  duration_ms?: number
  verification?: {
    status: 'pass' | 'fail'
    marker: string | null
    summary: string
    reason?: string
  }
  contract?: {
    contractId: string
    hash: string
    version: number
    path?: string
  }
  proof?: {
    hash: string
    ok: boolean
    diffState: 'audit_unavailable' | 'no_change' | 'changed'
    path?: string
    summary?: string
  }
  cleanup?: {
    status: 'clean' | 'cleanup_pending'
    attempts: number
    error?: string
  }
}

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
