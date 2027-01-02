/**
 * Event-driven concurrency pool for U14 task execution (P1-3).
 *
 * Replaces the legacy whole-batch lockstep barrier: up to `AGENTHUB_MAX_PARALLEL_TASKS`
 * independent ready tasks run concurrently via ACP, and as soon as ANY in-flight task
 * settles (`Promise.race`), it enters `reviewing` / Proof / incremental correction
 * immediately and frees its slot for newly ready downstream tasks or retries — while
 * slower siblings continue running undisturbed in their own isolated worktrees.
 *
 * Concurrency invariants preserved:
 * - Worktree creation, CAS claiming, and `processBatchReviewAndCompletion` run serially
 *   in the scheduler loop so shared `integration/.git` never hits lock races.
 * - `meta.activeBatch` and queue leases continuously mirror the exact live `activeTaskIds`.
 * - If a sibling's 2B blocked rollback resets an in-flight task to `pending`, its stale
 *   slot settlement is silently dropped rather than misclassified as `failed`.
 * - Cancellation drains all running slots and resets only unfinished (`in_progress`/`reviewing`)
 *   tasks, preserving any sibling that already reached `completed`.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { executeTaskBatch, type PriorTaskMeta } from '@/lib/orchestrator'
import { MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled, SessionCancelledError } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '@/lib/services/review'
import {
  createTaskWorktree,
  readMeta,
  writeMeta,
} from '@/lib/u14/workspace'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import * as u14Lifecycle from '@/lib/u14/lifecycle'
import type { ReviewEvent } from '@/lib/u14/review'
import { getMaxParallelTasks } from '@/lib/contracts/workspace-config'
import { checkSessionBudget, readSessionLedger } from '@/lib/contracts/run-ledger'
import { renewQueueLease } from '@/lib/contracts/execution-queue'
import {
  collectAndActivateSteerNotesForBatch,
  formatSteerNotesForPrompt,
} from '@/lib/contracts/session-steer'
import { appendTrace } from '@/lib/contracts/task-trace'
import type { TaskContract } from '@/lib/contracts/task-contract'
import { validateTaskAssignment } from '@/lib/contracts/agent-capabilities'
import { buildTaskAttemptDescription } from '@/lib/execution/retry-input'
import { extractUpstreamCodeSkeleton } from '@/lib/execution/code-skeleton'
import {
  clearActiveBatchMeta,
  recoverTransientlyFailedTasksU14,
  reviveBlockedTasksU14,
} from './pipeline-helpers'
import {
  dependencyCommits,
  dependencyCommitsFingerprint,
  isReusableTaskWorktree,
  parseList,
  resolveContractForTask,
  type U14TaskRow,
} from './graph-helpers'
import { processBatchReviewAndCompletion, type WorktreeBatchInfo } from './task-review-stage'

// Allow enough dispatches for normal retries + 2B cross-task blocked rollbacks
// (which reset upstream tasks within the same execution round).
const MAX_DISPATCHES_FACTOR = MAX_CORRECTION_RETRIES + 3

export interface ConcurrentRoundContext {
  sessionId: string
  runId: string
  projectDir: string
  workspaceRoot: string
  deadline: number
  executionAgents: Array<AgentConfig & { permissionMode: string }>
  getTasks: () => U14TaskRow[]
  refreshTasks: () => Promise<U14TaskRow[]>
  allResults: Map<string, string>
  allTaskMeta: Map<string, PriorTaskMeta>
  reviews: Map<string, ReviewEvent | null>
  cleanupDeferredTaskIds: Set<string>
  baseShaByTaskId: Map<string, string>
  depFingerprintByTaskId: Map<string, string>
  clearTaskBaseSha: (taskId: string) => void
  resetTasks: (ids: string[]) => Promise<void>
  sendEvent: SendEvent
}

export interface ConcurrentRoundOutcome {
  cancelled: boolean
  pausedByDeadline: boolean
  budgetExceededMsg: string | null
}

type SlotSettlement =
  | { taskId: string; kind: 'ok'; batchResults: Awaited<ReturnType<typeof executeTaskBatch>> }
  | { taskId: string; kind: 'cancelled' }
  | { taskId: string; kind: 'error'; err: unknown }

function safeIsTaskCleanupPending(sessionId: string, taskId: string, workspaceRoot: string): boolean {
  try {
    const fn = (u14Lifecycle as { isTaskCleanupPending?: (s: string, t: string, w?: string) => boolean }).isTaskCleanupPending
    return typeof fn === 'function' ? fn(sessionId, taskId, workspaceRoot) : false
  } catch {
    return false
  }
}

function syncActiveBatchMeta(sessionId: string, workspaceRoot: string, activeIds: ReadonlySet<string>): void {
  try {
    const meta = readMeta(sessionId, workspaceRoot)
    meta.activeBatch = activeIds.size > 0
      ? JSON.stringify({ acceptedSha: meta.acceptedSha, taskIds: [...activeIds] })
      : null
    writeMeta(sessionId, meta, workspaceRoot)
  } catch {
    // Best-effort crash recovery journal
  }
}

export async function runEventDrivenExecutionRound(
  ctx: ConcurrentRoundContext,
): Promise<ConcurrentRoundOutcome> {
  const {
    sessionId,
    runId,
    projectDir,
    workspaceRoot,
    deadline,
    executionAgents,
    getTasks,
    refreshTasks,
    allResults,
    allTaskMeta,
    reviews,
    cleanupDeferredTaskIds,
    baseShaByTaskId,
    depFingerprintByTaskId,
    clearTaskBaseSha,
    resetTasks,
    sendEvent,
  } = ctx

  const maxDispatches = Math.max(12, getTasks().length * MAX_DISPATCHES_FACTOR)
  const maxLoopTicks = Math.max(30, getTasks().length * (MAX_DISPATCHES_FACTOR + 4) + 12)
  const tasksDir = getWorkspacePaths(sessionId, workspaceRoot).tasksDir

  const inFlight = new Map<string, Promise<SlotSettlement>>()
  const activeTaskIds = new Set<string>()
  const worktreeInfo = new Map<string, WorktreeBatchInfo>()
  const contractByTaskId = new Map<string, TaskContract>()
  const heartbeats = new Map<string, NodeJS.Timeout>()

  let dispatchCount = 0
  let loopTicks = 0
  let cancelled = false
  let pausedByDeadline = false
  let budgetExceededMsg: string | null = null
  let stopLaunching = false

  const countCompleted = () => getTasks().filter(t => t.status === 'completed').length

  const renewLeaseBestEffort = () => {
    try {
      const curTasks = getTasks()
      renewQueueLease({
        sessionId,
        runId,
        activeBatchTaskIds: [...activeTaskIds],
        completedCount: countCompleted(),
        totalCount: curTasks.length,
        workspaceRoot,
      })
    } catch {
      // Best effort
    }
  }

  const stopHeartbeat = (taskId: string) => {
    const timer = heartbeats.get(taskId)
    if (timer) {
      clearInterval(timer)
      heartbeats.delete(taskId)
    }
  }

  const startHeartbeat = (taskId: string) => {
    stopHeartbeat(taskId)
    const timer = setInterval(async () => {
      try {
        await prisma.task.update({ where: { id: taskId }, data: { updatedAt: new Date() } })
      } catch {
        // Best effort
      }
    }, 60_000)
    heartbeats.set(taskId, timer)
  }

  const leaseTimer = setInterval(renewLeaseBestEffort, 30_000)

  try {
    while (loopTicks < maxLoopTicks) {
      loopTicks++
      if (isSessionCancelled(sessionId)) {
        cancelled = true
        break
      }

      if (cleanupDeferredTaskIds.size > 0) {
        try {
          const retried = await u14Lifecycle.retryPendingWorkspaceCleanups({ sessionId, workspaceRoot })
          for (const cleanedId of retried.cleaned) {
            // Only clear DB workspacePath for tasks that were genuinely deferred waiting
            // for cleanup — never wipe an active/completed `slotFreed: true` task's new worktree.
            if (!cleanupDeferredTaskIds.has(cleanedId)) continue
            cleanupDeferredTaskIds.delete(cleanedId)
            await prisma.task.updateMany({
              where: { id: cleanedId, status: 'pending' },
              data: { workspacePath: null },
            })
          }
        } catch {
          // Best-effort sweep
        }
      }

      let tasks = getTasks()
      await reviveBlockedTasksU14({ sessionId, tasks, sendEvent })

      const maxParallel = getMaxParallelTasks()
      const slotsAvailable = stopLaunching ? 0 : Math.max(0, maxParallel - inFlight.size)

      if (slotsAvailable > 0 && dispatchCount < maxDispatches) {
        const candidateReady = tasks.filter(t => {
          if (t.status !== 'pending') return false
          if (cleanupDeferredTaskIds.has(t.id)) return false
          if (inFlight.has(t.id)) return false
          return parseList(t.dependencies).every(dep => tasks.find(x => x.id === dep)?.status === 'completed')
        })

        if (candidateReady.length === 0) {
          if (inFlight.size === 0) {
            const recovered = await recoverTransientlyFailedTasksU14({
              sessionId,
              workspaceRoot,
              deadline,
              tasks,
              cleanupDeferredTaskIds,
              baseShaByTaskId,
              reviews,
              sendEvent,
            })
            if (recovered > 0) {
              tasks = await refreshTasks()
              continue
            }
            break
          }
        } else {
          if (Date.now() > deadline) {
            pausedByDeadline = true
            stopLaunching = true
            sendEvent({
              agentId: 'orchestrator',
              type: 'error',
              content: '执行阶段超时，部分任务未完成（已保留检查点，可发送「继续执行」续跑）',
            })
          } else {
            const budgetCheck = checkSessionBudget(readSessionLedger(sessionId, workspaceRoot))
            if (!budgetCheck.ok) {
              budgetExceededMsg = `会话预算熔断：${budgetCheck.exceededReasons.join('；')}。已停止派发新批次以防超额消耗。`
              stopLaunching = true
              await prisma.message.create({ data: { role: 'orchestrator', rawContent: budgetExceededMsg, sessionId } })
              sendEvent({ agentId: 'orchestrator', type: 'error', content: budgetExceededMsg })
            }
          }

          if (!stopLaunching) {
            const dispatchBudget = Math.min(slotsAvailable, maxDispatches - dispatchCount)
            const ready: U14TaskRow[] = []
            for (const task of candidateReady) {
              if (ready.length >= dispatchBudget) break
              const resolved = resolveContractForTask(sessionId, task, workspaceRoot)
              if (!resolved.ok) {
                const errMsg = `任务 ${task.id} 契约校验失败：${resolved.reason}`
                const failedTrace = appendTrace(task.trace || '[]', {
                  ts: new Date().toISOString(),
                  event: 'error',
                  message: errMsg,
                })
                await prisma.task.updateMany({
                  where: { id: task.id, status: 'pending' },
                  data: { status: 'failed', trace: failedTrace },
                })
                task.status = 'failed'
                task.trace = failedTrace
                sendEvent({ agentId: 'orchestrator', type: 'error', content: errMsg })
                sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: task.id, status: 'failed' }) })
                continue
              }

              const assignedAgent = executionAgents.find(a => a.id === task.assignedAgentId)
              if (assignedAgent) {
                const cap = validateTaskAssignment(resolved.contract, assignedAgent)
                if (!cap.ok) {
                  const errMsg = `任务 ${task.id} 能力校验拒绝派发：${cap.reason}`
                  const failedTrace = appendTrace(task.trace || '[]', {
                    ts: new Date().toISOString(),
                    event: 'error',
                    message: errMsg,
                  })
                  await prisma.task.updateMany({
                    where: { id: task.id, status: 'pending' },
                    data: { status: 'failed', trace: failedTrace },
                  })
                  task.status = 'failed'
                  task.trace = failedTrace
                  sendEvent({ agentId: 'orchestrator', type: 'error', content: errMsg })
                  sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: task.id, status: 'failed' }) })
                  continue
                }
              }

              contractByTaskId.set(task.id, resolved.contract)
              ready.push(task)
            }

            if (ready.length === 0) {
              if (inFlight.size === 0) {
                tasks = await refreshTasks()
                continue
              }
            } else {
              const readyWithWorktree: U14TaskRow[] = []
              for (const task of ready) {
                try {
                  const expectedPath = join(tasksDir, task.id)
                  const expectedBranch = `task/${task.id}`
                  const currentDeps = dependencyCommits(parseList(task.dependencies), tasks)
                  const currentDepFp = dependencyCommitsFingerprint(currentDeps)
                  const rememberedBase = baseShaByTaskId.get(task.id)
                  const rememberedDepFp = depFingerprintByTaskId.get(task.id)
                  const depsUnchanged = rememberedDepFp === undefined || rememberedDepFp === currentDepFp
                  const cleanupPending = safeIsTaskCleanupPending(sessionId, task.id, workspaceRoot)
                  const reusable = !cleanupPending
                    && !!task.workspacePath
                    && !!rememberedBase
                    && depsUnchanged
                    && existsSync(task.workspacePath)
                    && samePath(task.workspacePath, expectedPath)
                    && isReusableTaskWorktree(task.workspacePath, task.id, rememberedBase)
                  if (reusable) {
                    worktreeInfo.set(task.id, {
                      path: task.workspacePath!,
                      baseSha: rememberedBase!,
                      branch: expectedBranch,
                    })
                    readyWithWorktree.push(task)
                    continue
                  }
                  if (existsSync(expectedPath)) {
                    try {
                      await u14Lifecycle.destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot, retryDelaysMs: [] })
                    } catch {
                      // createTaskWorktree below fails closed if residual cannot be removed.
                    }
                  }
                  baseShaByTaskId.delete(task.id)
                  depFingerprintByTaskId.delete(task.id)
                  const info = await createTaskWorktree({
                    sessionId,
                    taskId: task.id,
                    dependencies: currentDeps,
                    projectDir,
                    workspaceRoot,
                  })
                  baseShaByTaskId.set(task.id, info.baseSha)
                  depFingerprintByTaskId.set(task.id, currentDepFp)
                  const metaWithBase = readMeta(sessionId, workspaceRoot)
                  metaWithBase.taskBaseShas = { ...(metaWithBase.taskBaseShas || {}), [task.id]: info.baseSha }
                  metaWithBase.taskDepFingerprints = { ...(metaWithBase.taskDepFingerprints || {}), [task.id]: currentDepFp }
                  writeMeta(sessionId, metaWithBase, workspaceRoot)
                  worktreeInfo.set(task.id, info)
                  await prisma.task.update({ where: { id: task.id }, data: { workspacePath: info.path } })
                  task.workspacePath = info.path
                  readyWithWorktree.push(task)
                } catch (err) {
                  const message = `隔离工作区创建失败：${err instanceof Error ? err.message : String(err)}`
                  sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务 ${task.id} ${message}` })
                  try {
                    await u14Lifecycle.destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot, retryDelaysMs: [] })
                  } catch { /* best-effort cleanup of failed creation residual */ }
                  clearTaskBaseSha(task.id)
                  const failedTrace = appendTrace(task.trace || '[]', {
                    ts: new Date().toISOString(),
                    event: 'error',
                    message,
                  })
                  await prisma.task.updateMany({
                    where: { id: task.id, status: 'pending' },
                    data: { status: 'failed', workspacePath: null, trace: failedTrace },
                  })
                  task.status = 'failed'
                  task.workspacePath = null
                  task.trace = failedTrace
                  sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: task.id, status: 'failed' }) })
                }
              }

              if (readyWithWorktree.length === 0) {
                if (inFlight.size === 0) {
                  tasks = await refreshTasks()
                  continue
                }
              } else {
                const newlyClaimed: U14TaskRow[] = []
                for (const task of readyWithWorktree) {
                  const startTrace = appendTrace(task.trace || '[]', {
                    ts: new Date().toISOString(),
                    event: 'start',
                    agent: executionAgents.find(a => a.id === task.assignedAgentId)?.name,
                  })
                  const claimed = await prisma.task.updateMany({
                    where: { id: task.id, status: 'pending' },
                    data: { status: 'in_progress', trace: startTrace },
                  })
                  if (claimed.count === 1) {
                    task.status = 'in_progress'
                    task.trace = startTrace
                    newlyClaimed.push(task)
                    activeTaskIds.add(task.id)
                    sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: task.id, status: 'in_progress' }) })
                  } else {
                    console.warn(`[u14-pipeline] task ${task.id} claim CAS miss (count=${claimed.count}); syncing status from DB`)
                    if (typeof prisma.task.findUnique === 'function') {
                      const latest = await prisma.task.findUnique({ where: { id: task.id }, select: { status: true } })
                      task.status = latest?.status ?? 'in_progress'
                    } else {
                      task.status = 'in_progress'
                    }
                  }
                }

                if (newlyClaimed.length === 0) {
                  syncActiveBatchMeta(sessionId, workspaceRoot, activeTaskIds)
                  if (inFlight.size === 0) continue
                } else {
                  syncActiveBatchMeta(sessionId, workspaceRoot, activeTaskIds)
                  renewLeaseBestEffort()

                  const newlyClaimedIds = newlyClaimed.map(t => t.id)
                  const steerBatch = collectAndActivateSteerNotesForBatch({
                    sessionId,
                    runId,
                    batchTaskIds: newlyClaimedIds,
                    workspaceRoot,
                  })
                  if (steerBatch.newlyActivated.length > 0) {
                    sendEvent({
                      agentId: 'orchestrator',
                      type: 'steer_applied',
                      content: JSON.stringify({ noteIds: steerBatch.newlyActivated.map(n => n.id), taskIds: newlyClaimedIds }),
                    })
                    sendEvent({
                      agentId: 'orchestrator',
                      type: 'status',
                      content: `已将 ${steerBatch.newlyActivated.length} 条运行中插话注入本批任务`,
                    })
                  }

                  for (const task of newlyClaimed) {
                    const wt = worktreeInfo.get(task.id)!
                    const taskMeta = new Map<string, PriorTaskMeta>(allTaskMeta)
                    for (const depId of parseList(task.dependencies)) {
                      const depTask = tasks.find(x => x.id === depId)
                      if (!depTask) continue
                      const depFiles = parseList(depTask.declaredFiles)
                      if (depFiles.length === 0) continue
                      const skeleton = extractUpstreamCodeSkeleton(wt.path, depFiles)
                      if (!skeleton) continue
                      const prev = taskMeta.get(depId) ?? {
                        description: depTask.description,
                        outputSchema: depTask.outputSchema ?? undefined,
                      }
                      taskMeta.set(depId, { ...prev, codeSkeleton: skeleton })
                    }

                    const scheduledTask = {
                      id: task.id,
                      description: buildTaskAttemptDescription(task),
                      assignedAgent: executionAgents.find(a => a.id === task.assignedAgentId)?.name || '',
                      dependencies: parseList(task.dependencies),
                      declaredFiles: parseList(task.declaredFiles),
                      allowedScopes: contractByTaskId.get(task.id)?.capabilities.allowedScopes,
                      outputSchema: task.outputSchema ?? undefined,
                      batch: 0,
                      sessionId: task.cliSessionId || undefined,
                      steerInstructions: formatSteerNotesForPrompt(steerBatch.notesByTaskId.get(task.id) ?? []),
                    }

                    const workDirMap = new Map<string, string>([[task.id, wt.path]])
                    const priorResultsSnapshot = new Map(allResults)
                    startHeartbeat(task.id)
                    dispatchCount++

                    const slotPromise: Promise<SlotSettlement> = executeTaskBatch(
                      [scheduledTask],
                      executionAgents,
                      (taskId, chunk) => sendEvent({ agentId: taskId, type: chunk.type, content: chunk.content, data: chunk.data }),
                      sessionId,
                      projectDir,
                      priorResultsSnapshot,
                      taskMeta,
                      workDirMap,
                    ).then(
                      batchResults => ({ taskId: task.id, kind: 'ok', batchResults }),
                      err => (err instanceof SessionCancelledError || isSessionCancelled(sessionId))
                        ? { taskId: task.id, kind: 'cancelled' }
                        : { taskId: task.id, kind: 'error', err },
                    )

                    inFlight.set(task.id, slotPromise)
                  }
                }
              }
            }
          }
        }
      }

      if (inFlight.size === 0) {
        if (!stopLaunching && dispatchCount >= maxDispatches) {
          const remainingPending = getTasks().filter(t => t.status === 'pending').length
          if (remainingPending > 0) {
            sendEvent({
              agentId: 'orchestrator',
              type: 'error',
              content: `本轮调度次数达到上限（${maxDispatches} 次），仍有 ${remainingPending} 个待执行任务未派发；请检查是否存在循环回退后重试。`,
            })
          }
        }
        break
      }

      // Event-driven wakeup: process whichever in-flight task finishes FIRST
      // so fast tasks enter reviewing/retry or unblock downstream immediately.
      const settled = await Promise.race(inFlight.values())
      inFlight.delete(settled.taskId)
      stopHeartbeat(settled.taskId)

      if (settled.kind === 'cancelled' || isSessionCancelled(sessionId)) {
        cancelled = true
        stopLaunching = true
        break
      }

      const currentTasks = getTasks()
      const currentRow = currentTasks.find(t => t.id === settled.taskId)
      if (!currentRow || currentRow.status !== 'in_progress') {
        // Task was already reset/invalidated while in-flight (e.g. sibling 2B blocked rollback).
        activeTaskIds.delete(settled.taskId)
        syncActiveBatchMeta(sessionId, workspaceRoot, activeTaskIds)
        continue
      }

      if (settled.kind === 'error') {
        const message = `任务批次执行失败：${settled.err instanceof Error ? settled.err.message : String(settled.err)}`
        sendEvent({ agentId: 'orchestrator', type: 'error', content: message })
        const failedTrace = appendTrace(currentRow.trace || '[]', {
          ts: new Date().toISOString(),
          event: 'error',
          message,
        })
        await prisma.task.updateMany({
          where: { id: settled.taskId, status: 'in_progress' },
          data: { status: 'failed', trace: failedTrace },
        })
        currentRow.status = 'failed'
        currentRow.trace = failedTrace
        sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: settled.taskId, status: 'failed' }) })
        activeTaskIds.delete(settled.taskId)
        syncActiveBatchMeta(sessionId, workspaceRoot, activeTaskIds)
        await refreshTasks()
        continue
      }

      try {
        await processBatchReviewAndCompletion({
          sessionId,
          runId,
          projectDir,
          workspaceRoot,
          batchIds: [settled.taskId],
          tasks: currentTasks,
          worktreeInfo,
          contractByTaskId,
          batchResults: settled.batchResults,
          allResults,
          reviews,
          cleanupDeferredTaskIds,
          clearTaskBaseSha,
          sendEvent,
        })
      } finally {
        // If session was cancelled mid-review, keep settled.taskId in activeTaskIds so
        // post-loop resetTasks([...activeTaskIds]) resets interrupted reviewing/in_progress rows.
        if (!isSessionCancelled(sessionId)) {
          activeTaskIds.delete(settled.taskId)
          syncActiveBatchMeta(sessionId, workspaceRoot, activeTaskIds)
        }
      }

      await refreshTasks()

      if (isSessionCancelled(sessionId)) {
        cancelled = true
        stopLaunching = true
        break
      }
    }

    // Drain any remaining in-flight slots cleanly (e.g. after cancellation or maxLoopTicks)
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight.values())
      inFlight.clear()
    }
    if (cancelled || isSessionCancelled(sessionId)) {
      cancelled = true
    }
    if (activeTaskIds.size > 0) {
      await resetTasks([...activeTaskIds])
      activeTaskIds.clear()
    }
  } finally {
    clearInterval(leaseTimer)
    for (const timer of heartbeats.values()) clearInterval(timer)
    heartbeats.clear()
    clearActiveBatchMeta(sessionId, workspaceRoot)
  }

  return { cancelled, pausedByDeadline, budgetExceededMsg }
}
