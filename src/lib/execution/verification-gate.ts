/**
 * Shared completion gate for U14 and legacy (TODO-NEXT Phase 2.7.2).
 *
 * Both pipelines call this after their execution loop. A missing/invalid
 * `VERIFY_RESULT` marker keeps the session out of `done`; the verification
 * task is marked failed so it can be redone. The decision is always written to
 * Task.trace as `event: "verification"`.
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
 * Write verification traces and enforce the completion gate. Returns the pure
 * gate result so callers can branch without re-parsing results.
 */
export async function enforceSystemVerification(
  input: EnforceSystemVerificationInput,
): Promise<VerificationGateResult> {
  const gate = evaluateSystemVerification(input.tasks)
  if (gate.decisions.length === 0) return gate

  for (const decision of gate.decisions) {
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

  if (!gate.ok) {
    input.sendEvent({
      agentId: 'orchestrator',
      type: 'error',
      content: '系统验证未通过或未完成，会话未完成。请修复/重做相关任务后重试。',
    })
    input.sendEvent({
      agentId: 'orchestrator',
      type: 'awaiting_user_input',
      content: 'system_verification_failed',
    })
  }

  return gate
}
