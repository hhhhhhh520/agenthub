/**
 * Public facade for the Orchestrator package.
 * Internal responsibilities are split into single-purpose modules:
 * - `llm-gateway.ts`: Orchestrator credential resolution & structured LLM calls
 * - `planner.ts`: decision making, scene/role generation, task decomposition, plan formatting
 * - `agent-executor.ts`: batched DAG task execution, single-agent execution, multi-round discussion
 */
export { reasonToString } from './reason'
export { parseJSON } from '@/lib/contracts/json-extract'
export { findBestAgent } from '@/lib/contracts/agent-capabilities'
export { getOrchestratorAgent, callLLMForAnalysis } from './llm-gateway'
export {
  analyzeScene,
  getOrchestratorDecision,
  generateRoles,
  decomposeTasks,
  formatArchitectPlan,
  type OrchestratorDecision,
} from './planner'
export {
  executeTaskBatch,
  executeSingleAgent,
  runDiscussion,
  type PriorTaskMeta,
} from './agent-executor'
