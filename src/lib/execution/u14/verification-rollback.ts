/**
 * Targeted cross-stack rollback orchestration for U14 execution.
 *
 * Handles both:
 * 1. `verify-*` system-verification failures (`resetUpstreamForVerificationFailure`)
 * 2. Non-verify downstream tasks blocked by upstream defects (`resetUpstreamForBlockedTask`)
 *
 * Resets only the mismatched upstream task subset (+ downstream closure), keeping
 * healthy upstream tasks untouched.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import * as cliSession from '@/lib/services/cli-session'
import type { SendEvent } from '@/lib/services/review'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { getWorkspacePaths } from '@/lib/u14/paths'
import { parseReviewState, withReviewStatus, type ReviewEvent } from '@/lib/u14/review'
import { MAX_CORRECTION_RETRIES } from '@/lib/contracts/state-machine-spec'
import { appendTrace } from '@/lib/contracts/task-trace'
import {
  isVerificationTaskId,
  type VerificationGateResult,
} from '@/lib/contracts/verification-spec'
import {
  selectCrossTaskBlockedResetTargets,
  selectVerificationResetTargets,
  type VerifyFailureTarget,
} from '@/lib/execution/verification'
import { clearStructuredTaskResult } from '@/lib/contracts/task-result-channel'
import { dependencyClosure, parseList, type U14TaskRow } from './graph-helpers'

export interface VerificationRollbackParams {
  sessionId: string
  workspaceRoot: string
  tasks: U14TaskRow[]
  verification: VerificationGateResult
  allResults: Map<string, string>
  reviews: Map<string, ReviewEvent | null>
  cleanupDeferredTaskIds: Set<string>
  clearTaskBaseSha?: (taskId: string) => void
  sendEvent: SendEvent
}

export interface BlockedTaskRollbackParams {
  sessionId: string
  workspaceRoot: string
  blockedTask: U14TaskRow
  blockedReasons: string[]
  result: string
  /** Optional authoritative targets submitted via MCP `submit_task_result`. */
  structuredTargets?: VerifyFailureTarget[]
  maxCorrections?: number
  tasks: U14TaskRow[]
  allResults: Map<string, string>
  reviews: Map<string, ReviewEvent | null>
  cleanupDeferredTaskIds: Set<string>
  clearTaskBaseSha?: (taskId: string) => void
  sendEvent: SendEvent
}

interface ResetSingleTaskInput {
  sessionId: string
  workspaceRoot: string
  task: U14TaskRow
  expectedFrom: 'completed' | 'reviewing' | Array<'completed' | 'failed' | 'reviewing' | 'in_progress' | 'pending'>
  note: string
  eventReason: string
  includeRetryCount?: boolean
  allResults: Map<string, string>
  reviews: Map<string, ReviewEvent | null>
  cleanupDeferredTaskIds: Set<string>
  clearTaskBaseSha?: (taskId: string) => void
  sendEvent: SendEvent
}

function isTaskReviewAccepted(task: U14TaskRow): boolean {
  return parseReviewState(task.trace, { hasWorkspace: !!task.workspacePath })?.status === 'accepted'
}

/**
 * Count prior upstream-rollback corrections in `trace` since the last explicit `redo`.
 * Because `task-review-stage` resets `correctionCount` to 0 on completion, relying solely
 * on `task.correctionCount` would allow a completed upstream task to bounce back infinitely.
 */
function countUpstreamRollbacksSinceRedo(trace: string | null | undefined): number {
  if (!trace) return 0
  try {
    const entries = JSON.parse(trace)
    if (!Array.isArray(entries)) return 0
    let count = 0
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const ev = (entry as { event?: unknown; message?: unknown }).event
      if (ev === 'redo') {
        count = 0
        continue
      }
      if (ev === 'correction') {
        const msg = String((entry as { message?: unknown }).message || '')
        if (msg.includes('上游缺陷阻塞') || msg.includes('报告上游阻塞') || msg.includes('阻塞反馈定向重置')) {
          count++
        }
      }
    }
    return count
  } catch {
    return 0
  }
}

interface PendingDbReset {
  input: ResetSingleTaskInput
  retryCount: number
  correctionTrace: string
  entry: cliSession.InvalidateCliSessionEntry
}

function prepareDbResetForRollback(input: ResetSingleTaskInput): PendingDbReset {
  const { sessionId, task, expectedFrom, note } = input
  const retryCount = task.correctionCount ?? 0
  const invalidatedTrace = withReviewStatus(task.trace || '[]', 'invalidated')
  const correctionTrace = appendTrace(invalidatedTrace, {
    ts: new Date().toISOString(),
    event: 'correction',
    message: note,
    attempt: retryCount + 1,
  })
  return {
    input,
    retryCount,
    correctionTrace,
    entry: {
      taskId: task.id,
      sessionId,
      agentId: task.assignedAgentId,
      expectedFrom,
      taskData: {
        status: 'pending',
        correctionCount: retryCount + 1,
        trace: correctionTrace,
        workspacePath: null,
        result: null,
      },
    },
  }
}

function resolveBatchInvalidator(): typeof cliSession.invalidateCliSessionsBatch | null {
  try {
    const fn = cliSession.invalidateCliSessionsBatch
    return typeof fn === 'function' ? fn : null
  } catch {
    return null
  }
}

async function applyBatchDbResetsForRollback(
  inputs: ResetSingleTaskInput[],
): Promise<PendingDbReset[] | null> {
  const prepared = inputs.map(prepareDbResetForRollback)
  const batchFn = resolveBatchInvalidator()
  if (batchFn) {
    const inv = await batchFn(prepared.map(p => p.entry))
    return inv.applied ? prepared : null
  }
  for (const item of prepared) {
    const inv = await cliSession.invalidateCliSession(item.entry)
    if (!inv.applied) return null
  }
  return prepared
}

async function finalizeWorktreeCleanupForRollback(reset: PendingDbReset): Promise<void> {
  const { input, retryCount, correctionTrace } = reset
  const {
    sessionId,
    workspaceRoot,
    task,
    eventReason,
    includeRetryCount = true,
    allResults,
    reviews,
    cleanupDeferredTaskIds,
    clearTaskBaseSha,
    sendEvent,
  } = input

  const alreadyCleanedNotApplicable =
    parseReviewState(task.trace, { hasWorkspace: !!task.workspacePath })?.status === 'not_applicable'
    && !task.workspacePath
    && !cleanupDeferredTaskIds.has(task.id)
    && !(() => {
      try {
        const p = getWorkspacePaths(sessionId, workspaceRoot)
        return p?.tasksDir ? existsSync(join(p.tasksDir, task.id)) : false
      } catch {
        return false
      }
    })()
  const cleanup = alreadyCleanedNotApplicable
    ? {
        ok: true,
        status: 'clean' as const,
        attempts: 0,
        slotFreed: true,
        error: undefined as string | undefined,
      }
    : await destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot })
  clearStructuredTaskResult(sessionId, task.id, workspaceRoot)
  clearTaskBaseSha?.(task.id)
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
  task.workspacePath = null
  task.result = null

  sendEvent({
    agentId: 'orchestrator',
    type: 'task_status',
    content: JSON.stringify(
      includeRetryCount
        ? { taskId: task.id, status: 'pending', retryCount: retryCount + 1, reason: eventReason }
        : { taskId: task.id, status: 'pending', reason: eventReason },
    ),
  })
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
    clearTaskBaseSha,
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
  // Never automatically reset a task that was already accepted into projectDir.
  if (selectedTasks.some(isTaskReviewAccepted)) return false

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

  const preservedCount = upstream.length - selectedTasks.length
  const scopeSummary = preservedCount > 0
    ? `定向重置 ${selectedTasks.length}/${upstream.length} 个上游任务（strategy=${selection.strategy}，根因=${selection.rootTargetIds.join(',')}，级联=${selection.cascadedIds.join(',') || '无'}，保留=${preservedCount}）`
    : `重置全部 ${selectedTasks.length} 个上游任务（strategy=${selection.strategy}）`

  const resetInputs: ResetSingleTaskInput[] = selectedTasks.map((task) => {
    const specificReason = selection.reasonByTaskId[task.id]
    const taskNote = specificReason
      ? `系统验证未通过（定向修复：${specificReason}）。完整验证报告：${noteBody}`
      : cascadedSet.has(task.id)
        ? `上游失配任务（${selection.rootTargetIds.join('、')}）已定向重置，本任务需基于修复后的上游产出重新执行：${noteBody}`
        : note
    return {
      sessionId,
      workspaceRoot,
      task,
      expectedFrom: 'completed',
      note: taskNote,
      eventReason: 'verification_failed',
      allResults,
      reviews,
      cleanupDeferredTaskIds,
      clearTaskBaseSha,
      sendEvent,
    }
  })
  resetInputs.push({
    sessionId,
    workspaceRoot,
    task: verifyTask,
    expectedFrom: ['completed', 'failed'],
    note: `系统验证将重跑（${scopeSummary}）：${note}`,
    eventReason: 'verification_retry',
    includeRetryCount: false,
    allResults,
    reviews,
    cleanupDeferredTaskIds,
    clearTaskBaseSha,
    sendEvent,
  })

  const dbResets = await applyBatchDbResetsForRollback(resetInputs)
  if (!dbResets) return false

  for (const reset of dbResets) {
    await finalizeWorktreeCleanupForRollback(reset)
  }

  sendEvent({
    agentId: 'orchestrator',
    type: 'text',
    content: `系统验证未通过，${scopeSummary}`,
  })
  return true
}

/**
 * Route cross-task `blocked_reason` reported by a non-verify downstream task
 * (e.g. a file-scoped or read-only E2E/README task) into targeted upstream
 * rollback instead of futile single-task self-retries.
 */
export async function resetUpstreamForBlockedTask(
  params: BlockedTaskRollbackParams,
): Promise<boolean> {
  const {
    sessionId,
    workspaceRoot,
    blockedTask,
    blockedReasons,
    result,
    structuredTargets,
    maxCorrections = MAX_CORRECTION_RETRIES,
    tasks,
    allResults,
    reviews,
    cleanupDeferredTaskIds,
    clearTaskBaseSha,
    sendEvent,
  } = params

  if (isVerificationTaskId(blockedTask.id) || blockedReasons.length === 0) return false
  if ((blockedTask.correctionCount ?? 0) >= maxCorrections) return false

  const upstream = dependencyClosure(parseList(blockedTask.dependencies), tasks)
    .map(id => tasks.find(t => t.id === id))
    .filter((t): t is U14TaskRow =>
      !!t
      && t.id !== blockedTask.id
      && !isVerificationTaskId(t.id)
      && t.status === 'completed'
      && parseList(t.declaredFiles).length > 0,
    )
  if (upstream.length === 0) return false

  const cascadeCandidates = tasks.filter(
    t =>
      t.id !== blockedTask.id
      && !isVerificationTaskId(t.id)
      && (t.status === 'completed' || t.status === 'in_progress' || (t.status === 'pending' && Boolean(t.workspacePath))),
  )

  const selection = selectCrossTaskBlockedResetTargets({
    blockedTaskId: blockedTask.id,
    blockedTaskDeclaredFiles: parseList(blockedTask.declaredFiles),
    result,
    blockedReasons,
    structuredTargets,
    upstreamTasks: upstream.map(t => ({
      id: t.id,
      description: t.description,
      declaredFiles: parseList(t.declaredFiles),
      dependencies: parseList(t.dependencies),
    })),
    cascadeCandidates: cascadeCandidates.map(t => ({
      id: t.id,
      description: t.description,
      declaredFiles: parseList(t.declaredFiles),
      dependencies: parseList(t.dependencies),
    })),
  })
  if (!selection || selection.targetIds.length === 0) return false

  const candidateById = new Map<string, U14TaskRow>()
  for (const t of [...upstream, ...cascadeCandidates]) candidateById.set(t.id, t)
  const selectedTasks = selection.targetIds
    .map(id => candidateById.get(id))
    .filter((t): t is U14TaskRow => !!t)
  if (selectedTasks.length === 0) return false
  const rootSet = new Set(selection.rootTargetIds)
  if (selectedTasks.some(isTaskReviewAccepted)) return false
  if (
    selectedTasks.some(t =>
      (rootSet.has(t.id) && t.status !== 'completed')
      || (!rootSet.has(t.id) && !['completed', 'in_progress', 'pending'].includes(t.status))
      || Math.max(t.correctionCount ?? 0, countUpstreamRollbacksSinceRedo(t.trace)) >= maxCorrections,
    )
  ) {
    return false
  }

  const blockedSummary = blockedReasons.join('；').slice(0, 1500)
  const cascadedSet = new Set(selection.cascadedIds)

  const upstreamResetCount = selectedTasks.filter(t => upstream.some(u => u.id === t.id)).length
  const preservedCount = Math.max(0, upstream.length - upstreamResetCount)
  const scopeSummary = `定向重置 ${selectedTasks.length} 个上游/级联任务（strategy=${selection.strategy}，根因=${selection.rootTargetIds.join(',')}，级联=${selection.cascadedIds.join(',') || '无'}，保留=${preservedCount}）`

  const resetInputs: ResetSingleTaskInput[] = selectedTasks.map((task) => {
    const specificReason = selection.reasonByTaskId[task.id]
    const taskNote = specificReason
      ? `下游任务 ${blockedTask.id} 因上游缺陷阻塞（定向修复：${specificReason}）。阻塞说明：${blockedSummary}`
      : cascadedSet.has(task.id)
        ? `上游缺陷任务（${selection.rootTargetIds.join('、')}）已因下游任务 ${blockedTask.id} 阻塞反馈定向重置，本任务需基于修复后的上游产出重新执行：${blockedSummary}`
        : `下游任务 ${blockedTask.id} 报告上游阻塞：${blockedSummary}`
    const expectedFrom: ResetSingleTaskInput['expectedFrom'] = rootSet.has(task.id)
      ? 'completed'
      : ['completed', 'in_progress', 'pending']
    return {
      sessionId,
      workspaceRoot,
      task,
      expectedFrom,
      note: taskNote,
      eventReason: 'blocked_upstream_rollback',
      allResults,
      reviews,
      cleanupDeferredTaskIds,
      clearTaskBaseSha,
      sendEvent,
    }
  })
  resetInputs.push({
    sessionId,
    workspaceRoot,
    task: blockedTask,
    expectedFrom: 'reviewing',
    note: `跨任务阻塞已路由至上游修复（${scopeSummary}），等待上游修复完成后重跑：${blockedSummary}`,
    eventReason: 'blocked_upstream_wait',
    allResults,
    reviews,
    cleanupDeferredTaskIds,
    clearTaskBaseSha,
    sendEvent,
  })

  const dbResets = await applyBatchDbResetsForRollback(resetInputs)
  if (!dbResets) return false

  for (const reset of dbResets) {
    await finalizeWorktreeCleanupForRollback(reset)
  }

  const notice = `任务 "${blockedTask.description}" 报告上游缺陷阻塞，${scopeSummary}`
  await prisma.message.create({ data: { role: 'orchestrator', rawContent: notice, sessionId } })
  sendEvent({
    agentId: 'orchestrator',
    type: 'text',
    content: notice,
  })
  return true
}
