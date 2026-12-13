/**
 * Public facade for the Alignment workflow package.
 * Split into single-responsibility modules under `./alignment/`:
 * - `plan-protocol.ts`: pure plan ID, explicit approval, replan counter, verify task prompt rules
 * - `pm-confirm.ts`: step 1 PM requirement confirmation & team creation
 * - `architect-plan.ts`: step 2 architect decomposition, JSON repair, Plan Compiler & atomic persistence
 * - `agent-qa.ts`: step 3 multi-agent clarifying Q&A
 * - `execution-entry.ts`: approval persistence, executable-state recovery gate & execution handoff
 */
export {
  isCodeTask,
  buildVerifyDescription,
  buildPlanId,
  isExplicitPlanApproval,
  MAX_REPLAN_ROUNDS,
  countConsecutiveReplans,
  type ReplanHistoryEntry,
} from './alignment/plan-protocol'
export { handlePMConfirm } from './alignment/pm-confirm'
export { handleArchitectPlan } from './alignment/architect-plan'
export { handleAgentQA } from './alignment/agent-qa'
export {
  recordPlanApproval,
  ensureExecutableState,
  transitionToExecution,
  type EnsureExecutableStateResult,
} from './alignment/execution-entry'
