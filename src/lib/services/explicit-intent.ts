/**
 * Explicit user-intent entry points (Phase 2.10 P0 control-flow convergence).
 *
 * Pure deterministic classifiers live here so the state-machine decision point
 * (`confirm_requirements` / `confirm_execution` / `resume_execution`) shares one
 * entry instead of scattering regex patches and post-hoc guards.
 */
import type { Action, State } from '@/lib/contracts/state-machine-spec'
import { isExplicitPlanApproval } from './alignment/plan-protocol'

export type ExplicitIntent =
  | 'confirm_requirements'
  | 'confirm_execution'
  | 'resume_execution'
  | null

const EXPLICIT_RESUME_EXECUTION_RE = /^(?:继续执行|继续|继续跑|断点继续(?:执行)?|恢复执行|开始执行|按计划执行|执行剩余任务|执行任务|resume|continue|execute)[\s，。！!]*$/i
const EXPLICIT_CONFIRM_EXECUTION_RE = /^(?:确认(?:并)?(?:开始)?执行|确认开始|确认方案(?:并执行)?|确认无误|确认，?开始执行|同意(?:并)?(?:开始)?执行|批准(?:并)?(?:开始)?执行|approve|approved|confirm(?:\s+execution)?)[\s，。！!]*$/i
const EXPLICIT_CONFIRM_REQUIREMENTS_RE = /^(?:确认需求(?:[，,\s]*(?:拆解方案|开始拆解|请由架构师拆解(?:架构)?方案(?:与可执行任务计划)?))?|需求(?:确认|没问题|无误)(?:[，,\s]*(?:拆解方案|请拆解|开始拆解))?|确认[，,\s]*拆解方案|直接拆解方案)[\s，。！!]*$/i

export function isExplicitConfirmRequirementsIntent(message: string): boolean {
  const text = (message || '').trim()
  if (!text || /[？?]/.test(text)) return false
  return EXPLICIT_CONFIRM_REQUIREMENTS_RE.test(text)
}

export function isExplicitResumeExecutionIntent(message: string): boolean {
  return EXPLICIT_RESUME_EXECUTION_RE.test((message || '').trim())
}

export function isExplicitConfirmExecutionIntent(message: string): boolean {
  return EXPLICIT_CONFIRM_EXECUTION_RE.test((message || '').trim())
}

/** Single deterministic classification entry used by the decision point. */
export function classifyExplicitIntent(message: string): ExplicitIntent {
  if (!message) return null
  const text = message.trim()
  if (!text) return null
  if (isExplicitConfirmRequirementsIntent(text)) return 'confirm_requirements'
  if (isExplicitConfirmExecutionIntent(text)) return 'confirm_execution'
  if (isExplicitResumeExecutionIntent(text)) return 'resume_execution'
  return null
}

export interface ExplicitIntentContext {
  state: State
  pendingTasks: number
  /** Recoverable transiently-failed tasks eligible for incremental resume (e.g. after timeout). */
  recoverableFailedTasks?: number
  /** Whether the state machine permits `state + execute` (pure table check). */
  executeTransitionAllowed: boolean
  /** Whether the state machine permits `state + align_decompose` (pure table check). */
  decomposeTransitionAllowed?: boolean
  /** Optional raw user message used to keep `align_arch`/`align_qa` aligned with `isExplicitPlanApproval`. */
  message?: string
}

/**
 * Deterministic action table for explicit user commands & UI action buttons.
 * Runs BEFORE `getOrchestratorDecision` so button clicks bypass LLM routing
 * with 0ms latency while remaining strictly bound by the state-machine table.
 */
export function resolveExplicitIntentAction(
  intent: ExplicitIntent,
  ctx: ExplicitIntentContext,
): { action: Action; reason: string } | null {
  if (intent === 'confirm_requirements') {
    if (ctx.state !== 'align_pm') return null
    if (!ctx.decomposeTransitionAllowed) return null
    return {
      action: 'align_decompose',
      reason: '显式确认需求意图：进入架构师方案拆解',
    }
  }
  const isAlignmentApprovalState = ctx.state === 'align_arch' || ctx.state === 'align_qa' || ctx.state === 'done'
  const matchesPlanApproval = Boolean(ctx.message && isExplicitPlanApproval(ctx.message))
  const eligible = intent === 'confirm_execution'
    || (intent === 'resume_execution' && (!isAlignmentApprovalState || matchesPlanApproval))
    || (intent === null && isAlignmentApprovalState && matchesPlanApproval)
  if (!eligible) return null
  const runnableCount = ctx.pendingTasks + (ctx.recoverableFailedTasks ?? 0)
  if (runnableCount <= 0) return null
  if (ctx.state === 'idle' || ctx.state === 'align_pm') return null
  if (!ctx.executeTransitionAllowed) return null
  const label = intent === 'confirm_execution' || (isAlignmentApprovalState && matchesPlanApproval)
    ? '显式确认执行意图'
    : '显式继续执行意图'
  return {
    action: 'execute',
    reason: `${label}：进入执行阶段推进 ${runnableCount} 个待执行任务`,
  }
}
