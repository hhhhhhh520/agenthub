/**
 * Pure raw architect-plan input schemas (L0 contract layer, zero I/O).
 */
import type { TaskContractDeliverable } from './task-contract'

export interface PlanRequirement {
  id: string
  summary: string
  kind?: 'backend' | 'frontend' | 'data' | 'api' | 'test' | 'docs' | 'general'
}

export interface RawPlanCommand {
  cwd?: string
  command: string
  args?: string[]
  timeoutMs?: number
  required?: boolean
}

export interface RawPlanTask {
  id: number | string
  description: string
  assignedAgent: string
  dependencies?: Array<number | string>
  requirementIds?: string[]
  requirement_ids?: string[]
  declared_files?: string[]
  declaredFiles?: string[]
  allowed_scopes?: string[]
  allowedScopes?: string[]
  output_schema?: string[]
  outputSchema?: string[]
  required_tools?: string[]
  requiredTools?: string[]
  deliverables?: TaskContractDeliverable[]
  acceptance_commands?: Array<string | RawPlanCommand>
  acceptanceCommands?: Array<string | RawPlanCommand>
  tests?: 'required' | 'not-required'
  testsReason?: string
  tests_not_required_reason?: string
  allow_no_change?: boolean
  allowNoChange?: boolean
  schema_mode?: 'hard' | 'soft' | 'none'
  schemaMode?: 'hard' | 'soft' | 'none'
}

export interface RawArchitectPlan {
  techStack?: string | Record<string, string>
  requirements?: PlanRequirement[]
  tasks: RawPlanTask[]
}
