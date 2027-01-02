/**
 * Extracted U14 execution loop helpers to keep `u14-pipeline.ts` concise (<800 lines):
 * - `reviveBlockedTasksU14`: wake up `blocked` downstream tasks once all dependencies complete
 * - `recoverTransientlyFailedTasksU14`: auto-recover transiently interrupted tasks with remaining budget
 * - `clearActiveBatchMeta`: safe best-effort clear of `meta.activeBatch`
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { invalidateCliSession } from '@/lib/services/cli-session'
import { MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import type { SendEvent } from '@/lib/services/review'
import { readMeta, writeMeta } from '@/lib/u14/workspace'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import type { ReviewEvent } from '@/lib/u14/review'
import { appendTrace } from '@/lib/contracts/task-trace'
import {
  buildTransientInterruptionNote,
  classifyTransientRuntimeFailure,
  lastTraceErrorMessage,
} from '@/lib/execution/transient-failure'
import {
  isReusableTaskWorktree,
  parseList,
  resolveContractForTask,
  type U14TaskRow,
} from './graph-helpers'

/** Clear `meta.activeBatch` without failing execution teardown. */
export function clearActiveBatchMeta(sessionId: string, workspaceRoot: string): void {
  try {
    const meta = readMeta(sessionId, workspaceRoot)
    if (meta.activeBatch !== null) {
      meta.activeBatch = null
      writeMeta(sessionId, meta, workspaceRoot)
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Wake up any `blocked` task whose upstream dependencies are now all `completed`
 * (mirrors legacy `pipeline.ts` revival loop so downstream tasks/verify-* never stay stuck).
 */
export async function reviveBlockedTasksU14(params: {
  sessionId: string
  tasks: U14TaskRow[]
  sendEvent: SendEvent
}): Promise<number> {
  const { sessionId, tasks, sendEvent } = params
  let revivedCount = 0
  for (const task of tasks) {
    if (task.status !== 'blocked') continue
    const deps = parseList(task.dependencies)
    if (deps.length === 0) continue
    const allDepsCompleted = deps.every(depId => tasks.find(t2 => t2.id === depId)?.status === 'completed')
    if (!allDepsCompleted) continue

    const res = await prisma.task.updateMany({
      where: { id: task.id, status: 'blocked' },
      data: { status: 'pending' },
    })
    if (res.count !== 1) continue
    // Best-effort clear stale CLI session on revived tasks (e.g. invalidated by crash recovery).
    if (typeof prisma.$transaction === 'function') {
      try {
        await invalidateCliSession({
          taskId: task.id,
          sessionId,
          agentId: task.assignedAgentId,
          expectedFrom: 'pending',
        })
      } catch { /* best effort */ }
    }
    task.status = 'pending'
    task.cliSessionId = null
    revivedCount += 1
    sendEvent({
      agentId: 'orchestrator',
      type: 'task_status',
      content: JSON.stringify({ taskId: task.id, status: 'pending', reason: 'upstream_recovered' }),
    })
  }
  return revivedCount
}

/**
 * Resume tasks that previously failed due to a transient runtime interruption
 * (ACP idle timeout / per-task timeout / ACP process exit). Never revives
 * sensitive-boundary, contract, capability, stop-loss, or exhausted tasks.
 */
export async function recoverTransientlyFailedTasksU14(params: {
  sessionId: string
  workspaceRoot: string
  deadline: number
  tasks: U14TaskRow[]
  cleanupDeferredTaskIds: Set<string>
  baseShaByTaskId: Map<string, string>
  reviews: Map<string, ReviewEvent | null>
  sendEvent: SendEvent
}): Promise<number> {
  const {
    sessionId,
    workspaceRoot,
    deadline,
    tasks,
    cleanupDeferredTaskIds,
    baseShaByTaskId,
    reviews,
    sendEvent,
  } = params
  if (Date.now() > deadline) return 0
  let recovered = 0
  for (const task of tasks) {
    if (task.status !== 'failed') continue
    if (cleanupDeferredTaskIds.has(task.id)) continue
    const depsReady = parseList(task.dependencies).every(dep => tasks.find(x => x.id === dep)?.status === 'completed')
    if (!depsReady) continue
    const reason = lastTraceErrorMessage(task.trace)
    const transient = classifyTransientRuntimeFailure(reason)
    if (!transient) continue
    const resolved = resolveContractForTask(sessionId, task, workspaceRoot)
    if (!resolved.ok) continue
    const maxCorrections = Math.min(resolved.contract.budget.maxCorrections, MAX_CORRECTION_RETRIES)
    const retryCount = task.correctionCount ?? 0
    if (retryCount >= maxCorrections) continue

    const expectedPath = join(getWorkspacePaths(sessionId, workspaceRoot).tasksDir, task.id)
    const rememberedBase = baseShaByTaskId.get(task.id)
    const canReuseWorktree = !!task.workspacePath
      && !!rememberedBase
      && existsSync(task.workspacePath)
      && samePath(task.workspacePath, expectedPath)
      && isReusableTaskWorktree(task.workspacePath, task.id, rememberedBase)
    const resumeMode: 'incremental' | 'reset' = canReuseWorktree ? 'incremental' : 'reset'
    const note = buildTransientInterruptionNote(reason, transient)
    const correctionTrace = appendTrace(task.trace || '[]', {
      ts: new Date().toISOString(),
      event: 'correction',
      message: note,
      attempt: retryCount + 1,
      mode: resumeMode,
      transientKind: transient.kind,
    })
    const resumed = await prisma.task.updateMany({
      where: { id: task.id, status: 'failed' },
      data: { status: 'pending', correctionCount: retryCount + 1, trace: correctionTrace },
    })
    if (resumed.count !== 1) continue
    task.status = 'pending'
    task.correctionCount = retryCount + 1
    task.trace = correctionTrace
    reviews.set(task.id, null)
    await prisma.message.create({
      data: {
        role: 'orchestrator',
        rawContent: `Orchestrator 纠偏（${resumeMode === 'incremental' ? '增量续跑' : '重建续跑'}）：任务 "${task.description}" ${note}`,
        sessionId,
      },
    })
    sendEvent({
      agentId: 'orchestrator',
      type: 'text',
      content: `任务 ${task.id} 上次因瞬时运行失败（${transient.label}）中断，已按${resumeMode === 'incremental' ? '增量续跑' : '重建续跑'}恢复为 pending（第 ${retryCount + 1} 次）`,
    })
    sendEvent({
      agentId: 'orchestrator',
      type: 'task_status',
      content: JSON.stringify({
        taskId: task.id,
        status: 'pending',
        retryCount: retryCount + 1,
        mode: resumeMode,
        reason: 'transient_runtime_failure',
        transientKind: transient.kind,
      }),
    })
    recovered++
  }
  return recovered
}
