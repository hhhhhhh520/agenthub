/**
 * Shared completion gate for U14 and legacy (TODO-NEXT Phase 2.7.2).
 *
 * The gate distinguishes three outcomes:
 * - pass: every verification task ran and ended with `VERIFY_RESULT: PASS`
 * - fail: a verification task ran and failed, or the verification task itself failed
 * - waiting: the verification task has not run yet because upstream tasks are
 *   still pending/in_progress/blocked. A task that never ran must not be
 *   rewritten to failed; keep it schedulable for the next execution.
 *
 * Only pass allows the session to enter `done`.
 */
import { prisma } from '@/lib/db'
import type { SendEvent } from '@/lib/services/review'

import { appendTrace, type TraceEntry } from './trace'
import {
  evaluateSystemVerification,
  type VerificationDecision,
  type VerificationGateResult,
} from './verification'

export interface VerificationGateTask {
  id: string
  description: string
  status: string
  result: string | null
  trace?: string | null
}

function describeDecision(decision: VerificationDecision): string {
  if (decision.waiting) return `系统验证尚未执行（当前 ${decision.taskStatus}）`
  const label = decision.status === 'pass' ? '通过' : '失败'
  const marker = decision.marker ? `（${decision.marker}）` : '（无标记）'
  const reason = decision.reason ? ` ${decision.reason}` : ''
  const summary = decision.summary ? `：${decision.summary}` : ''
  return `系统验证${label}${marker}${reason}${summary}`
}

function verificationEntry(decision: VerificationDecision): TraceEntry {
  return {
    ts: new Date().toISOString(),
    event: 'verification',
    message: describeDecision(decision),
    verification: {
      status: decision.status,
      marker: decision.marker,
      summary: decision.summary,
      ...(decision.reason ? { reason: decision.reason } : {}),
    },
  }
}

export interface EnforceSystemVerificationInput {
  sessionId: string
  tasks: VerificationGateTask[]
  sendEvent: SendEvent
}

/**
 * Write verification traces and enforce the completion gate. Waiting is a
 * read-only outcome: no task status/trace is changed and no failure event is
 * emitted. The pipeline must keep the session in execution.
 */
export async function enforceSystemVerification(
  input: EnforceSystemVerificationInput,
): Promise<VerificationGateResult> {
  const gate = evaluateSystemVerification(input.tasks)
  if (gate.decisions.length === 0) return gate
  if (gate.status === 'waiting') return gate

  for (const decision of gate.decisions) {
    if (decision.waiting) continue
    const task = input.tasks.find(t => t.id === decision.taskId)
    if (!task) continue

    let trace = appendTrace(task.trace || '[]', verificationEntry(decision))
    const data: { trace: string; status?: string } = { trace }
    if (decision.status === 'fail') {
      trace = appendTrace(trace, {
        ts: new Date().toISOString(),
        event: 'error',
        message: '系统验证未通过',
      })
      data.trace = trace
      data.status = 'failed'
    }

    await prisma.task.updateMany({ where: { id: decision.taskId }, data })
    task.trace = trace
    if (data.status) task.status = data.status
  }

  if (gate.status === 'fail') {
    input.sendEvent({
      agentId: 'orchestrator',
      type: 'error',
      content: '系统验证未通过，会话未完成。请修复/重做相关任务后重试。',
    })
    input.sendEvent({
      agentId: 'orchestrator',
      type: 'awaiting_user_input',
      content: 'system_verification_failed',
    })
  }

  return gate
}
