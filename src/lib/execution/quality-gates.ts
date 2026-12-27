import { prisma } from '@/lib/db'
import { executeSingleAgent, getOrchestratorAgent } from '@/lib/orchestrator'
import { buildMonitoringPrompt } from '@/lib/orchestrator/prompts'
import { TimeoutError } from '@/lib/orchestrator/timeout'
import { validateAgainstSchema, type SchemaValidationResult } from '@/lib/services/schema-validator'
import {
  structuredMonitorVerdict,
  describeSignal,
  isStructuredMonitorOn,
  type DiffAuditTriState,
  type MonitorSignal,
  type StructuredMonitorVerdict,
} from '@/lib/services/structured-monitor'
import {
  detectVerifyCommands,
  isPreflightVerifyOn,
  runVerifyCommands,
} from '@/lib/services/preflight-verify'
import type { SendEvent } from '@/lib/services/review'

import { appendTrace } from './trace'
import { isVerificationTaskId } from './verification'

/**
 * Post-completion quality gates, extracted from handleExecution without behavior change.
 * Each helper takes explicit inputs and owns exactly the side effects the original inline
 * block owned (DB writes, trace appends, SSE events, error swallowing). The pipeline keeps
 * full control over call order and gating conditions.
 */

/** A correction callback owned by the pipeline (it mutates task state / allResults / progress). */
export type ApplyCorrection = (note: string) => Promise<boolean | void>

/** Minimal in-memory task shape the gates read or mutate. */
export interface GateTask {
  trace?: string | null
  status?: string
}

// ── 1. outputSchema soft validation (contract v1 §1.2 a / 动作 5) ──────────────

export interface SchemaGateInput {
  result: string
  outputSchema: string | null | undefined
  sessionId: string
  sendEvent: SendEvent
}

/** Soft schema check: never fails the task, only persists + streams a warning. */
export async function checkSchemaGate(input: SchemaGateInput): Promise<SchemaValidationResult> {
  const schemaCheck = validateAgainstSchema(input.result, input.outputSchema)
  if (!schemaCheck.valid) {
    await prisma.message.create({ data: { role: 'orchestrator', rawContent: schemaCheck.message, sessionId: input.sessionId } })
    input.sendEvent({ agentId: 'orchestrator', type: 'text', content: schemaCheck.message })
  }
  return schemaCheck
}

// ── 2. Structured monitor signals (§3.4 S1/S2) ────────────────────────────────

export interface StructuredGateInput {
  /** Task's own declaredFiles (raw) — empty means S1 does not participate. */
  taskDeclaredFiles: string[]
  /** Batch changed files (batched diff). */
  changedFiles: string[]
  /** Batch declared union — used for S1 so other tasks' files are not misattributed. */
  batchDeclared: string[]
  schemaCheck: SchemaValidationResult
  /** Phase 2.9 tri-state diff classification. */
  diffState?: DiffAuditTriState
  /** Phase 2.9 contract allowNoChange flag. */
  allowNoChange?: boolean
  /** Phase 2.9 contract schemaMode flag (soft/none never escalate to correction). */
  schemaMode?: 'hard' | 'soft' | 'none'
}

/** Pure verdict wrapper: preserves the "task declared nothing -> skip S1" rule while honoring tri-state diff. */
export function evaluateStructuredMonitor(input: StructuredGateInput): StructuredMonitorVerdict {
  return structuredMonitorVerdict({
    declaredFiles: input.taskDeclaredFiles.length > 0 ? input.batchDeclared : [],
    changedFiles: input.changedFiles,
    schemaCheck: input.schemaCheck,
    diffState: input.diffState,
    allowNoChange: input.allowNoChange,
    schemaMode: input.schemaMode,
  })
}

export interface MonitorTraceInput {
  taskId: string
  /** successTrace (the value persisted by the reviewing/completed conditional write). */
  successTrace: string
  signals: MonitorSignal[]
  taskForTrace?: GateTask
}

/** Low-frequency monitor埋点: append trace, conditional write on active status (reviewing/completed), then sync memory. */
export async function recordMonitorSignals(input: MonitorTraceInput): Promise<void> {
  if (input.signals.length === 0) return

  const monitorTrace = appendTrace(input.successTrace, {
    ts: new Date().toISOString(),
    event: 'monitor',
    message: input.signals.map(describeSignal).join('；'),
  })
  const expectedStatus = input.taskForTrace?.status === 'reviewing' ? 'reviewing' : 'completed'
  // §3.2 B2 纪律：trace 追加仅当当前状态仍成立（他人已转移则弃权埋点）
  const traced = await prisma.task.updateMany({ where: { id: input.taskId, status: expectedStatus }, data: { trace: monitorTrace } })
  if (traced.count === 0) {
    console.warn(`[execution] 任务 ${input.taskId} monitor 埋点被条件写拦下（状态已被其他写者转移），弃权`)
  } else if (input.taskForTrace) {
    input.taskForTrace.trace = monitorTrace
  }
}

export interface StructuredCorrectionInput {
  taskId: string
  signals: MonitorSignal[]
  applyCorrection: ApplyCorrection
}

/** Structured verdict=correction branch: same error containment as the original inline try/catch. */
export async function applyStructuredCorrection(input: StructuredCorrectionInput): Promise<void> {
  try {
    await input.applyCorrection(input.signals.map(describeSignal).join('；'))
  } catch (err) {
    if (err instanceof TimeoutError) console.error('[TIMEOUT] structured monitoring', input.taskId)
    /* structured monitoring correction failed, continue */
  }
}

// ── 3. LLM review (降级第二道) ────────────────────────────────────────────────

export interface LlmReviewInput {
  taskId: string
  taskDescription: string
  result: string
  declaredFiles: string[]
  attributed: string[]
  batchUndeclared: string[]
  projectRoot: string
  workspaceKind?: 'project' | 'worktree'
  sessionId: string
  orchSessionId?: string
  applyCorrection: ApplyCorrection
}

/** 2-minute bounded LLM review; timeouts/errors are contained exactly as before. */
export async function runLlmReview(input: LlmReviewInput): Promise<void> {
  try {
    const monitoringPrompt = buildMonitoringPrompt(
      input.taskDescription,
      input.result,
      input.declaredFiles,
      { declared: input.attributed, undeclared: input.batchUndeclared },
      'batch',
      input.projectRoot,
      input.workspaceKind,
    )
    const orch = await getOrchestratorAgent()
    const MONITORING_TIMEOUT_MS = 2 * 60 * 1000
    const { result: reviewResult } = await Promise.race([
      executeSingleAgent(
        {
          name: 'Orchestrator',
          systemPrompt: '你是代码审查专家，负责检查 Agent 输出质量。返回 JSON 格式的审查结果。',
          platform: orch.platform,
          model: orch.model || undefined,
          baseUrl: orch.baseUrl || undefined,
          apiKey: orch.apiKey || undefined,
          sessionId: input.orchSessionId,
          workDir: input.projectRoot,
          permissionMode: 'auto',
          id: orch.id,
        },
        monitoringPrompt,
        '',
        () => {},
        input.sessionId,
        input.projectRoot,
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new TimeoutError(MONITORING_TIMEOUT_MS, 'monitoring')), MONITORING_TIMEOUT_MS)
      ),
    ])
    const cleaned = reviewResult.replace(/```json?\s*([\s\S]*?)```/, '$1').trim()
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/)
    if (jsonMatch) {
      const review = JSON.parse(jsonMatch[0])
      if (review.needsCorrection && review.correctionNote) {
        await input.applyCorrection(review.correctionNote)
      }
    }
  } catch (err) {
    if (err instanceof TimeoutError) console.error('[TIMEOUT] monitoring', input.taskId)
    /* monitoring failed, continue */
  }
}

// ── 4. Preflight verify commands (§3.4 S3) ────────────────────────────────────

export interface PreflightInput {
  taskId: string
  projectRoot: string
  taskForTrace: GateTask
}

/** Collect npm run outcomes into event:'preflight';采集失败不穿透 handleExecution。 */
export async function recordPreflightOutcome(input: PreflightInput): Promise<void> {
  try {
    const keys = await detectVerifyCommands(input.projectRoot)
    if (keys.length > 0) {
      const outcomes = await runVerifyCommands(input.projectRoot, keys)
      const pfTrace = appendTrace(input.taskForTrace.trace || '[]', {
        ts: new Date().toISOString(),
        event: 'preflight',
        message: outcomes.map(o => `npm run ${o.key} → ${o.status}${o.exitCode !== undefined ? ` (exit ${o.exitCode})` : ''} (${o.durationMs}ms)`).join('；'),
      })
      const expectedStatus = input.taskForTrace.status === 'reviewing' ? 'reviewing' : 'completed'
      const tracedPf = await prisma.task.updateMany({ where: { id: input.taskId, status: expectedStatus }, data: { trace: pfTrace } })
      if (tracedPf.count === 0) {
        console.warn(`[execution] 任务 ${input.taskId} preflight 埋点被条件写拦下（状态已被其他写者转移），弃权`)
      } else {
        input.taskForTrace.trace = pfTrace
      }
    }
  } catch (err) {
    console.warn(`[execution] 任务 ${input.taskId} preflight 采集失败（不穿透）: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ── 5. Completion gate sequence shared by U14 and legacy ─────────────────────

export interface CompletionQualityGateInput {
  taskId: string
  taskDescription: string
  result: string
  outputSchema?: string | null
  /** This task's declaredFiles. */
  declaredFiles: string[]
  /** Declared files that actually changed (legacy batch attribution). */
  attributed: string[]
  /** Batch-level undeclared files (legacy). U14 passes its own diff leftovers. */
  batchUndeclared: string[]
  /** Changed files used by S1 (legacy: batch diff; U14: task diff). */
  changedFiles: string[]
  /** Batch declared union used by S1 (legacy: batch union; U14: own declared). */
  batchDeclared: string[]
  /** Legacy: projectDir. U14: task worktree. */
  projectRoot: string
  sessionId: string
  orchSessionId?: string
  sendEvent: SendEvent
  applyCorrection: ApplyCorrection
  /** In-memory task row; trace/status are kept in sync by the gate helpers. */
  taskForTrace: GateTask
  /** Phase 2.9 tri-state diff classification. */
  diffState?: DiffAuditTriState
  /** Phase 2.9 contract allowNoChange flag. */
  allowNoChange?: boolean
  /** Phase 2.9 contract schemaMode (soft/none do not trigger S2 correction; none skips schema check). */
  schemaMode?: 'hard' | 'soft' | 'none'
  /**
   * True when Phase 2.9 `verifyTaskProof` has already verified deliverables,
   * diff state, blocked_reason, schema, and real acceptance command exit codes.
   * Avoids redundant 2-minute 500-char truncated LLM text reviews after proof pass.
   */
  proofVerified?: boolean
  /**
   * True when the task submitted a valid structured result via the dedicated MCP
   * `submit_task_result` channel. Skips legacy trailing-JSON text warnings so
   * clean MCP completions do not spam chat with stale `[schema 警告]` messages.
   */
  structuredResultVerified?: boolean
  /** Distinguishes legacy projectDir from U14 isolated worktree for monitoring prompt wording. */
  workspaceKind?: 'project' | 'worktree'
}

export interface CompletionQualityGateResult {
  schemaCheck: SchemaValidationResult
  structured: StructuredMonitorVerdict
}

/**
 * The exact gate order required by TODO-NEXT Phase 2.7.5:
 *   schema → structured monitor → structured correction / LLM review → preflight
 *
 * Both pipelines call this one function. They only differ in inputs
 * (projectRoot, changed-file scope) and in what `applyCorrection` does.
 */
export async function runCompletionQualityGates(
  input: CompletionQualityGateInput,
): Promise<CompletionQualityGateResult> {
  const schemaCheck: SchemaValidationResult = input.schemaMode === 'none' || input.structuredResultVerified
    ? { valid: true, status: input.structuredResultVerified ? 'ok' : 'no-schema', missingFields: [], message: '' }
    : await checkSchemaGate({
      result: input.result,
      outputSchema: input.outputSchema,
      sessionId: input.sessionId,
      sendEvent: input.sendEvent,
    })

  const structured = evaluateStructuredMonitor({
    taskDeclaredFiles: input.declaredFiles,
    changedFiles: input.changedFiles,
    batchDeclared: input.batchDeclared,
    schemaCheck,
    diffState: input.diffState,
    allowNoChange: input.allowNoChange,
    schemaMode: input.schemaMode,
  })

  await recordMonitorSignals({
    taskId: input.taskId,
    successTrace: input.taskForTrace.trace || '[]',
    signals: structured.signals,
    taskForTrace: input.taskForTrace,
  })

  if (isVerificationTaskId(input.taskId)) {
    // System verification is a read-only gate: its own result is evaluated by
    // enforceSystemVerification after the execution loop. Running correction /
    // LLM review on the verification report would only redo the read-only
    // check without fixing the code tasks it reported.
  } else if (structured.verdict === 'audit_unavailable') {
    // Audit unavailable is a measurement fault, not an agent content defect.
  } else if (isStructuredMonitorOn() && structured.verdict === 'correction') {
    await applyStructuredCorrection({
      taskId: input.taskId,
      signals: structured.signals,
      applyCorrection: input.applyCorrection,
    })
  } else if (!input.proofVerified) {
    await runLlmReview({
      taskId: input.taskId,
      taskDescription: input.taskDescription,
      result: input.result,
      declaredFiles: input.declaredFiles,
      attributed: input.attributed,
      batchUndeclared: input.batchUndeclared,
      projectRoot: input.projectRoot,
      workspaceKind: input.workspaceKind,
      sessionId: input.sessionId,
      orchSessionId: input.orchSessionId,
      applyCorrection: input.applyCorrection,
    })
  }

  // A correction resets the task to pending; preflight only samples an attempt
  // that survived the quality gates (completed in legacy, reviewing in U14).
  if (isPreflightVerifyOn() && (input.taskForTrace.status === 'completed' || input.taskForTrace.status === 'reviewing')) {
    await recordPreflightOutcome({
      taskId: input.taskId,
      projectRoot: input.projectRoot,
      taskForTrace: input.taskForTrace,
    })
  }

  return { schemaCheck, structured }
}
