/** Pure Task.trace schema and JSON append helper (L0 contract layer, zero internal dependencies). */
import type { IndependentReviewResult } from './diff-review-audit'

export interface TraceEntry {
  ts: string
  event:
    | 'start'
    | 'error'
    | 'retry'
    | 'redo'
    | 'success'
    | 'blocked'
    | 'correction'
    | 'monitor'
    | 'preflight'
    | 'audit_unavailable'
    | 'review'
    | 'code_review'
    | 'verification'
    | 'contract'
    | 'proof'
    | 'cleanup'
  agent?: string
  message?: string
  attempt?: number
  duration_ms?: number
  /** Correction strategy recorded on `event: 'correction'` (2.10 P0). */
  mode?: 'incremental' | 'reset'
  /** Runtime transient-failure kind recorded on incremental resume traces. */
  transientKind?: string
  /** Normalized Proof failure fingerprint recorded on `event: 'proof'` failures. */
  fingerprint?: string
  /** Stop-loss classification when the same fingerprint repeats consecutively. */
  stopLoss?: {
    fingerprint: string
    classification: string
  }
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
  codeReview?: IndependentReviewResult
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
