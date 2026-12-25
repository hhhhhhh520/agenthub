/**
 * U14 execution orchestrator (Phase 2.9 hardened).
 *
 * Delegates focused responsibilities to `./u14/`:
 * - `graph-helpers.ts`: DAG closure, diff paths, review map, contract resolution
 * - `task-review-stage.ts`: quarantine, Proof of Done, secondary quality gates, correction retry
 * - `verification-rollback.ts`: targeted cross-stack verification failure rollback
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { executeTaskBatch, type PriorTaskMeta } from '@/lib/orchestrator'
import { enforceFileOverlap } from '@/lib/orchestrator/scheduler'
import { transitionPhase, MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '@/lib/services/review'
import {
  ensureSessionWorkspace,
  createTaskWorktree,
  readMeta,
  writeMeta,
} from '@/lib/u14/workspace'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import {
  destroyTaskWorkspace,
  retryPendingWorkspaceCleanups,
} from '@/lib/u14/lifecycle'
import { parseReviewState } from '@/lib/u14/review'
import { getMaxParallelTasks, getWorkspaceRoot } from '@/lib/contracts/workspace-config'
import { appendTrace } from '@/lib/contracts/task-trace'
import type { TaskContract } from '@/lib/contracts/task-contract'
import { validateTaskAssignment } from '@/lib/contracts/agent-capabilities'
import { evaluateSystemVerification } from '@/lib/contracts/verification-spec'
import { enforceSystemVerification } from '@/lib/execution/verification-gate'
import { buildTaskAttemptDescription } from '@/lib/execution/retry-input'
import { extractUpstreamCodeSkeleton } from '@/lib/execution/code-skeleton'
import {
  changedPaths,
  dependencyClosure,
  dependencyCommits,
  parseList,
  resolveContractForTask,
  reviewByTask,
  type U14TaskRow,
} from './u14/graph-helpers'
import { resetUpstreamForVerificationFailure } from './u14/verification-rollback'
import { processBatchReviewAndCompletion, type WorktreeBatchInfo } from './u14/task-review-stage'

export { changedPaths, dependencyClosure, type U14TaskRow }

const MAX_ITERATIONS_FACTOR = MAX_CORRECTION_RETRIES + 1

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
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '请先设置项目目录' })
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

  const scheduled = tasks.map(t => ({
    id: t.id,
    description: t.description,
    assignedAgent: agents.find(a => a.id === t.assignedAgentId)?.name || '',
    dependencies: parseList(t.dependencies),
    declaredFiles: parseList(t.declaredFiles),
    batch: 0,
  }))
  enforceFileOverlap(scheduled)
  for (const st of scheduled) {
    const task = tasks.find(t => t.id === st.id)
    const next = JSON.stringify(st.dependencies)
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

  const deadline = globalDeadline ?? Date.now() + 50 * 60 * 1000
  const maxIterations = tasks.length * MAX_ITERATIONS_FACTOR
  let iteration = 0
  let cancelled = false
  const reviews = reviewByTask(tasks)
  const cleanupDeferredTaskIds = new Set<string>()
  /** Original per-task baseline sha (dependency closure commit) for reused incremental worktrees. */
  const baseShaByTaskId = new Map<string, string>()

  const refreshTasks = async () => {
    tasks = await prisma.task.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } }) as U14TaskRow[]
    for (const t of tasks) reviews.set(t.id, parseReviewState(t.trace, { hasWorkspace: !!t.trace?.includes('review') }))
  }

  const resetBatch = async (ids: string[]) => {
    for (const id of ids) {
      await prisma.task.updateMany({
        where: { id, status: { in: ['in_progress', 'reviewing', 'failed'] } },
        data: { status: 'pending' },
      })
      sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: id, status: 'pending' }) })
      try { await destroyTaskWorkspace({ sessionId, taskId: id, workspaceRoot }) } catch { /* best effort */ }
    }
    const meta = readMeta(sessionId, workspaceRoot)
    meta.activeBatch = null
    writeMeta(sessionId, meta, workspaceRoot)
  }

  const MAX_VERIFICATION_ROUNDS = Math.max(1, MAX_CORRECTION_RETRIES)
  for (let verificationRound = 0; verificationRound < MAX_VERIFICATION_ROUNDS; verificationRound++) {
    iteration = 0
    while (iteration < maxIterations) {
      if (isSessionCancelled(sessionId)) { cancelled = true; break }
      iteration++

      try {
        const retried = await retryPendingWorkspaceCleanups({ sessionId, workspaceRoot })
        for (const cleanedId of retried.cleaned) {
          cleanupDeferredTaskIds.delete(cleanedId)
          await prisma.task.updateMany({ where: { id: cleanedId }, data: { workspacePath: null } })
        }
      } catch {
        // Best-effort sweep
      }

      const candidateReady = tasks.filter(t => {
        if (t.status !== 'pending') return false
        if (cleanupDeferredTaskIds.has(t.id)) return false
        return parseList(t.dependencies).every(dep => tasks.find(x => x.id === dep)?.status === 'completed')
      })
      if (candidateReady.length === 0) break
      if (Date.now() > deadline) {
        sendEvent({ agentId: 'orchestrator', type: 'error', content: '执行阶段超时，部分任务未完成' })
        break
      }

      // Phase 2.9 pre-dispatch gates: TaskContract hash integrity + capability matching,
      // capped by AGENTHUB_MAX_PARALLEL_TASKS so worktree + node_modules cloning never spikes unboundedly.
      const maxParallel = getMaxParallelTasks()
      const ready: U14TaskRow[] = []
      const contractByTaskId = new Map<string, TaskContract>()
      for (const task of candidateReady) {
        if (ready.length >= maxParallel) break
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
        await refreshTasks()
        continue
      }

      const meta = readMeta(sessionId, workspaceRoot)
      meta.activeBatch = JSON.stringify({ acceptedSha: meta.acceptedSha, taskIds: ready.map(t => t.id) })
      writeMeta(sessionId, meta, workspaceRoot)

      const workDirByTaskId = new Map<string, string>()
      const worktreeInfo = new Map<string, WorktreeBatchInfo>()
      try {
        const tasksDir = getWorkspacePaths(sessionId, workspaceRoot).tasksDir
        for (const task of ready) {
          const expectedPath = join(tasksDir, task.id)
          const rememberedBase = baseShaByTaskId.get(task.id)
          const reusable = !!task.workspacePath
            && !!rememberedBase
            && existsSync(task.workspacePath)
            && samePath(task.workspacePath, expectedPath)
          if (reusable) {
            // Incremental correction: keep the existing worktree (with previous code)
            // and continue repairing on the same branch; baseSha stays the original baseline.
            workDirByTaskId.set(task.id, task.workspacePath!)
            worktreeInfo.set(task.id, {
              path: task.workspacePath!,
              baseSha: rememberedBase!,
              branch: `task/${task.id}`,
            })
            continue
          }
          if (existsSync(expectedPath) && !rememberedBase) {
            // Stale/unknown worktree (e.g. after restart without reconcile): fail safe by removing it first.
            try {
              await destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot, retryDelaysMs: [] })
            } catch {
              // createTaskWorktree below fails closed if the residual cannot be removed.
            }
          }
          const info = await createTaskWorktree({
            sessionId,
            taskId: task.id,
            dependencies: dependencyCommits(parseList(task.dependencies), tasks),
            projectDir,
            workspaceRoot,
          })
          baseShaByTaskId.set(task.id, info.baseSha)
          workDirByTaskId.set(task.id, info.path)
          worktreeInfo.set(task.id, info)
          await prisma.task.update({ where: { id: task.id }, data: { workspacePath: info.path } })
          task.workspacePath = info.path
        }
      } catch (err) {
        const message = `隔离工作区创建失败：${err instanceof Error ? err.message : String(err)}`
        sendEvent({ agentId: 'orchestrator', type: 'error', content: message })
        for (const task of ready) {
          const failedTrace = appendTrace(task.trace || '[]', {
            ts: new Date().toISOString(),
            event: 'error',
            message,
          })
          await prisma.task.updateMany({
            where: { id: task.id, status: 'pending' },
            data: { status: 'failed', trace: failedTrace },
          })
          task.status = 'failed'
          task.trace = failedTrace
        }
        break
      }

      // Claim tasks: pending -> in_progress
      const batchIds: string[] = []
      for (const task of ready) {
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
          batchIds.push(task.id)
          sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: task.id, status: 'in_progress' }) })
        }
      }

      let batchResults: Awaited<ReturnType<typeof executeTaskBatch>>
      const heartbeats = new Map<string, NodeJS.Timeout>()
      for (const id of batchIds) {
        const heartbeat = setInterval(async () => {
          try {
            await prisma.task.update({ where: { id }, data: { updatedAt: new Date() } })
          } catch {
            // best effort
          }
        }, 60_000)
        heartbeats.set(id, heartbeat)
      }
      try {
        const batchTaskMeta = new Map<string, PriorTaskMeta>(allTaskMeta)
        for (const id of batchIds) {
          const t = tasks.find(x => x.id === id)
          const wtDir = workDirByTaskId.get(id)
          if (!t || !wtDir) continue
          for (const depId of parseList(t.dependencies)) {
            const depTask = tasks.find(x => x.id === depId)
            if (!depTask) continue
            const depFiles = parseList(depTask.declaredFiles)
            if (depFiles.length === 0) continue
            const skeleton = extractUpstreamCodeSkeleton(wtDir, depFiles)
            if (!skeleton) continue
            const prev = batchTaskMeta.get(depId) ?? {
              description: depTask.description,
              outputSchema: depTask.outputSchema ?? undefined,
            }
            batchTaskMeta.set(depId, { ...prev, codeSkeleton: skeleton })
          }
        }

        const batchScheduled = batchIds.map(id => {
          const t = tasks.find(x => x.id === id)!
          return {
            id: t.id,
            description: buildTaskAttemptDescription(t),
            assignedAgent: executionAgents.find(a => a.id === t.assignedAgentId)?.name || '',
            dependencies: parseList(t.dependencies),
            declaredFiles: parseList(t.declaredFiles),
            allowedScopes: contractByTaskId.get(t.id)?.capabilities.allowedScopes,
            outputSchema: t.outputSchema ?? undefined,
            batch: 0,
            sessionId: t.cliSessionId || undefined,
          }
        })
        batchResults = await executeTaskBatch(
          batchScheduled,
          executionAgents,
          (taskId, chunk) => sendEvent({ agentId: taskId, type: chunk.type, content: chunk.content, data: chunk.data }),
          sessionId,
          projectDir,
          allResults,
          batchTaskMeta,
          workDirByTaskId,
        )
      } catch (err) {
        const message = `任务批次执行失败：${err instanceof Error ? err.message : String(err)}`
        sendEvent({ agentId: 'orchestrator', type: 'error', content: message })
        for (const id of batchIds) {
          const t = tasks.find(x => x.id === id)
          const failedTrace = appendTrace(t?.trace || '[]', {
            ts: new Date().toISOString(),
            event: 'error',
            message,
          })
          await prisma.task.updateMany({
            where: { id, status: 'in_progress' },
            data: { status: 'failed', trace: failedTrace },
          })
          if (t) {
            t.status = 'failed'
            t.trace = failedTrace
          }
        }
        break
      } finally {
        for (const heartbeat of heartbeats.values()) clearInterval(heartbeat)
      }

      if (isSessionCancelled(sessionId)) {
        await resetBatch(batchIds)
        cancelled = true
        break
      }

      await processBatchReviewAndCompletion({
        sessionId,
        projectDir,
        workspaceRoot,
        batchIds,
        tasks,
        worktreeInfo,
        contractByTaskId,
        batchResults,
        allResults,
        reviews,
        cleanupDeferredTaskIds,
        sendEvent,
      })

      const currentMeta = readMeta(sessionId, workspaceRoot)
      currentMeta.activeBatch = null
      writeMeta(sessionId, currentMeta, workspaceRoot)
      await refreshTasks()

      if (cancelled || isSessionCancelled(sessionId)) {
        await resetBatch(batchIds)
        cancelled = true
        break
      }
    }

    if (cancelled) {
      sendEvent({ agentId: 'orchestrator', type: 'text', content: '执行已停止。未完成任务可继续或 redo。' })
      sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
      return
    }

    const evaluation = evaluateSystemVerification(tasks)
    if (evaluation.status === 'waiting') {
      sendEvent({
        agentId: 'orchestrator',
        type: 'text',
        content: '执行结束，系统验证尚未执行（等待上游任务完成）。可继续执行或重做失败任务。',
      })
      sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行结束' })
      return
    }
    if (evaluation.status === 'fail' && verificationRound < MAX_VERIFICATION_ROUNDS - 1) {
      const reset = await resetUpstreamForVerificationFailure({
        sessionId,
        workspaceRoot,
        tasks,
        verification: evaluation,
        allResults,
        reviews,
        cleanupDeferredTaskIds,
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
      return
    }

    const allDone = tasks.every(t => t.status === 'completed' || t.status === 'blocked')
    if (allDone) {
      const phase = await transitionPhase(sessionId, 'done')
      if (!phase.ok) {
        sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务已结束，但进入完成状态失败：${phase.reason || '未知错误'}` })
        return
      }
    }
    if (allDone) {
      sendEvent({ agentId: 'orchestrator', type: 'done', content: '所有任务已完成，请在任务卡中审查并接受改动' })
    } else {
      sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行结束，部分任务未完成' })
    }
    return
  }
}
