/**
 * U14 execution path (Phase 2.9 hardened):
 * - Tasks run in isolated git worktrees; shared projectDir is untouched before Accept.
 * - Pre-dispatch verifies TaskContract hash integrity and agent tool capabilities.
 * - Status order is strictly `pending -> in_progress -> reviewing -> completed`;
 *   only tasks passing Proof of Done + quality gates enter `completed`.
 * - All worktree teardowns go through `src/lib/u14/lifecycle.ts`; cleanup locks
 *   enter `cleanup_pending` instead of marking content tasks `failed`.
 */
import { join } from 'path'
import { prisma } from '@/lib/db'
import { executeTaskBatch, type PriorTaskMeta } from '@/lib/orchestrator'
import { enforceFileOverlap } from '@/lib/orchestrator/scheduler'
import { transitionPhase, MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import { invalidateCliSession } from '@/lib/services/cli-session'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '@/lib/services/review'
import { pickSensitive } from '@/lib/services/sensitive-paths'

import {
  ensureSessionWorkspace,
  createTaskWorktree,
  commitTaskChanges,
  getTaskDiff,
  quarantineUndeclared,
  copySensitiveEvidence,
  readMeta,
  writeMeta,
  git,
} from '@/lib/u14/workspace'
import {
  destroyTaskWorkspace,
  retryPendingWorkspaceCleanups,
} from '@/lib/u14/lifecycle'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { normalizePath, auditChangedFiles } from '@/lib/execution/audit'
import { appendTrace } from '@/lib/execution/trace'
import { buildReviewEvent, parseReviewState, type ReviewEvent } from '@/lib/u14/review'
import { runCompletionQualityGates } from '@/lib/execution/quality-gates'
import { enforceSystemVerification } from '@/lib/execution/verification-gate'
import {
  evaluateSystemVerification,
  isVerificationTaskId,
  selectVerificationResetTargets,
} from '@/lib/execution/verification'
import { buildTaskAttemptDescription } from '@/lib/execution/retry-input'
import {
  deriveTaskContractFromTask,
  extractContractTrace,
  loadTaskContract,
  verifyStoredTaskContract,
  type TaskContract,
} from '@/lib/contracts/task-contract'
import { validateTaskAssignment } from '@/lib/services/plan-compiler'
import { saveTaskProof, verifyTaskProof } from '@/lib/services/task-proof'

const MAX_ITERATIONS_FACTOR = MAX_CORRECTION_RETRIES + 1

export interface U14TaskRow {
  id: string
  description: string
  status: string
  dependencies: string | null
  declaredFiles: string | null
  assignedAgentId: string | null
  cliSessionId: string | null
  correctionCount: number
  trace: string | null
  result: string | null
  outputSchema: string | null
  workspacePath?: string | null
}

function parseList(raw: string | null | undefined): string[] {
  try {
    const value = JSON.parse(raw || '[]')
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

/** Parse `git diff` + untracked files into normalized relative paths. */
export function changedPaths(worktree: string, baseSha: string): string[] {
  const tracked = git(['-C', worktree, 'diff', '--name-only', '-z', '--no-renames', baseSha])
  const untracked = git(['-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z'])
  const paths: string[] = []
  for (const chunk of [tracked, untracked]) {
    for (const rawPath of chunk.split('\0')) {
      const raw = rawPath.replace(/^"|"$/g, '')
      const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '')
      if (normalized) paths.push(normalized)
    }
  }
  return paths
}

export function dependencyClosure(deps: string[], tasks: U14TaskRow[]): string[] {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const seen = new Set<string>()
  const queue = [...deps]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    for (const next of parseList(byId.get(id)?.dependencies || '[]')) {
      if (!seen.has(next)) queue.push(next)
    }
  }
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const ordered: string[] = []
  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return
    visiting.add(id)
    for (const dep of parseList(byId.get(id)?.dependencies || '[]')) {
      if (seen.has(dep)) visit(dep)
    }
    visiting.delete(id)
    visited.add(id)
    ordered.push(id)
  }
  for (const id of seen) visit(id)
  return ordered
}

/** Dependency commits are taken from each upstream task's review event. */
function dependencyCommits(deps: string[], tasks: U14TaskRow[]): Array<{ taskId: string; commitSha: string }> {
  const result: Array<{ taskId: string; commitSha: string }> = []
  for (const depId of dependencyClosure(deps, tasks)) {
    const dep = tasks.find(t => t.id === depId)
    if (!dep || dep.status !== 'completed') continue
    const review = parseReviewState(dep.trace, { hasWorkspace: true })
    if (review?.status === 'pending' && review.commitSha && review.commitSha !== review.baseSha) {
      result.push({ taskId: depId, commitSha: review.commitSha })
    }
  }
  return result
}

function reviewByTask(tasks: U14TaskRow[]): Map<string, ReviewEvent | null> {
  const map = new Map<string, ReviewEvent | null>()
  for (const t of tasks) map.set(t.id, parseReviewState(t.trace, { hasWorkspace: !!t.trace?.includes('review') }))
  return map
}

function resolveContractForTask(
  sessionId: string,
  task: U14TaskRow,
  workspaceRoot: string,
): { ok: true; contract: TaskContract } | { ok: false; reason: string } {
  const traceRef = extractContractTrace(task.trace)
  if (traceRef) {
    const verified = verifyStoredTaskContract(sessionId, task.id, traceRef.hash, workspaceRoot)
    if (!verified.ok) {
      return { ok: false, reason: `[${verified.code}] ${verified.reason}` }
    }
    return { ok: true, contract: verified.contract }
  }

  try {
    const stored = loadTaskContract(sessionId, task.id, workspaceRoot)
    if (stored) return { ok: true, contract: stored }
  } catch (err) {
    return { ok: false, reason: `任务契约读取失败：${err instanceof Error ? err.message : String(err)}` }
  }

  return {
    ok: true,
    contract: deriveTaskContractFromTask({
      id: task.id,
      description: task.description,
      declaredFiles: task.declaredFiles,
      outputSchema: task.outputSchema,
      maxCorrections: MAX_CORRECTION_RETRIES,
    }),
  }
}

export async function handleExecutionU14(
  _message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  _orchSessionId?: string,
  globalDeadline?: number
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

  const resetUpstreamForVerificationFailure = async (
    verification: ReturnType<typeof evaluateSystemVerification>,
  ): Promise<boolean> => {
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

  const MAX_VERIFICATION_ROUNDS = Math.max(1, MAX_CORRECTION_RETRIES)
  for (let verificationRound = 0; verificationRound < MAX_VERIFICATION_ROUNDS; verificationRound++) {
    iteration = 0
    while (iteration < maxIterations) {
      if (isSessionCancelled(sessionId)) { cancelled = true; break }
      if (Date.now() > deadline) {
        sendEvent({ agentId: 'orchestrator', type: 'error', content: '执行阶段超时，部分任务未完成' })
        break
      }
      iteration++

      // Retry any previously deferred cleanup_pending worktrees before picking ready tasks.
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

      // Phase 2.9 pre-dispatch gates: TaskContract hash integrity + capability matching.
      const ready: U14TaskRow[] = []
      const contractByTaskId = new Map<string, TaskContract>()
      for (const task of candidateReady) {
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
      const worktreeInfo = new Map<string, { path: string; baseSha: string; branch: string }>()
      try {
        for (const task of ready) {
          const info = await createTaskWorktree({
            sessionId,
            taskId: task.id,
            dependencies: dependencyCommits(parseList(task.dependencies), tasks),
            projectDir,
            workspaceRoot,
          })
          workDirByTaskId.set(task.id, info.path)
          worktreeInfo.set(task.id, info)
          await prisma.task.update({ where: { id: task.id }, data: { workspacePath: info.path } })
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

      let results: Awaited<ReturnType<typeof executeTaskBatch>>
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
        const batchScheduled = batchIds.map(id => {
          const t = tasks.find(x => x.id === id)!
          return {
            id: t.id,
            description: buildTaskAttemptDescription(t),
            assignedAgent: executionAgents.find(a => a.id === t.assignedAgentId)?.name || '',
            dependencies: parseList(t.dependencies),
            declaredFiles: parseList(t.declaredFiles),
            outputSchema: t.outputSchema ?? undefined,
            batch: 0,
            sessionId: t.cliSessionId || undefined,
          }
        })
        results = await executeTaskBatch(
          batchScheduled,
          executionAgents,
          (taskId, chunk) => sendEvent({ agentId: taskId, type: chunk.type, content: chunk.content, data: chunk.data }),
          sessionId,
          projectDir,
          allResults,
          allTaskMeta,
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

      // Per-task quarantine & sensitive boundary check before committing
      const sensitiveFailedIds = new Set<string>()
      for (const taskId of batchIds) {
        const task = tasks.find(t => t.id === taskId)!
        const info = worktreeInfo.get(taskId)!
        const ownDeclared = parseList(task.declaredFiles)
        const otherDeclared = tasks.filter(t => t.id !== taskId).flatMap(t => parseList(t.declaredFiles))
        const changed = changedPaths(info.path, info.baseSha)
        const undeclared = changed.filter(f => !ownDeclared.some(d => normalizePath(d) === normalizePath(f)))
        const sensitive = pickSensitive(undeclared)
        if (sensitive.length > 0) {
          copySensitiveEvidence({ sessionId, taskId, worktree: info.path, files: sensitive, workspaceRoot })
          await prisma.task.updateMany({
            where: { id: taskId, status: 'in_progress' },
            data: { status: 'failed', trace: appendTrace(task.trace || '[]', { ts: new Date().toISOString(), event: 'error', message: `[敏感路径越界] ${sensitive.join(', ')}` }) },
          })
          task.status = 'failed'
          sensitiveFailedIds.add(taskId)
          sendEvent({ agentId: 'orchestrator', type: 'text', content: `[敏感路径越界] ${taskId}: ${sensitive.join(', ')}` })
          continue
        }
        const undeclaredForQuarantine = [...undeclared]
        quarantineUndeclared(info.path, ownDeclared, otherDeclared, projectDir, join(workspaceRoot, sessionId, 'backups', 'undeclared', taskId), undeclaredForQuarantine)
      }

      // Commit -> transition to `reviewing` -> verify Proof of Done -> quality gates -> `completed`
      for (const taskId of batchIds) {
        if (sensitiveFailedIds.has(taskId)) continue
        const task = tasks.find(t => t.id === taskId)!
        const info = worktreeInfo.get(taskId)!
        const contract = contractByTaskId.get(taskId)!

        const outcome = results.results.get(taskId)
        if (!outcome || results.failedTaskIds.includes(taskId)) {
          const failReason = results.failedTaskReasons?.[taskId] || '任务未产生有效结果'
          const failTrace = appendTrace(task.trace || '[]', {
            ts: new Date().toISOString(),
            event: 'error',
            message: failReason,
          })
          await prisma.task.updateMany({
            where: { id: taskId, status: 'in_progress' },
            data: { status: 'failed', trace: failTrace },
          })
          task.status = 'failed'
          task.trace = failTrace
          sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'failed' }) })
          continue
        }

        const commitSha = await commitTaskChanges({ sessionId, taskId, workspaceRoot })
        const ownDeclared = parseList(task.declaredFiles)
        const diff = await getTaskDiff({ sessionId, taskId, baseSha: info.baseSha, commitSha, workspaceRoot })
        const audit = auditChangedFiles(diff.files, [{ declaredFiles: JSON.stringify(ownDeclared) }])
        if (audit.status !== 'pass') {
          await prisma.task.updateMany({ where: { id: taskId, status: 'in_progress' }, data: { status: 'failed' } })
          task.status = 'failed'
          sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'failed' }) })
          continue
        }

        // Phase 2.9: enter `reviewing` BEFORE running Proof of Done & quality gates.
        const enteredReviewing = await prisma.task.updateMany({
          where: { id: taskId, status: 'in_progress' },
          data: {
            status: 'reviewing',
            result: outcome.result,
            ...(outcome.sessionId ? { cliSessionId: outcome.sessionId } : {}),
          },
        })
        if (enteredReviewing.count !== 1) continue
        task.status = 'reviewing'
        task.result = outcome.result
        sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'reviewing' }) })

        const maxCorrections = Math.min(contract.budget.maxCorrections, MAX_CORRECTION_RETRIES)

        // Unified U14 correction callback (runs while task is in `reviewing`)
        const applyCorrection = async (correctionNote: string): Promise<void> => {
          const correctionMsg = `Orchestrator 纠偏：任务 "${task.description}" ${correctionNote}`
          await prisma.message.create({ data: { role: 'orchestrator', rawContent: correctionMsg, sessionId } })
          sendEvent({ agentId: 'orchestrator', type: 'text', content: correctionMsg })

          const retryCount = task.correctionCount ?? 0
          if (retryCount >= maxCorrections) {
            sendEvent({
              agentId: 'orchestrator',
              type: 'text',
              content: `任务 "${task.description}" 纠偏重试已达上限(${maxCorrections}次)`,
            })
            return
          }

          const correctionTrace = appendTrace(task.trace || '[]', {
            ts: new Date().toISOString(),
            event: 'correction',
            message: correctionNote,
            attempt: retryCount + 1,
          })

          const inv = await invalidateCliSession({
            taskId,
            sessionId,
            agentId: task.assignedAgentId,
            expectedFrom: ['reviewing', 'completed'],
            taskData: {
              status: 'pending',
              correctionCount: retryCount + 1,
              trace: correctionTrace,
              workspacePath: null,
            },
          })
          if (!inv.applied) {
            sendEvent({
              agentId: 'orchestrator',
              type: 'error',
              content: `任务 ${taskId} 纠偏退回被条件写拦下（状态已被其他写者转移），弃权`,
            })
            return
          }

          // Reap task processes + remove worktree via unified lifecycle manager.
          // If locked (`cleanup_pending`), NEVER mark the content task `failed`:
          // keep it `pending` with cleanup trace so subsequent rounds/retries recover cleanly.
          const cleanup = await destroyTaskWorkspace({ sessionId, taskId, workspaceRoot })
          let finalTrace = correctionTrace
          if (!cleanup.ok) {
            finalTrace = appendTrace(correctionTrace, {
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
              where: { id: taskId, status: 'pending' },
              data: { trace: finalTrace, workspacePath: cleanup.slotFreed ? null : info.path },
            })
            if (!cleanup.slotFreed) {
              cleanupDeferredTaskIds.add(taskId)
            }
            sendEvent({
              agentId: 'orchestrator',
              type: 'text',
              content: cleanup.slotFreed
                ? `任务 ${taskId} 旧工作树含受限残留已腾退至待清理队列（cleanup_pending），继续纠偏重试`
                : `任务 ${taskId} 旧工作树进入待清理队列（cleanup_pending），保留纠偏待执行状态`,
            })
          }

          allResults.delete(taskId)
          task.status = 'pending'
          task.correctionCount = retryCount + 1
          task.trace = finalTrace
          task.cliSessionId = null
          reviews.set(taskId, null)
          sendEvent({
            agentId: 'orchestrator',
            type: 'task_status',
            content: JSON.stringify({ taskId, status: 'pending', retryCount: retryCount + 1 }),
          })
        }

        // Gate 1: Hard Proof of Done verification
        const ownNormalized = new Set(ownDeclared.map(normalizePath))
        const attributed = diff.files.filter(f => ownNormalized.has(normalizePath(f)))
        const undeclaredInDiff = diff.files.filter(f => !ownNormalized.has(normalizePath(f)))

        const proof = await verifyTaskProof({
          contract,
          worktree: info.path,
          baseSha: info.baseSha,
          commitSha,
          result: outcome.result,
          changedFiles: diff.files,
          outputSchema: task.outputSchema,
          auditStatus: audit.status,
          undeclaredFiles: undeclaredInDiff,
        })
        const savedProof = saveTaskProof(sessionId, taskId, proof, workspaceRoot)
        const proofSummary = proof.ok
          ? `PASS (${proof.diffState}, deliverables=${proof.deliverables.length}, commands=${proof.commands.length})`
          : `FAIL: ${proof.failureReasons.join('；').slice(0, 300)}`
        const proofTrace = appendTrace(task.trace || '[]', {
          ts: new Date().toISOString(),
          event: 'proof',
          message: `${proofSummary} [sha256:${savedProof.hash.slice(0, 12)}]`,
          proof: {
            hash: savedProof.hash,
            ok: proof.ok,
            diffState: proof.diffState,
            path: savedProof.path,
            summary: proofSummary,
          },
        })
        await prisma.task.updateMany({
          where: { id: taskId, status: 'reviewing' },
          data: { trace: proofTrace },
        })
        task.trace = proofTrace

        if (!proof.ok) {
          if (proof.diffState === 'audit_unavailable') {
            await prisma.task.updateMany({
              where: { id: taskId, status: 'reviewing' },
              data: { status: 'pending' },
            })
            task.status = 'pending'
            sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'pending', reason: 'audit_unavailable' }) })
            continue
          }

          if ((task.correctionCount ?? 0) < maxCorrections) {
            await applyCorrection(proof.failureReasons.join('；'))
            if (task.status === 'pending') continue
          }

          // Proof failed and retries exhausted -> MUST become `failed`, never `completed`!
          const failNote = `Proof of Done 未通过：${proof.failureReasons.join('；')}`
          const failedTrace = appendTrace(task.trace || '[]', {
            ts: new Date().toISOString(),
            event: 'error',
            message: failNote,
          })
          await prisma.task.updateMany({
            where: { id: taskId, status: 'reviewing' },
            data: { status: 'failed', trace: failedTrace },
          })
          allResults.delete(taskId)
          task.status = 'failed'
          task.trace = failedTrace
          sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务 ${taskId} ${failNote}` })
          sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'failed' }) })
          continue
        }

        // Gate 2: Secondary quality gates (respecting Phase 2.9 schemaMode & proofVerified)
        await runCompletionQualityGates({
          taskId,
          taskDescription: task.description,
          result: outcome.result,
          outputSchema: task.outputSchema,
          declaredFiles: ownDeclared,
          attributed,
          batchUndeclared: undeclaredInDiff,
          changedFiles: diff.files,
          batchDeclared: ownDeclared,
          projectRoot: info.path,
          workspaceKind: 'worktree',
          sessionId,
          sendEvent,
          applyCorrection,
          taskForTrace: task,
          diffState: proof.diffState,
          allowNoChange: contract.acceptance.allowNoChange,
          schemaMode: contract.acceptance.schemaMode,
          proofVerified: true,
        })

        // If secondary gate triggered a correction reset, do not promote to completed.
        if (task.status !== 'reviewing') {
          continue
        }

        // All proofs & quality gates passed -> transition `reviewing` -> `completed`!
        const review = buildReviewEvent({
          baseSha: info.baseSha,
          commitSha,
          branch: info.branch,
          files: diff.files,
          declaredFiles: ownDeclared,
          undeclared: [],
          cleanedUndeclared: [],
        })
        const successTrace = appendTrace(task.trace || '[]', { ts: new Date().toISOString(), event: 'success' })
        const reviewTrace = appendTrace(successTrace, review)
        const updated = await prisma.task.updateMany({
          where: { id: taskId, status: 'reviewing' },
          data: {
            status: 'completed',
            correctionCount: 0,
            result: outcome.result,
            cliSessionId: outcome.sessionId || undefined,
            trace: reviewTrace,
          },
        })
        if (updated.count !== 1) continue
        allResults.set(taskId, outcome.result)
        task.status = 'completed'
        task.result = outcome.result
        task.trace = reviewTrace
        reviews.set(taskId, review)
        sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'completed' }) })
      }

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
      const reset = await resetUpstreamForVerificationFailure(evaluation)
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
