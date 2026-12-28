/**
 * U14 execution orchestrator (Phase 2.9 hardened).
 *
 * Delegates focused responsibilities to `./u14/`:
 * - `graph-helpers.ts`: DAG closure, diff paths, review map, contract resolution
 * - `task-review-stage.ts`: quarantine, Proof of Done, secondary quality gates, correction retry
 * - `verification-rollback.ts`: targeted cross-stack verification failure rollback
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { executeTaskBatch, type PriorTaskMeta } from '@/lib/orchestrator'
import { enforceFileOverlap } from '@/lib/orchestrator/scheduler'
import { transitionPhase, MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled, SessionCancelledError } from '@/lib/cancellation'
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
import {
  getExecutionDeadlineMs,
  getMaxParallelTasks,
  getWorkspaceRoot,
} from '@/lib/contracts/workspace-config'
import {
  checkSessionBudget,
  readSessionLedger,
} from '@/lib/contracts/run-ledger'
import {
  markQueueRunFinished,
  markQueueRunStarted,
  renewQueueLease,
  type QueueRunStatus,
} from '@/lib/contracts/execution-queue'
import {
  collectAndActivateSteerNotesForBatch,
  expirePendingSteerNotes,
  formatSteerNotesForPrompt,
} from '@/lib/contracts/session-steer'
import { appendTrace } from '@/lib/contracts/task-trace'
import type { TaskContract } from '@/lib/contracts/task-contract'
import { validateTaskAssignment } from '@/lib/contracts/agent-capabilities'
import { evaluateSystemVerification } from '@/lib/contracts/verification-spec'
import { enforceSystemVerification } from '@/lib/execution/verification-gate'
import { notifySessionExecutionOutcome } from '@/lib/services/webhook-dispatch'
import { buildTaskAttemptDescription } from '@/lib/execution/retry-input'
import { extractUpstreamCodeSkeleton } from '@/lib/execution/code-skeleton'
import {
  buildTransientInterruptionNote,
  classifyTransientRuntimeFailure,
  lastTraceErrorMessage,
} from '@/lib/execution/transient-failure'
import {
  changedPaths,
  dependencyClosure,
  dependencyCommits,
  dependencyCommitsFingerprint,
  isReusableTaskWorktree,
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

  const runId = randomUUID()
  const deadline = globalDeadline ?? Date.now() + getExecutionDeadlineMs()
  const maxIterations = tasks.length * MAX_ITERATIONS_FACTOR
  let iteration = 0
  let cancelled = false
  let pausedByDeadline = false
  let budgetExceededMsg: string | null = null
  const reviews = reviewByTask(tasks)

  const countCompleted = () => tasks.filter(t => t.status === 'completed').length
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
      expirePendingSteerNotes(sessionId, workspaceRoot)
    } catch { /* best effort */ }
    if (status !== 'cancelled' && status !== 'interrupted') {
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
  }

  /**
   * Resume tasks that previously failed due to a transient runtime interruption
   * (ACP idle timeout / per-task timeout / ACP process exit). Never revives
   * sensitive-boundary, contract, capability, stop-loss, or exhausted tasks.
   */
  const recoverTransientlyFailedTasks = async (): Promise<number> => {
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
      if (candidateReady.length === 0) {
        const recovered = await recoverTransientlyFailedTasks()
        if (recovered > 0) {
          await refreshTasks()
          continue
        }
        break
      }
      if (Date.now() > deadline) {
        pausedByDeadline = true
        sendEvent({ agentId: 'orchestrator', type: 'error', content: '执行阶段超时，部分任务未完成（已保留检查点，可发送「继续执行」续跑）' })
        break
      }

      const budgetCheck = checkSessionBudget(readSessionLedger(sessionId, workspaceRoot))
      if (!budgetCheck.ok) {
        budgetExceededMsg = `会话预算熔断：${budgetCheck.exceededReasons.join('；')}。已停止派发新批次以防超额消耗。`
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: budgetExceededMsg, sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'error', content: budgetExceededMsg })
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

      const workDirByTaskId = new Map<string, string>()
      const worktreeInfo = new Map<string, WorktreeBatchInfo>()
      const readyWithWorktree: U14TaskRow[] = []
      const tasksDir = getWorkspacePaths(sessionId, workspaceRoot).tasksDir
      for (const task of ready) {
        try {
          const expectedPath = join(tasksDir, task.id)
          const expectedBranch = `task/${task.id}`
          const currentDeps = dependencyCommits(parseList(task.dependencies), tasks)
          const currentDepFp = dependencyCommitsFingerprint(currentDeps)
          const rememberedBase = baseShaByTaskId.get(task.id)
          const rememberedDepFp = depFingerprintByTaskId.get(task.id)
          const depsUnchanged = rememberedDepFp === undefined || rememberedDepFp === currentDepFp
          const reusable = !!task.workspacePath
            && !!rememberedBase
            && depsUnchanged
            && existsSync(task.workspacePath)
            && samePath(task.workspacePath, expectedPath)
            && isReusableTaskWorktree(task.workspacePath, task.id, rememberedBase)
          if (reusable) {
            // Incremental correction / resumed turn: keep the existing worktree (with previous code)
            // and continue repairing on the same branch; baseSha stays the original baseline.
            workDirByTaskId.set(task.id, task.workspacePath!)
            worktreeInfo.set(task.id, {
              path: task.workspacePath!,
              baseSha: rememberedBase!,
              branch: expectedBranch,
            })
            readyWithWorktree.push(task)
            continue
          }
          if (existsSync(expectedPath)) {
            // Stale/unknown or invalid worktree (wrong branch/baseSha, upstream dependency changed,
            // or restart without meta): fail safe by removing it before rebuilding from scratch.
            try {
              await destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot, retryDelaysMs: [] })
            } catch {
              // createTaskWorktree below fails closed if the residual cannot be removed.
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
          workDirByTaskId.set(task.id, info.path)
          worktreeInfo.set(task.id, info)
          await prisma.task.update({ where: { id: task.id }, data: { workspacePath: info.path } })
          task.workspacePath = info.path
          readyWithWorktree.push(task)
        } catch (err) {
          // Isolate worktree creation errors to this task alone so healthy sibling
          // tasks in the same batch are never collateral casualties, and clean up
          // any conflicted worktree/branch left behind.
          const message = `隔离工作区创建失败：${err instanceof Error ? err.message : String(err)}`
          sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务 ${task.id} ${message}` })
          try {
            await destroyTaskWorkspace({ sessionId, taskId: task.id, workspaceRoot, retryDelaysMs: [] })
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
        await refreshTasks()
        continue
      }

      const meta = readMeta(sessionId, workspaceRoot)
      meta.activeBatch = JSON.stringify({ acceptedSha: meta.acceptedSha, taskIds: readyWithWorktree.map(t => t.id) })
      writeMeta(sessionId, meta, workspaceRoot)

      // Claim tasks: pending -> in_progress
      const batchIds: string[] = []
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
          batchIds.push(task.id)
          sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId: task.id, status: 'in_progress' }) })
        }
      }

      let batchResults: Awaited<ReturnType<typeof executeTaskBatch>> | undefined
      try {
        renewQueueLease({
          sessionId,
          runId,
          activeBatchTaskIds: batchIds,
          completedCount: countCompleted(),
          totalCount: tasks.length,
          workspaceRoot,
        })
      } catch { /* best effort */ }
      const leaseTimer = setInterval(() => {
        try {
          renewQueueLease({
            sessionId,
            runId,
            activeBatchTaskIds: batchIds,
            completedCount: countCompleted(),
            totalCount: tasks.length,
            workspaceRoot,
          })
        } catch { /* best effort */ }
      }, 30_000)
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
      let batchExecFailed = false
      try {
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

          const steerBatch = collectAndActivateSteerNotesForBatch({ sessionId, runId, batchTaskIds: batchIds, workspaceRoot })
          if (steerBatch.newlyActivated.length > 0) {
            sendEvent({ agentId: 'orchestrator', type: 'steer_applied', content: JSON.stringify({ noteIds: steerBatch.newlyActivated.map(n => n.id), taskIds: batchIds }) })
            sendEvent({ agentId: 'orchestrator', type: 'status', content: `已将 ${steerBatch.newlyActivated.length} 条运行中插话注入本批任务` })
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
              steerInstructions: formatSteerNotesForPrompt(steerBatch.notesByTaskId.get(t.id) ?? []),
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
          if (err instanceof SessionCancelledError || isSessionCancelled(sessionId)) {
            await resetBatch(batchIds)
            cancelled = true
            batchExecFailed = true
          } else {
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
            try {
              const currentMeta = readMeta(sessionId, workspaceRoot)
              currentMeta.activeBatch = null
              writeMeta(sessionId, currentMeta, workspaceRoot)
            } catch { /* best effort */ }
            batchExecFailed = true
          }
        }

        if (!batchExecFailed && isSessionCancelled(sessionId)) {
          await resetBatch(batchIds)
          cancelled = true
          batchExecFailed = true
        }

        if (!batchExecFailed && batchResults) {
          try {
            await processBatchReviewAndCompletion({
              sessionId,
              runId,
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
              clearTaskBaseSha,
              sendEvent,
            })
          } finally {
            try {
              const currentMeta = readMeta(sessionId, workspaceRoot)
              currentMeta.activeBatch = null
              writeMeta(sessionId, currentMeta, workspaceRoot)
            } catch { /* best effort */ }
          }
        }
      } finally {
        clearInterval(leaseTimer)
        for (const heartbeat of heartbeats.values()) clearInterval(heartbeat)
      }

      if (batchExecFailed) break

      await refreshTasks()

      if (cancelled || isSessionCancelled(sessionId)) {
        await resetBatch(batchIds)
        cancelled = true
        break
      }
    }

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
    if (evaluation.status === 'fail' && verificationRound < MAX_VERIFICATION_ROUNDS - 1) {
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
}
