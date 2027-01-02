/**
 * U14 execution orchestrator (Phase 2.9–2.11 hardened, event-driven concurrency pool).
 *
 * Delegates focused responsibilities to `./u14/`:
 * - `graph-helpers.ts`: DAG closure, diff paths, review map, contract resolution
 * - `concurrent-pool.ts`: event-driven per-task dispatch & immediate completion wakeup (P1-3)
 * - `task-review-stage.ts`: quarantine, Proof of Done, lint/static review, incremental correction
 * - `verification-rollback.ts`: targeted cross-stack verification & 2B blocked rollback
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import type { PriorTaskMeta } from '@/lib/orchestrator'
import { enforceFileOverlap } from '@/lib/orchestrator/scheduler'
import { transitionPhase, MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '@/lib/services/review'
import {
  ensureSessionWorkspace,
  readMeta,
  writeMeta,
} from '@/lib/u14/workspace'
import { getWorkspacePaths } from '@/lib/u14/paths'
import { syncIntegrationWithProjectDir } from '@/lib/u14/workspace-sync'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { isDependencySatisfied, parseReviewState } from '@/lib/u14/review'
import {
  getExecutionDeadlineMs,
  getWorkspaceRoot,
} from '@/lib/contracts/workspace-config'
import {
  markQueueRunFinished,
  markQueueRunStarted,
  readQueueState,
  type QueueRunStatus,
} from '@/lib/contracts/execution-queue'
import { expirePendingSteerNotes } from '@/lib/contracts/session-steer'
import { evaluateSystemVerification, isVerificationTaskId } from '@/lib/contracts/verification-spec'
import { enforceSystemVerification } from '@/lib/execution/verification-gate'
import { notifySessionExecutionOutcome } from '@/lib/services/webhook-dispatch'
import { invalidateCliSession } from '@/lib/services/cli-session'
import { clearActiveBatchMeta } from './u14/pipeline-helpers'
import {
  changedPaths,
  dependencyClosure,
  parseList,
  reviewByTask,
  type U14TaskRow,
} from './u14/graph-helpers'
import { resetUpstreamForVerificationFailure } from './u14/verification-rollback'
import { runEventDrivenExecutionRound } from './u14/concurrent-pool'

export { changedPaths, dependencyClosure, type U14TaskRow }

export async function handleExecutionU14(
  _message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  _orchSessionId?: string,
  globalDeadline?: number,
): Promise<void> {
  let tasks = await prisma.task.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } }) as U14TaskRow[]
  if (tasks.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '没有待执行的任务' })
    return
  }
  if (isSessionCancelled(sessionId)) {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: '执行已停止' })
    sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
    return
  }

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  const projectDir = session?.projectDir?.trim()
  if (!projectDir) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '请先设置项目目录（可在聊天顶栏点击目录旁的编辑图标设置）' })
    return
  }
  const executionAgents = agents.map(a => ({
    ...a,
    permissionMode: session?.permissionMode || 'default',
  }))

  const workspaceRoot = getWorkspaceRoot()
  try {
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
  } catch (err) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: `隔离工作区不可用：${err instanceof Error ? err.message : String(err)}` })
    return
  }
  const initialMeta = readMeta(sessionId, workspaceRoot)
  if (initialMeta.operation) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '上一审查操作尚未恢复完成，请重启服务或先完成恢复再续跑' })
    return
  }

  // Multi-round reuse (P0-7): when starting a fresh round with no unaccepted
  // completed reviews or active batch, sweep any leftover worktrees of already-
  // settled tasks (e.g. legacy verify-* / not_applicable) and sync
  // integration/accepted with live projectDir so Round 2 sees manual edits /
  // branch switches without false ACCEPT_CONFLICT.
  const hasUnacceptedCompleted = tasks.some(
    t => t.status === 'completed'
      && !isDependencySatisfied(parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })),
  )
  if (!hasUnacceptedCompleted && !initialMeta.activeBatch && tasks.some(t => t.status === 'pending')) {
    const tasksDir = (() => {
      try { return getWorkspacePaths(sessionId, workspaceRoot)?.tasksDir ?? null } catch { return null }
    })()
    for (const t of tasks) {
      const rev = parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })
      const isSettled = rev?.status === 'accepted'
        || rev?.status === 'rejected'
        || rev?.status === 'rolled_back'
        || rev?.status === 'not_applicable'
        || (t.status === 'failed' && isVerificationTaskId(t.id))
      if (!isSettled) continue
      const dirExists = tasksDir ? existsSync(join(tasksDir, t.id)) : false
      if (!t.workspacePath && !dirExists) continue
      try {
        const cleanup = await destroyTaskWorkspace({ sessionId, taskId: t.id, workspaceRoot, retryDelaysMs: [100, 300] })
        if (cleanup.ok || cleanup.slotFreed) {
          await prisma.task.updateMany({ where: { id: t.id }, data: { workspacePath: null } })
          t.workspacePath = null
        }
      } catch { /* best effort before sync */ }
    }
    try {
      syncIntegrationWithProjectDir({ sessionId, projectDir, workspaceRoot })
    } catch (syncErr) {
      console.warn('[u14] 多轮工作区基线同步失败（沿用现有快照继续）:', syncErr instanceof Error ? syncErr.message : String(syncErr))
    }
  }

  // Multi-round overlap serialization (P0-8):
  // - Exclude failed/blocked historical tasks (never deadlock Round 2 on a rejected Round 1 task)
  // - Exclude already accepted/not_applicable completed tasks (already merged into integration/accepted)
  // - Keep unaccepted completed tasks as `fixedTaskIds` so new pending tasks serialize AFTER them,
  //   never mutating an earlier completed task's dependencies backwards.
  // - Strip dependencies outside `overlapCandidates` before `enforceFileOverlap` (topologicalSort)
  //   so Redo/Resume of tasks depending on already-accepted upstreams never crashes, then restore them.
  const fixedCompletedIds = new Set<string>()
  const overlapCandidates = tasks.filter(t => {
    if (t.status === 'failed' || t.status === 'blocked') return false
    if (t.status === 'completed') {
      const review = parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })
      if (isDependencySatisfied(review)) return false
      fixedCompletedIds.add(t.id)
    }
    return true
  })
  const candidateIds = new Set(overlapCandidates.map(t => t.id))
  const externalDepsByTaskId = new Map<string, string[]>()
  const scheduled = overlapCandidates.map(t => {
    const allDeps = parseList(t.dependencies)
    const externalDeps = allDeps.filter(dep => !candidateIds.has(dep))
    if (externalDeps.length > 0) externalDepsByTaskId.set(t.id, externalDeps)
    return {
      id: t.id,
      description: t.description,
      assignedAgent: agents.find(a => a.id === t.assignedAgentId)?.name || '',
      dependencies: allDeps.filter(dep => candidateIds.has(dep)),
      declaredFiles: parseList(t.declaredFiles),
      batch: 0,
    }
  })
  enforceFileOverlap(scheduled, { fixedTaskIds: fixedCompletedIds })
  for (const st of scheduled) {
    if (fixedCompletedIds.has(st.id)) continue
    const task = tasks.find(t => t.id === st.id)
    const externalDeps = externalDepsByTaskId.get(st.id) ?? []
    const mergedDeps = externalDeps.length > 0
      ? Array.from(new Set([...externalDeps, ...st.dependencies]))
      : st.dependencies
    const next = JSON.stringify(mergedDeps)
    if (task && task.dependencies !== next) {
      await prisma.task.update({ where: { id: task.id }, data: { dependencies: next } })
      task.dependencies = next
    }
  }

  const allResults = new Map<string, string>()
  const allTaskMeta = new Map<string, PriorTaskMeta>()
  for (const t of tasks) {
    allTaskMeta.set(t.id, { description: t.description, outputSchema: t.outputSchema ?? undefined })
    if (t.status === 'completed' && t.result) allResults.set(t.id, t.result)
  }

  const runId = randomUUID()
  const deadline = globalDeadline ?? Date.now() + getExecutionDeadlineMs()
  let cancelled = false
  let pausedByDeadline = false
  let budgetExceededMsg: string | null = null
  const reviews = reviewByTask(tasks)

  const countCompleted = () => tasks.filter(t => t.status === 'completed').length
  let priorQueueStatus: QueueRunStatus | undefined
  try {
    priorQueueStatus = readQueueState(sessionId, workspaceRoot)?.status
  } catch { /* best effort */ }
  let queueFinalized = false
  try {
    markQueueRunStarted({
      sessionId,
      runId,
      totalCount: tasks.length,
      completedCount: countCompleted(),
      workspaceRoot,
    })
  } catch { /* best effort durable checkpoint */ }
  const finalizeQueue = (status: Exclude<QueueRunStatus, 'running'>, lastError?: string) => {
    if (queueFinalized) return
    queueFinalized = true
    const completedCount = countCompleted()
    try {
      markQueueRunFinished({
        sessionId,
        runId,
        status,
        completedCount,
        totalCount: tasks.length,
        lastError,
        workspaceRoot,
      })
      if (status === 'completed') {
        expirePendingSteerNotes(sessionId, workspaceRoot)
      }
    } catch { /* best effort */ }
    const duplicateBudgetAlert = status === 'budget_exceeded' && priorQueueStatus === 'budget_exceeded'
    if (status !== 'cancelled' && status !== 'interrupted' && !duplicateBudgetAlert) {
      void notifySessionExecutionOutcome({
        sessionId,
        event: status,
        completedCount,
        totalCount: tasks.length,
        errorDetail: lastError,
        workspaceRoot,
      })
    }
  }

  const cleanupDeferredTaskIds = new Set<string>()
  for (const [id, rec] of Object.entries(initialMeta.taskCleanup || {})) {
    if (rec?.state === 'cleanup_pending' && !rec.slotFreed) {
      cleanupDeferredTaskIds.add(id)
    }
  }
  /** Original per-task baseline sha & dependency commit fingerprint for reused incremental worktrees. */
  const baseShaByTaskId = new Map<string, string>()
  const depFingerprintByTaskId = new Map<string, string>()
  for (const [id, sha] of Object.entries(initialMeta.taskBaseShas || {})) {
    if (typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha)) baseShaByTaskId.set(id, sha)
  }
  for (const [id, fp] of Object.entries(initialMeta.taskDepFingerprints || {})) {
    if (typeof fp === 'string') depFingerprintByTaskId.set(id, fp)
  }

  const clearTaskBaseSha = (taskId: string) => {
    baseShaByTaskId.delete(taskId)
    depFingerprintByTaskId.delete(taskId)
    try {
      const m = readMeta(sessionId, workspaceRoot)
      let changed = false
      if (m.taskBaseShas && Object.prototype.hasOwnProperty.call(m.taskBaseShas, taskId)) {
        delete m.taskBaseShas[taskId]
        changed = true
      }
      if (m.taskDepFingerprints && Object.prototype.hasOwnProperty.call(m.taskDepFingerprints, taskId)) {
        delete m.taskDepFingerprints[taskId]
        changed = true
      }
      if (changed) writeMeta(sessionId, m, workspaceRoot)
    } catch {
      // Best-effort cleanup; isReusableTaskWorktree still validates branch + commit.
    }
  }

  const refreshTasks = async () => {
    tasks = await prisma.task.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } }) as U14TaskRow[]
    for (const t of tasks) reviews.set(t.id, parseReviewState(t.trace, { hasWorkspace: !!t.trace?.includes('review') }))
    return tasks
  }

  const resetBatch = async (ids: string[]) => {
    const actuallyReset: string[] = []
    for (const id of ids) {
      // Only reset tasks that were still in_progress or reviewing; NEVER destroy
      // worktrees/branches of sibling tasks that already reached `completed` or `failed`.
      const res = await prisma.task.updateMany({
        where: { id, status: { in: ['in_progress', 'reviewing'] } },
        data: { status: 'pending', workspacePath: null },
      })
      if (res.count !== 1) continue
      actuallyReset.push(id)
      const row = tasks.find(t => t.id === id)
      if (row) {
        row.status = 'pending'
        row.workspacePath = null
        row.cliSessionId = null
      }
      if (typeof prisma.$transaction === 'function') {
        try {
          await invalidateCliSession({ taskId: id, sessionId, agentId: row?.assignedAgentId })
        } catch { /* best effort */ }
      }
      sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: id, status: 'pending' }) })
      try { await destroyTaskWorkspace({ sessionId, taskId: id, workspaceRoot }) } catch { /* best effort */ }
    }
    try {
      const meta = readMeta(sessionId, workspaceRoot)
      meta.activeBatch = null
      for (const id of actuallyReset) {
        baseShaByTaskId.delete(id)
        depFingerprintByTaskId.delete(id)
        if (meta.taskBaseShas) delete meta.taskBaseShas[id]
        if (meta.taskDepFingerprints) delete meta.taskDepFingerprints[id]
      }
      writeMeta(sessionId, meta, workspaceRoot)
    } catch { /* best effort */ }
  }

  const MAX_VERIFICATION_ROUNDS = Math.max(1, MAX_CORRECTION_RETRIES)
  let unexpectedError: unknown = null
  try {
    for (let verificationRound = 0; verificationRound < MAX_VERIFICATION_ROUNDS; verificationRound++) {
      const round = await runEventDrivenExecutionRound({
        sessionId,
        runId,
        projectDir,
        workspaceRoot,
        deadline,
        executionAgents,
        getTasks: () => tasks,
        refreshTasks,
        allResults,
        allTaskMeta,
        reviews,
        cleanupDeferredTaskIds,
        baseShaByTaskId,
        depFingerprintByTaskId,
        clearTaskBaseSha,
        resetTasks: resetBatch,
        sendEvent,
      })
      cancelled = round.cancelled
      pausedByDeadline = round.pausedByDeadline
      budgetExceededMsg = round.budgetExceededMsg

      if (cancelled) {
        finalizeQueue('cancelled')
        sendEvent({ agentId: 'orchestrator', type: 'text', content: '执行已停止。未完成任务可继续或 redo。' })
        sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
        return
      }
      if (budgetExceededMsg) {
        finalizeQueue('budget_exceeded', budgetExceededMsg)
        sendEvent({ agentId: 'orchestrator', type: 'done', content: budgetExceededMsg })
        return
      }

      const evaluation = evaluateSystemVerification(tasks)
      if (evaluation.status === 'waiting') {
        finalizeQueue(pausedByDeadline ? 'paused_deadline' : 'failed', pausedByDeadline ? '达到本轮执行时长上限，等待续跑' : undefined)
        sendEvent({
          agentId: 'orchestrator',
          type: 'text',
          content: '执行结束，系统验证尚未执行（等待上游任务完成）。可继续执行或重做失败任务。',
        })
        sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行结束' })
        return
      }
      if (!pausedByDeadline && evaluation.status === 'fail' && verificationRound < MAX_VERIFICATION_ROUNDS - 1) {
        const reset = await resetUpstreamForVerificationFailure({
          sessionId,
          workspaceRoot,
          tasks,
          verification: evaluation,
          allResults,
          reviews,
          cleanupDeferredTaskIds,
          clearTaskBaseSha,
          sendEvent,
        })
        if (reset) {
          await refreshTasks()
          continue
        }
      }

      const verification = await enforceSystemVerification({ sessionId, tasks, sendEvent })
      if (!verification.ok) {
        await refreshTasks()
        finalizeQueue('failed', '系统验证未通过')
        return
      }

      const allDone = tasks.every(t => t.status === 'completed')
      if (allDone) {
        const phase = await transitionPhase(sessionId, 'done')
        if (!phase.ok) {
          finalizeQueue('failed', phase.reason || '进入完成状态失败')
          sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务已结束，但进入完成状态失败：${phase.reason || '未知错误'}` })
          return
        }
        sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'done' })
      }
      if (allDone) {
        finalizeQueue('completed')
        sendEvent({ agentId: 'orchestrator', type: 'done', content: '所有任务已完成，请在任务卡中审查并接受改动' })
      } else {
        finalizeQueue(pausedByDeadline ? 'paused_deadline' : 'failed', pausedByDeadline ? '达到本轮执行时长上限，等待续跑' : undefined)
        sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行结束，部分任务未完成' })
      }
      return
    }
  } catch (err) {
    unexpectedError = err
    throw err
  } finally {
    clearActiveBatchMeta(sessionId, workspaceRoot)
    if (!queueFinalized) {
      const errMsg = unexpectedError instanceof Error ? unexpectedError.message : (unexpectedError ? String(unexpectedError) : '执行异常中止')
      finalizeQueue(isSessionCancelled(sessionId) ? 'cancelled' : 'failed', errMsg)
    }
  }
}
