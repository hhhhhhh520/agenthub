/**
 * Pure system-verification marker specification, parser, and gate evaluator
 * (L0 contract layer, zero I/O or internal dependencies).
 */

export const VERIFY_RESULT_PASS = 'VERIFY_RESULT: PASS'
export const VERIFY_RESULT_FAIL = 'VERIFY_RESULT: FAIL'
export const VERIFY_TARGETS_PREFIX = 'VERIFY_TARGETS:'

const MARKER_RE = /^VERIFY_RESULT: (PASS|FAIL)$/
export const TARGETS_LINE_RE = /^VERIFY_TARGETS:\s*(.*)$/i
const MALFORMED_FINAL_RE = /VERIFY_RESULT/i
const SUMMARY_LIMIT = 200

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

export function markerValue(line: string): 'PASS' | 'FAIL' | null {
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
    .filter(line => markerValue(line) === null && !TARGETS_LINE_RE.test(line))
    .join('\n')
    .slice(0, SUMMARY_LIMIT)

  if (lines.length === 0) {
    return { status: 'fail', marker: null, summary: '', reason: 'missing' }
  }

  const finalLine = lines[lines.length - 1]
  const markers = lines
    .map(line => ({ line, value: markerValue(line) }))
    .filter((entry): entry is { line: string; value: 'PASS' | 'FAIL' } => entry.value !== null)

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
 * - `pending` / `in_progress` / `blocked` -> waiting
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
