/**
 * U14 single-batch boundary quarantine, `in_progress -> reviewing -> completed`
 * Proof of Done verification, secondary quality gates, and single-task correction retry.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { isSessionCancelled } from '@/lib/cancellation'
import type { executeTaskBatch } from '@/lib/orchestrator'
import { invalidateCliSession } from '@/lib/services/cli-session'
import type { SendEvent } from '@/lib/services/review'
import { pickSensitive } from '@/lib/services/sensitive-paths'
import { saveTaskProof, verifyTaskProof } from '@/lib/services/task-proof'
import {
  computePostFileLineCounts,
  runIndependentCodeReview,
} from '@/lib/services/independent-reviewer'
import {
  commitTaskChanges,
  copySensitiveEvidence,
  getTaskDiff,
  quarantineUndeclared,
} from '@/lib/u14/workspace'
import { getWorkspacePaths } from '@/lib/u14/paths'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { buildReviewEvent, type ReviewEvent } from '@/lib/u14/review'
import { MAX_CORRECTION_RETRIES } from '@/lib/contracts/state-machine-spec'
import type { TaskContract } from '@/lib/contracts/task-contract'
import {
  applyStructuredVerifyResultToText,
  clearStructuredTaskResult,
  loadStructuredTaskResult,
} from '@/lib/contracts/task-result-channel'
import {
  appendTaskAttempt,
  type TaskAttemptOutcome,
} from '@/lib/contracts/run-ledger'
import { appendProjectLesson } from '@/lib/contracts/project-memory'
import { appendTrace } from '@/lib/contracts/task-trace'
import { isVerificationTaskId } from '@/lib/contracts/verification-spec'
import { auditChangedFiles, normalizePath } from '@/lib/execution/audit'
import { isPathInAllowedScopes } from '@/lib/contracts/file-scopes'
import {
  computeProofFailureFingerprint,
  countConsecutiveSameProofFailures,
  countConsecutiveUnroutedBlocked,
  isExplicitOutOfScopeBlocker,
} from '@/lib/execution/proof-fingerprint'
import {
  buildTransientInterruptionNote,
  classifyTransientRuntimeFailure,
} from '@/lib/execution/transient-failure'
import { changedPaths, isReusableTaskWorktree, parseList, type U14TaskRow } from './graph-helpers'
import { resetUpstreamForBlockedTask } from './verification-rollback'

export interface WorktreeBatchInfo {
  path: string
  baseSha: string
  branch: string
}

export interface BatchReviewStageParams {
  sessionId: string
  runId?: string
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
  clearTaskBaseSha?: (taskId: string) => void
  sendEvent: SendEvent
}

export async function processBatchReviewAndCompletion(
  params: BatchReviewStageParams,
): Promise<void> {
  const {
    sessionId,
    runId = 'run-default',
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
  } = params

  const recordLedgerAttempt = (
    task: U14TaskRow,
    outcome: TaskAttemptOutcome,
    extra?: {
      resultChannel?: 'mcp' | 'text'
      proofOk?: boolean
      failureFingerprint?: string
      error?: string
    },
  ) => {
    try {
      const m = batchResults.taskMetrics?.[task.id]
      const nowIso = new Date().toISOString()
      appendTaskAttempt(
        {
          version: 1,
          attemptId: randomUUID(),
          runId,
          sessionId,
          taskId: task.id,
          taskDescription: task.description,
          agentName: m?.agentName || task.assignedAgentId || 'unknown',
          platform: m?.platform,
          model: m?.model,
          attemptNumber: (task.correctionCount ?? 0) + 1,
          startedAt: m?.startedAt || nowIso,
          finishedAt: m?.finishedAt || nowIso,
          durationMs: m?.durationMs ?? 0,
          outcome,
          ...(extra?.resultChannel ? { resultChannel: extra.resultChannel } : {}),
          ...(extra?.proofOk !== undefined ? { proofOk: extra.proofOk } : {}),
          ...(extra?.failureFingerprint ? { failureFingerprint: extra.failureFingerprint } : {}),
          ...(m?.usage ? { usage: m.usage } : {}),
          ...(extra?.error ? { error: extra.error } : {}),
        },
        workspaceRoot,
      )
    } catch {
      // Telemetry append is best-effort and must never interrupt task completion.
    }
  }

  // 1. Per-task quarantine & sensitive boundary check before committing
  const sensitiveFailedIds = new Set<string>()
  const markTaskStageError = async (taskId: string, task: U14TaskRow, stage: string, err: unknown) => {
    const msg = `${stage}异常：${err instanceof Error ? err.message : String(err)}`
    const failedTrace = appendTrace(task.trace || '[]', {
      ts: new Date().toISOString(),
      event: 'error',
      message: msg,
    })
    const res = await prisma.task.updateMany({
      where: { id: taskId, status: { in: ['in_progress', 'reviewing'] } },
      data: { status: 'failed', trace: failedTrace },
    })
    if (res.count !== 1) return
    task.status = 'failed'
    task.trace = failedTrace
    sensitiveFailedIds.add(taskId)
    recordLedgerAttempt(task, 'runtime_failed', { error: msg })
    sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务 ${taskId} ${msg}` })
    sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'failed' }) })
  }

  for (const taskId of batchIds) {
    if (isSessionCancelled(sessionId)) break
    const task = tasks.find(t => t.id === taskId)
    if (!task || task.status !== 'in_progress') continue
    const info = worktreeInfo.get(taskId)
    if (!info) continue
    try {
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
        recordLedgerAttempt(task, 'sensitive_violation', { error: `[敏感路径越界] ${sensitive.join(', ')}` })
        sendEvent({ agentId: 'orchestrator', type: 'text', content: `[敏感路径越界] ${taskId}: ${sensitive.join(', ')}` })
        continue
      }
      const allowedScopes = contractByTaskId.get(taskId)?.capabilities.allowedScopes
      const inScopeUndeclared = new Set(
        undeclared
          .filter(f => isPathInAllowedScopes(f, allowedScopes))
          .map(f => normalizePath(f)),
      )
      const undeclaredForQuarantine = undeclared.filter(f => !inScopeUndeclared.has(normalizePath(f)))
      const quarantineRoot = join(getWorkspacePaths(sessionId, workspaceRoot).backupsDir, 'undeclared', taskId)
      quarantineUndeclared(
        info.path,
        ownDeclared,
        otherDeclared,
        projectDir,
        quarantineRoot,
        undeclaredForQuarantine,
        undefined,
        info.baseSha,
      )
    } catch (err) {
      await markTaskStageError(taskId, task, '文件边界隔离', err)
    }
  }

  // 2. Commit -> `reviewing` -> verify Proof of Done -> quality gates -> `completed`
  for (const taskId of batchIds) {
    if (isSessionCancelled(sessionId)) break
    if (sensitiveFailedIds.has(taskId)) continue
    const task = tasks.find(t => t.id === taskId)
    // A sibling task's 2B blocked_reason rollback earlier in this loop may have already
    // reset/invalidated this task and removed its worktree; never misclassify it as failed.
    if (!task || task.status !== 'in_progress') continue
    const info = worktreeInfo.get(taskId)
    const contract = contractByTaskId.get(taskId)
    if (!info || !contract) continue
    const allowedScopes = contract.capabilities.allowedScopes

    try {

    const outcome = batchResults.results.get(taskId)
    if (!outcome || batchResults.failedTaskIds.includes(taskId)) {
      const failReason = batchResults.failedTaskReasons?.[taskId] || '任务未产生有效结果'
      recordLedgerAttempt(task, 'runtime_failed', { error: failReason })
      const transient = classifyTransientRuntimeFailure(failReason)
      const retryCount = task.correctionCount ?? 0
      const maxCorrections = Math.min(contract.budget.maxCorrections, MAX_CORRECTION_RETRIES)

      if (
        transient
        && retryCount < maxCorrections
        && existsSync(info.path)
        && isReusableTaskWorktree(info.path, taskId, info.baseSha)
      ) {
        // Runtime timeout/disconnect with budget left: keep the worktree (and any
        // partial code) intact, reset in_progress -> pending via conditional write,
        // and continue incrementally on the next loop iteration.
        const note = buildTransientInterruptionNote(failReason, transient)
        const correctionMsg = `Orchestrator 纠偏（增量续跑）：任务 "${task.description}" ${note}`
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: correctionMsg, sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'text', content: correctionMsg })
        const correctionTrace = appendTrace(task.trace || '[]', {
          ts: new Date().toISOString(),
          event: 'correction',
          message: note,
          attempt: retryCount + 1,
          mode: 'incremental',
          transientKind: transient.kind,
        })
        const resumed = await prisma.task.updateMany({
          where: { id: taskId, status: 'in_progress' },
          data: { status: 'pending', correctionCount: retryCount + 1, trace: correctionTrace },
        })
        if (resumed.count === 1) {
          allResults.delete(taskId)
          task.status = 'pending'
          task.correctionCount = retryCount + 1
          task.trace = correctionTrace
          reviews.set(taskId, null)
          sendEvent({
            agentId: 'orchestrator',
            type: 'task_status',
            content: JSON.stringify({
              taskId,
              status: 'pending',
              retryCount: retryCount + 1,
              mode: 'incremental',
              reason: 'transient_runtime_failure',
              transientKind: transient.kind,
            }),
          })
          continue
        }
      }

      const exhaustedNote = transient
        ? (retryCount >= maxCorrections
          ? `（瞬时运行失败，但纠偏次数已达上限 ${maxCorrections}，不再自动续跑）`
          : '（工作区不可用，未自动增量续跑）')
        : ''
      const failTrace = appendTrace(task.trace || '[]', {
        ts: new Date().toISOString(),
        event: 'error',
        message: `${failReason}${exhaustedNote}`,
        ...(transient ? { transientKind: transient.kind } : {}),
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

    const commitSha = await commitTaskChanges({ sessionId, taskId, baseSha: info.baseSha, workspaceRoot })
    const ownDeclared = parseList(task.declaredFiles)
    const diff = await getTaskDiff({ sessionId, taskId, baseSha: info.baseSha, commitSha, workspaceRoot })
    const audit = auditChangedFiles(diff.files, [{ declaredFiles: JSON.stringify(ownDeclared) }])
    if (audit.status !== 'pass') {
      await prisma.task.updateMany({ where: { id: taskId, status: 'in_progress' }, data: { status: 'failed' } })
      task.status = 'failed'
      recordLedgerAttempt(task, 'proof_failed', { error: `文件边界审计未通过 (${audit.status})` })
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

    /**
     * Correction callback.
     * - incremental: keep the task worktree + CLI session and only reset state to
     *   pending so the next attempt repairs on top of existing code.
     * - reset: invalidate CLI session + destroy worktree, then rebuild from accepted.
     * Returns true when the task was actually reset to pending; false when budget
     * was exhausted (task is explicitly failed) or a conditional write lost a race.
     */
    const applyCorrection = async (
      correctionNote: string,
      opts?: { mode?: 'incremental' | 'reset' },
    ): Promise<boolean> => {
      const mode = opts?.mode ?? 'incremental'
      const correctionMsg = `Orchestrator 纠偏（${mode === 'incremental' ? '增量修复' : '重建'}）：任务 "${task.description}" ${correctionNote}`
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: correctionMsg, sessionId } })
      sendEvent({ agentId: 'orchestrator', type: 'text', content: correctionMsg })

      const retryCount = task.correctionCount ?? 0
      if (retryCount >= maxCorrections) {
        sendEvent({
          agentId: 'orchestrator',
          type: 'text',
          content: `任务 "${task.description}" 纠偏重试已达上限(${maxCorrections}次)`,
        })
        // Never silently complete a task whose gate still demands correction.
        if (task.status === 'reviewing') {
          const limitNote = `纠偏重试已达上限(${maxCorrections}次)，任务停止并标记失败：${correctionNote}`
          const failedTrace = appendTrace(task.trace || '[]', {
            ts: new Date().toISOString(),
            event: 'error',
            message: limitNote,
          })
          const failed = await prisma.task.updateMany({
            where: { id: taskId, status: 'reviewing' },
            data: { status: 'failed', trace: failedTrace },
          })
          if (failed.count === 1) {
            allResults.delete(taskId)
            task.status = 'failed'
            task.trace = failedTrace
            sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务 ${taskId} ${limitNote}` })
            sendEvent({
              agentId: 'orchestrator',
              type: 'task_status',
              content: JSON.stringify({ taskId, status: 'failed', reason: 'max_corrections' }),
            })
          }
        }
        return false
      }

      const correctionTrace = appendTrace(task.trace || '[]', {
        ts: new Date().toISOString(),
        event: 'correction',
        message: correctionNote,
        attempt: retryCount + 1,
        mode,
      })

      if (mode === 'incremental') {
        const reset = await prisma.task.updateMany({
          where: { id: taskId, status: 'reviewing' },
          data: {
            status: 'pending',
            correctionCount: retryCount + 1,
            trace: correctionTrace,
          },
        })
        if (reset.count !== 1) {
          sendEvent({
            agentId: 'orchestrator',
            type: 'error',
            content: `任务 ${taskId} 增量纠偏退回被条件写拦下（状态已被其他写者转移），弃权`,
          })
          return false
        }
        allResults.delete(taskId)
        clearStructuredTaskResult(sessionId, taskId, workspaceRoot)
        task.status = 'pending'
        task.correctionCount = retryCount + 1
        task.trace = correctionTrace
        reviews.set(taskId, null)
        sendEvent({
          agentId: 'orchestrator',
          type: 'task_status',
          content: JSON.stringify({ taskId, status: 'pending', retryCount: retryCount + 1, mode: 'incremental' }),
        })
        return true
      }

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
        return false
      }

      const cleanup = await destroyTaskWorkspace({ sessionId, taskId, workspaceRoot })
      clearStructuredTaskResult(sessionId, taskId, workspaceRoot)
      clearTaskBaseSha?.(taskId)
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
      task.workspacePath = null
      reviews.set(taskId, null)
      sendEvent({
        agentId: 'orchestrator',
        type: 'task_status',
        content: JSON.stringify({ taskId, status: 'pending', retryCount: retryCount + 1, mode: 'reset' }),
      })
      return true
    }

    // Gate 1: Hard Proof of Done verification
    const ownNormalized = new Set(ownDeclared.map(normalizePath))
    const undeclaredInDiff = diff.files.filter(f => !ownNormalized.has(normalizePath(f)))
    const forbiddenInDiff = undeclaredInDiff.filter(f => !isPathInAllowedScopes(f, allowedScopes))
    const traceBeforeProof = task.trace || '[]'
    const structuredResult = loadStructuredTaskResult(sessionId, taskId, workspaceRoot)
    const sessionPaths = getWorkspacePaths(sessionId, workspaceRoot)
    const postFileLineCounts = diff.files.length > 0 && existsSync(sessionPaths.integration)
      ? computePostFileLineCounts(sessionPaths.integration, commitSha, diff.files)
      : undefined

    const proof = await verifyTaskProof({
      contract,
      worktree: info.path,
      baseSha: info.baseSha,
      commitSha,
      result: outcome.result,
      changedFiles: diff.files,
      outputSchema: task.outputSchema,
      auditStatus: audit.status,
      undeclaredFiles: forbiddenInDiff,
      structuredResult,
      diffText: diff.diff,
      postFileLineCounts,
      autoProjectLintGate: !isVerificationTaskId(taskId),
      sessionId,
    })
    if (isSessionCancelled(sessionId)) break
    const savedProof = saveTaskProof(sessionId, taskId, proof, workspaceRoot)
    const failureFingerprint = proof.ok
      ? null
      : computeProofFailureFingerprint({ ...proof, blockedTargets: structuredResult?.blockedTargets })
    const proofSummary = proof.ok
      ? `PASS (${proof.diffState}, deliverables=${proof.deliverables.length}, commands=${proof.commands.length})`
      : `FAIL: ${proof.failureReasons.join('；').slice(0, 300)}`
    const proofTrace = appendTrace(traceBeforeProof, {
      ts: new Date().toISOString(),
      event: 'proof',
      message: `${proofSummary} [sha256:${savedProof.hash.slice(0, 12)}]`,
      ...(failureFingerprint ? { fingerprint: failureFingerprint.fingerprint } : {}),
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
        recordLedgerAttempt(task, 'proof_failed', { proofOk: false, error: 'audit_unavailable' })
        sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'pending', reason: 'audit_unavailable' }) })
        continue
      }

      if (proof.blockedReasons.length > 0 && !isVerificationTaskId(taskId)) {
        const structuredTargets = structuredResult?.blockedTargets.map(t => ({
          taskId: t.taskId || '',
          ...(t.files && t.files.length > 0 ? { files: t.files } : {}),
          reason: t.reason,
        }))
        const routedUpstream = await resetUpstreamForBlockedTask({
          sessionId,
          workspaceRoot,
          blockedTask: task,
          blockedReasons: proof.blockedReasons,
          result: outcome.result,
          structuredTargets,
          maxCorrections,
          tasks,
          allResults,
          reviews,
          cleanupDeferredTaskIds,
          clearTaskBaseSha,
          sendEvent,
        })
        if (routedUpstream) {
          recordLedgerAttempt(task, 'blocked_upstream', {
            resultChannel: proof.resultChannel,
            proofOk: false,
            failureFingerprint: failureFingerprint?.fingerprint,
            error: proof.blockedReasons.join('；'),
          })
          continue
        }
      }

      const fpInfo = failureFingerprint!
      recordLedgerAttempt(task, 'proof_failed', {
        resultChannel: proof.resultChannel,
        proofOk: false,
        failureFingerprint: fpInfo.fingerprint,
        error: proof.failureReasons.join('；'),
      })
      const previousSameFingerprint = countConsecutiveSameProofFailures(traceBeforeProof, fpInfo.fingerprint)
      const repeatedSameCause = previousSameFingerprint >= 1
      const unroutedBlocked = proof.blockedReasons.length > 0 && !isVerificationTaskId(taskId)
      const unroutedExternalBlocker = unroutedBlocked
        && proof.audit === 'pass'
        && (
          isExplicitOutOfScopeBlocker({ blockedReasons: proof.blockedReasons, blockedTargets: structuredResult?.blockedTargets }, ownDeclared)
          || countConsecutiveUnroutedBlocked(traceBeforeProof) >= 1
        )
      const shouldStopLoss = repeatedSameCause || unroutedExternalBlocker

      if (!shouldStopLoss && (task.correctionCount ?? 0) < maxCorrections) {
        // Regular content/test/deliverable failures keep the worktree + CLI session
        // (incremental repair); audit violations/unknown diff reset the workspace.
        const correctionMode = proof.audit === 'pass' ? 'incremental' : 'reset'
        const applied = await applyCorrection(proof.failureReasons.join('；'), { mode: correctionMode })
        if (applied) continue
        // Conditional correction write lost a race (or budget was exhausted):
        // if the task is no longer `reviewing`, another writer owns it; otherwise
        // fall through to an explicit conditional failed write instead of silently
        // continuing/leaving it stuck in `reviewing`.
        if (task.status !== 'reviewing') continue
      }

      const classificationNote = unroutedExternalBlocker && !repeatedSameCause
        ? `；越界/外部阻塞快速止损（无法自动回滚上游），指纹 [${fpInfo.fingerprint}]，分类=越界/外部阻塞（${fpInfo.classification}）——请人工检查阻塞文件或调整任务边界后 redo`
        : repeatedSameCause
          ? `；同因止损：连续命中相同失败指纹 [${fpInfo.fingerprint}]，分类=${fpInfo.label}（${fpInfo.classification}）——${fpInfo.hint}`
          : `；失败指纹 [${fpInfo.fingerprint}]，分类=${fpInfo.label}（${fpInfo.classification}）`
      const failNote = `Proof of Done 未通过：${proof.failureReasons.join('；')}${classificationNote}`
      const failedTrace = appendTrace(task.trace || '[]', {
        ts: new Date().toISOString(),
        event: 'error',
        message: failNote,
        ...(shouldStopLoss ? { stopLoss: { fingerprint: fpInfo.fingerprint, classification: fpInfo.classification } } : {}),
      })
      const failedWrite = await prisma.task.updateMany({
        where: { id: taskId, status: 'reviewing' },
        data: { status: 'failed', trace: failedTrace },
      })
      if (failedWrite.count !== 1) continue
      allResults.delete(taskId)
      task.status = 'failed'
      task.trace = failedTrace
      if (isVerificationTaskId(taskId)) {
        try {
          const cleanup = await destroyTaskWorkspace({ sessionId, taskId, workspaceRoot, retryDelaysMs: [100, 300] })
          if (cleanup.ok || cleanup.slotFreed) {
            await prisma.task.updateMany({ where: { id: taskId }, data: { workspacePath: null } })
            task.workspacePath = null
          } else {
            cleanupDeferredTaskIds.add(taskId)
          }
        } catch {
          cleanupDeferredTaskIds.add(taskId)
        }
      }
      sendEvent({ agentId: 'orchestrator', type: 'error', content: `任务 ${taskId} ${failNote}` })
      const stopReason = unroutedExternalBlocker && !repeatedSameCause
        ? 'unrouted_external_blocker'
        : 'stop_loss_same_fingerprint'
      sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'failed', ...(shouldStopLoss ? { reason: stopReason, classification: fpInfo.classification } : {}) }) })
      continue
    }

    // Optional opt-in unattended read-only Reviewer pass (Phase 2.11 #2):
    // `AGENTHUB_AUTO_REVIEWER=on` reviews every changed code task; `auto` reviews
    // only when static diff audit flagged bloat/warnings. Default off (on-demand via Diff UI).
    const autoReviewerMode = process.env.AGENTHUB_AUTO_REVIEWER?.trim().toLowerCase()
    const shouldRunAutoReviewer = !isVerificationTaskId(taskId)
      && diff.files.length > 0
      && (autoReviewerMode === 'on' || (autoReviewerMode === 'auto' && proof.reviewAudit?.verdict === 'warn'))
    if (shouldRunAutoReviewer && proof.reviewAudit) {
      try {
        const aiReview = await runIndependentCodeReview({
          sessionId,
          taskId,
          taskDescription: task.description,
          files: diff.files,
          diff: diff.diff,
          staticReport: proof.reviewAudit,
          workDir: info.path,
          commitSha,
        })
        const refreshed = await prisma.task.findUnique({ where: { id: taskId }, select: { trace: true } })
        if (refreshed?.trace) task.trace = refreshed.trace
        if (aiReview.verdict === 'request_changes' && process.env.AGENTHUB_AUTO_REVIEWER_BLOCK === 'on') {
          const applied = await applyCorrection(`[独立只读审阅官] ${aiReview.summary}`, { mode: 'incremental' })
          if (applied || task.status !== 'reviewing') continue
        }
      } catch (reviewErr) {
        console.warn(`[u14] 任务 ${taskId} 自动只读审阅跳过:`, reviewErr instanceof Error ? reviewErr.message : String(reviewErr))
      }
      if (isSessionCancelled(sessionId)) break
    }

    const review = buildReviewEvent({
      baseSha: info.baseSha,
      commitSha,
      branch: info.branch,
      files: diff.files,
      declaredFiles: ownDeclared,
      undeclared: [],
      cleanedUndeclared: [],
      allowedScopes,
    })
    const successTrace = appendTrace(task.trace || '[]', { ts: new Date().toISOString(), event: 'success' })
    const reviewTrace = appendTrace(successTrace, review)
    const finalResultText = isVerificationTaskId(taskId)
      ? applyStructuredVerifyResultToText(outcome.result, structuredResult)
      : outcome.result
    const updated = await prisma.task.updateMany({
      where: { id: taskId, status: 'reviewing' },
      data: {
        status: 'completed',
        correctionCount: 0,
        result: finalResultText,
        cliSessionId: outcome.sessionId || undefined,
        trace: reviewTrace,
      },
    })
    if (updated.count !== 1) continue
    allResults.set(taskId, finalResultText)
    task.status = 'completed'
    task.result = finalResultText
    task.trace = reviewTrace
    reviews.set(taskId, review)
    recordLedgerAttempt(task, 'completed', {
      resultChannel: proof.resultChannel,
      proofOk: true,
    })
    // Stage B3: if this task previously failed Proof and just recovered, capture a
    // concise resolved lesson in workspace-scoped project memory for future sessions.
    try {
      const priorEntries = JSON.parse(traceBeforeProof || '[]')
      if (Array.isArray(priorEntries)) {
        const lastFailedProof = [...priorEntries]
          .reverse()
          .find(e => e && typeof e === 'object' && e.event === 'proof' && e.proof?.ok === false && typeof e.fingerprint === 'string')
        if (lastFailedProof) {
          appendProjectLesson({
            projectDir,
            sessionId,
            taskId,
            failureFingerprint: String(lastFailedProof.fingerprint),
            summary: `任务「${task.description.slice(0, 60)}」曾触发 ${String(lastFailedProof.message || lastFailedProof.fingerprint).slice(0, 180)}，经纠偏后已通过 Proof`,
            files: ownDeclared,
            workspaceRoot,
          })
        }
      }
    } catch {
      // Best-effort lesson recording
    }
    clearTaskBaseSha?.(taskId)
    // RAII lifecycle cleanup: `not_applicable` tasks (verify-* and 0-file tasks)
    // are never Accepted or Rejected, so release their ephemeral worktrees right away
    // to avoid permanent disk leaks and unblocking multi-round `workspace-sync.ts`.
    if (review.status === 'not_applicable') {
      try {
        const cleanup = await destroyTaskWorkspace({ sessionId, taskId, workspaceRoot, retryDelaysMs: [100, 300] })
        if (cleanup.ok || cleanup.slotFreed) {
          await prisma.task.updateMany({ where: { id: taskId }, data: { workspacePath: null } })
          task.workspacePath = null
        } else {
          cleanupDeferredTaskIds.add(taskId)
        }
      } catch {
        cleanupDeferredTaskIds.add(taskId)
      }
    }
    sendEvent({ agentId: 'orchestrator', type: 'task_status', content: JSON.stringify({ taskId, status: 'completed' }) })
    } catch (err) {
      if (isSessionCancelled(sessionId)) break
      await markTaskStageError(taskId, task, '任务提交与审查', err)
    }
  }
}
