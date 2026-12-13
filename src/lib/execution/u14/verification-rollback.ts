/**
 * Targeted cross-stack verification rollback orchestration for U14 execution.
 * Resets only the mismatched upstream task subset (+ downstream closure) identified
 * via `VERIFY_TARGETS` or report attribution, keeping healthy upstream tasks untouched.
 */
import { prisma } from '@/lib/db'
import { invalidateCliSession } from '@/lib/services/cli-session'
import type { SendEvent } from '@/lib/services/review'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import type { ReviewEvent } from '@/lib/u14/review'
import { appendTrace } from '@/lib/contracts/task-trace'
import {
  isVerificationTaskId,
  type VerificationGateResult,
} from '@/lib/contracts/verification-spec'
import { selectVerificationResetTargets } from '@/lib/execution/verification'
import { dependencyClosure, parseList, type U14TaskRow } from './graph-helpers'

export interface VerificationRollbackParams {
  sessionId: string
  workspaceRoot: string
  tasks: U14TaskRow[]
  verification: VerificationGateResult
  allResults: Map<string, string>
  reviews: Map<string, ReviewEvent | null>
  cleanupDeferredTaskIds: Set<string>
  sendEvent: SendEvent
}

export async function resetUpstreamForVerificationFailure(
  params: VerificationRollbackParams,
): Promise<boolean> {
  const {
    sessionId,
    workspaceRoot,
    tasks,
    verification,
    allResults,
    reviews,
    cleanupDeferredTaskIds,
    sendEvent,
  } = params

  const failedVerifyId = verification.failedTaskIds[0]
  const verifyTask = (failedVerifyId ? tasks.find(t => t.id === failedVerifyId) : undefined)
    ?? tasks.find(t => isVerificationTaskId(t.id))
  if (!verifyTask) return false

  const upstream = dependencyClosure(parseList(verifyTask.dependencies), tasks)
    .map(id => tasks.find(t => t.id === id))
    .filter((t): t is U14TaskRow => !!t && !isVerificationTaskId(t.id) && parseList(t.declaredFiles).length > 0)
  if (upstream.length === 0) return false

  const selection = selectVerificationResetTargets(
    verifyTask.result,
    upstream.map(t => ({
      id: t.id,
      description: t.description,
      declaredFiles: parseList(t.declaredFiles),
      dependencies: parseList(t.dependencies),
    })),
  )
  const selectedTasks = selection.targetIds
    .map(id => upstream.find(t => t.id === id))
    .filter((t): t is U14TaskRow => !!t)
  if (selectedTasks.length === 0) return false
  if (selectedTasks.some(t => t.status !== 'completed')) return false

  const decision = verification.decisions.find(d => d.taskId === verifyTask.id && d.status === 'fail' && !d.waiting)
    ?? verification.decisions.find(d => d.status === 'fail' && !d.waiting)
  const raw = (verifyTask.result || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => {
      const trimmed = line.trim()
      return !/^VERIFY_RESULT:\s*(PASS|FAIL)$/i.test(trimmed) && !/^VERIFY_TARGETS:/i.test(trimmed)
    })
    .join('\n')
    .trim()
  const noteBody = (raw || decision?.summary || '').slice(0, 1500) || '验证结果未通过'
  const note = `系统验证未通过：${noteBody}`
  const cascadedSet = new Set(selection.cascadedIds)

  for (const task of selectedTasks) {
    const retryCount = task.correctionCount ?? 0
    const specificReason = selection.reasonByTaskId[task.id]
    const taskNote = specificReason
      ? `系统验证未通过（定向修复：${specificReason}）。完整验证报告：${noteBody}`
      : cascadedSet.has(task.id)
        ? `上游失配任务（${selection.rootTargetIds.join('、')}）已定向重置，本任务需基于修复后的上游产出重新执行：${noteBody}`
        : note
    const correctionTrace = appendTrace(task.trace || '[]', {
      ts: new Date().toISOString(),
      event: 'correction',
      message: taskNote,
      attempt: retryCount + 1,
    })
    const inv = await invalidateCliSession({
      taskId: task.id,
      sessionId,
      agentId: task.assignedAgentId,
      expectedFrom: 'completed',
      taskData: {
        status: 'pending',
        correctionCount: retryCount + 1,
        trace: correctionTrace,
        workspacePath: null,
        result: null,
      },
    })
    if (!inv.applied) return false
    const cleanup = await destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot })
    let finalTaskTrace = correctionTrace
    if (!cleanup.ok) {
      finalTaskTrace = appendTrace(correctionTrace, {
        ts: new Date().toISOString(),
        event: 'cleanup',
        message: `cleanup_pending (${cleanup.attempts} 次尝试${cleanup.slotFreed ? '，已腾退旧槽位' : ''}): ${cleanup.error || '工作树句柄未释放'}`,
        cleanup: {
          status: 'cleanup_pending',
          attempts: cleanup.attempts,
          error: cleanup.error,
        },
      })
      await prisma.task.updateMany({
        where: { id: task.id, status: 'pending' },
        data: { trace: finalTaskTrace, workspacePath: cleanup.slotFreed ? null : (task.workspacePath ?? null) },
      })
      if (!cleanup.slotFreed) {
        cleanupDeferredTaskIds.add(task.id)
      }
    }
    allResults.delete(task.id)
    reviews.set(task.id, null)
    task.status = 'pending'
    task.correctionCount = retryCount + 1
    task.trace = finalTaskTrace
    task.cliSessionId = null
    task.result = null
    sendEvent({
      agentId: 'orchestrator',
      type: 'task_status',
      content: JSON.stringify({ taskId: task.id, status: 'pending', retryCount: retryCount + 1, reason: 'verification_failed' }),
    })
  }

  const preservedCount = upstream.length - selectedTasks.length
  const scopeSummary = preservedCount > 0
    ? `定向重置 ${selectedTasks.length}/${upstream.length} 个上游任务（strategy=${selection.strategy}，根因=${selection.rootTargetIds.join(',')}，级联=${selection.cascadedIds.join(',') || '无'}，保留=${preservedCount}）`
    : `重置全部 ${selectedTasks.length} 个上游任务（strategy=${selection.strategy}）`

  const verifyTrace = appendTrace(verifyTask.trace || '[]', {
    ts: new Date().toISOString(),
    event: 'correction',
    message: `系统验证将重跑（${scopeSummary}）：${note}`,
    attempt: (verifyTask.correctionCount ?? 0) + 1,
  })
  const verifyInv = await invalidateCliSession({
    taskId: verifyTask.id,
    sessionId,
    agentId: verifyTask.assignedAgentId,
    expectedFrom: ['completed', 'failed'],
    taskData: {
      status: 'pending',
      correctionCount: (verifyTask.correctionCount ?? 0) + 1,
      trace: verifyTrace,
      workspacePath: null,
      result: null,
    },
  })
  if (!verifyInv.applied) return false
  const verifyCleanup = await destroyTaskWorkspace({ sessionId, taskId: verifyTask.id, workspaceRoot })
  let finalVerifyTrace = verifyTrace
  if (!verifyCleanup.ok) {
    finalVerifyTrace = appendTrace(verifyTrace, {
      ts: new Date().toISOString(),
      event: 'cleanup',
      message: `cleanup_pending (${verifyCleanup.attempts} 次尝试${verifyCleanup.slotFreed ? '，已腾退旧槽位' : ''}): ${verifyCleanup.error || '工作树句柄未释放'}`,
      cleanup: {
        status: 'cleanup_pending',
        attempts: verifyCleanup.attempts,
        error: verifyCleanup.error,
      },
    })
    await prisma.task.updateMany({
      where: { id: verifyTask.id, status: 'pending' },
      data: { trace: finalVerifyTrace, workspacePath: verifyCleanup.slotFreed ? null : (verifyTask.workspacePath ?? null) },
    })
    if (!verifyCleanup.slotFreed) {
      cleanupDeferredTaskIds.add(verifyTask.id)
    }
  }
  verifyTask.status = 'pending'
  verifyTask.correctionCount = (verifyTask.correctionCount ?? 0) + 1
  verifyTask.trace = finalVerifyTrace
  verifyTask.cliSessionId = null
  verifyTask.result = null
  reviews.set(verifyTask.id, null)
  sendEvent({
    agentId: 'orchestrator',
    type: 'text',
    content: `系统验证未通过，${scopeSummary}`,
  })
  sendEvent({
    agentId: 'orchestrator',
    type: 'task_status',
    content: JSON.stringify({ taskId: verifyTask.id, status: 'pending', reason: 'verification_retry' }),
  })
  return true
}
