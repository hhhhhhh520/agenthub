/**
 * System-verification contract (frozen 2026-11-19, docs/TODO-NEXT Phase 2.7).
 *
 * The verification agent must end its result with one machine marker on the
 * last non-empty line:
 *
 *   VERIFY_RESULT: PASS
 *   VERIFY_RESULT: FAIL
 *
 * Body prose and per-item conclusions never participate. Repeated markers with
 * the same value are allowed (the last one wins); conflicting markers, missing
 * markers and malformed markers all fail closed. U14 and legacy share this
 * parser and the completion gate that uses it.
 */

export const VERIFY_RESULT_PASS = 'VERIFY_RESULT: PASS'
export const VERIFY_RESULT_FAIL = 'VERIFY_RESULT: FAIL'

const MARKER_RE = /^VERIFY_RESULT: (PASS|FAIL)$/
const MALFORMED_FINAL_RE = /VERIFY_RESULT/i

export type VerifyResultStatus = 'pass' | 'fail'
export type VerifyResultReason = 'missing' | 'malformed' | 'conflict'

export interface VerifyResultParse {
  status: VerifyResultStatus
  /** The raw final marker line, or null when no marker line exists. */
  marker: string | null
  /** Body text with marker lines removed, truncated for traces. */
  summary: string
  /** Present only when parsing failed closed. */
  reason?: VerifyResultReason
}

const SUMMARY_LIMIT = 200

function markerValue(line: string): 'PASS' | 'FAIL' | null {
  const match = MARKER_RE.exec(line)
  return match ? (match[1] as 'PASS' | 'FAIL') : null
}

export function parseVerifyResult(result: string | null | undefined): VerifyResultParse {
  const text = (result || '').replace(/\r\n?/g, '\n')
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)

  const summary = lines
    .filter(line => markerValue(line) === null)
    .join('\n')
    .slice(0, SUMMARY_LIMIT)

  if (lines.length === 0) {
    return { status: 'fail', marker: null, summary: '', reason: 'missing' }
  }

  const finalLine = lines[lines.length - 1]
  const markers = lines
    .map(line => ({ line, value: markerValue(line) }))
    .filter((entry): entry is { line: string; value: 'PASS' | 'FAIL' } => entry.value !== null)

  // Conflicting marker lines anywhere in the result fail closed. Same-value
  // repeats are allowed and the final line still decides (it has the same value).
  const distinct = new Set(markers.map(entry => entry.value))
  if (distinct.size > 1) {
    return { status: 'fail', marker: finalLine, summary, reason: 'conflict' }
  }

  const finalValue = markerValue(finalLine)
  if (finalValue === null) {
    return {
      status: 'fail',
      marker: finalLine,
      summary,
      reason: MALFORMED_FINAL_RE.test(finalLine) ? 'malformed' : 'missing',
    }
  }

  return {
    status: finalValue === 'PASS' ? 'pass' : 'fail',
    marker: finalLine,
    summary,
  }
}

/**
 * Backwards-compatible predicate. New code should use parseVerifyResult so the
 * raw marker and reason can be recorded in the verification trace.
 */
export function verificationPassed(result: string | null | undefined): boolean {
  return parseVerifyResult(result).status === 'pass'
}

/** Generated verification tasks have a stable `verify-` id; description is editable. */
export function isVerificationTaskId(id: string): boolean {
  return id.startsWith('verify-')
}

export interface VerificationTaskLike {
  id: string
  description: string
  status: string
  result: string | null
}

export interface VerificationDecision {
  taskId: string
  taskStatus: string
  status: VerifyResultStatus
  marker: string | null
  summary: string
  reason?: VerifyResultReason | 'not_completed'
  /** True when the verification task has not run yet (upstream still active/redoable). */
  waiting?: boolean
}

export type VerificationGateStatus = 'pass' | 'fail' | 'waiting'

export interface VerificationGateResult {
  status: VerificationGateStatus
  ok: boolean
  failedTaskIds: string[]
  waitingTaskIds: string[]
  reason?: string
  decisions: VerificationDecision[]
}

/**
 * Evaluate verification tasks without writing anything.
 *
 * - `completed` + legal PASS -> pass
 * - `completed` + FAIL/missing/conflict -> fail
 * - `failed` (agent/execution failure) -> fail
 * - `pending` / `in_progress` / `blocked` -> waiting (do not turn a task that
 *   never ran into a verification failure)
 */
export function evaluateSystemVerification(tasks: VerificationTaskLike[]): VerificationGateResult {
  const verifyTasks = tasks.filter(t => isVerificationTaskId(t.id))
  if (verifyTasks.length === 0) {
    return { status: 'pass', ok: true, failedTaskIds: [], waitingTaskIds: [], decisions: [] }
  }

  const decisions: VerificationDecision[] = verifyTasks.map(task => {
    if (task.status === 'completed') {
      const parsed = parseVerifyResult(task.result)
      return {
        taskId: task.id,
        taskStatus: task.status,
        status: parsed.status,
        marker: parsed.marker,
        summary: parsed.summary,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      }
    }
    if (task.status === 'failed') {
      return {
        taskId: task.id,
        taskStatus: task.status,
        status: 'fail',
        marker: null,
        summary: '',
        reason: 'not_completed',
      }
    }
    return {
      taskId: task.id,
      taskStatus: task.status,
      status: 'fail',
      marker: null,
      summary: '',
      reason: 'not_completed',
      waiting: true,
    }
  })

  const failed = decisions.filter(d => !d.waiting && (d.taskStatus === 'failed' || d.status !== 'pass'))
  if (failed.length > 0) {
    return {
      status: 'fail',
      ok: false,
      failedTaskIds: failed.map(d => d.taskId),
      waitingTaskIds: [],
      reason: '系统验证未通过',
      decisions,
    }
  }

  const waiting = decisions.filter(d => d.waiting)
  if (waiting.length > 0) {
    return {
      status: 'waiting',
      ok: false,
      failedTaskIds: [],
      waitingTaskIds: waiting.map(d => d.taskId),
      reason: '系统验证任务尚未执行（等待上游任务）',
      decisions,
    }
  }

  return {
    status: 'pass',
    ok: true,
    failedTaskIds: [],
    waitingTaskIds: [],
    decisions,
  }
}
