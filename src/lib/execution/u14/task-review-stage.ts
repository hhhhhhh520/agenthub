/**
 * U14 single-batch boundary quarantine, `in_progress -> reviewing -> completed`
 * Proof of Done verification, secondary quality gates, and single-task correction retry.
 */
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import type { executeTaskBatch } from '@/lib/orchestrator'
import { invalidateCliSession } from '@/lib/services/cli-session'
import type { SendEvent } from '@/lib/services/review'
import { pickSensitive } from '@/lib/services/sensitive-paths'
import { saveTaskProof, verifyTaskProof } from '@/lib/services/task-proof'
import {
  commitTaskChanges,
  copySensitiveEvidence,
  getTaskDiff,
  quarantineUndeclared,
} from '@/lib/u14/workspace'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { buildReviewEvent, type ReviewEvent } from '@/lib/u14/review'
import { MAX_CORRECTION_RETRIES } from '@/lib/contracts/state-machine-spec'
import type { TaskContract } from '@/lib/contracts/task-contract'
import { appendTrace } from '@/lib/contracts/task-trace'
import { isVerificationTaskId } from '@/lib/contracts/verification-spec'
import { auditChangedFiles, normalizePath } from '@/lib/execution/audit'
import { runCompletionQualityGates } from '@/lib/execution/quality-gates'
import { changedPaths, parseList, type U14TaskRow } from './graph-helpers'
import { resetUpstreamForBlockedTask } from './verification-rollback'

export interface WorktreeBatchInfo {
  path: string
  baseSha: string
  branch: string
}

export interface BatchReviewStageParams {
  sessionId: string
  projectDir: string
  workspaceRoot: string
  batchIds: string[]
  tasks: U14TaskRow[]
  worktreeInfo: Map<string, WorktreeBatchInfo>
  contractByTaskId: Map<string, TaskContract>
  batchResults: Awaited<ReturnType<typeof executeTaskBatch>>
  allResults: Map<string, string>
  reviews: Map<string, ReviewEvent | null>
  cleanupDeferredTaskIds: Set<string>
  sendEvent: SendEvent
}

export async function processBatchReviewAndCompletion(
  params: BatchReviewStageParams,
): Promise<void> {
  const {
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
  } = params

  // 1. Per-task quarantine & sensitive boundary check before committing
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
    quarantineUndeclared(
      info.path,
      ownDeclared,
      otherDeclared,
      projectDir,
      join(workspaceRoot, sessionId, 'backups', 'undeclared', taskId),
      undeclaredForQuarantine,
    )
  }

  // 2. Commit -> `reviewing` -> verify Proof of Done -> quality gates -> `completed`
  for (const taskId of batchIds) {
    if (sensitiveFailedIds.has(taskId)) continue
    const task = tasks.find(t => t.id === taskId)!
    const info = worktreeInfo.get(taskId)!
    const contract = contractByTaskId.get(taskId)!

    const outcome = batchResults.results.get(taskId)
    if (!outcome || batchResults.failedTaskIds.includes(taskId)) {
      const failReason = batchResults.failedTaskReasons?.[taskId] || '任务未产生有效结果'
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

      if (proof.blockedReasons.length > 0 && !isVerificationTaskId(taskId)) {
        const routedUpstream = await resetUpstreamForBlockedTask({
          sessionId,
          workspaceRoot,
          blockedTask: task,
          blockedReasons: proof.blockedReasons,
          result: outcome.result,
          maxCorrections,
          tasks,
          allResults,
          reviews,
          cleanupDeferredTaskIds,
          sendEvent,
        })
        if (routedUpstream) {
          continue
        }
      }

      if ((task.correctionCount ?? 0) < maxCorrections) {
        await applyCorrection(proof.failureReasons.join('；'))
        if (task.status === 'pending') continue
      }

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

    if (task.status !== 'reviewing') {
      continue
    }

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
}
