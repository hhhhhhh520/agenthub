/**
 * Pure Agent tool-capability resolution and TaskContract assignment validation
 * (L0 contract layer, zero I/O).
 */
import type { TaskContract } from './task-contract'

export interface AgentCapabilityInput {
  id?: string
  name: string
  expertise?: string
  platform?: string
  tools?: string
  allowedTools?: string[]
  isOrchestrator?: boolean
}

const DEFAULT_UNRESTRICTED_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']

export function normalizeToolName(tool: string): string {
  const lower = tool.trim().toLowerCase()
  switch (lower) {
    case 'read': return 'Read'
    case 'write': return 'Write'
    case 'edit': return 'Edit'
    case 'bash':
    case 'shell': return 'Bash'
    case 'glob': return 'Glob'
    case 'grep': return 'Grep'
    default: return tool.trim()
  }
}

/**
 * Resolve the effective allowed tool set for an Agent:
 * - Explicit `allowedTools` array wins directly.
 * - Orchestrator agents have `[]` (never execute workspace file/shell tasks).
 * - Non-empty `agent.tools` JSON array acts as a strict whitelist (e.g. read-only `["Read","Glob","Grep"]`).
 * - Empty `""` / `"[]"` on regular worker agents means unrestricted in AgentHub's data model.
 */
export function resolveAgentAllowedTools(agent: AgentCapabilityInput): string[] {
  if (Array.isArray(agent.allowedTools)) {
    return [...new Set(agent.allowedTools.map(normalizeToolName).filter(Boolean))]
  }
  if (agent.isOrchestrator) return []
  if (agent.tools) {
    try {
      const parsed: unknown = JSON.parse(agent.tools)
      if (Array.isArray(parsed) && parsed.length > 0) {
        return [...new Set(parsed.filter((x): x is string => typeof x === 'string').map(normalizeToolName).filter(Boolean))]
      }
    } catch {
      // Fall through to unrestricted default
    }
  }
  return [...DEFAULT_UNRESTRICTED_TOOLS]
}

export function isReadOnlyAgent(agent: AgentCapabilityInput): boolean {
  const allowed = new Set(resolveAgentAllowedTools(agent))
  return !allowed.has('Write') && !allowed.has('Edit')
}

export type TaskAssignmentValidation =
  | { ok: true; allowedTools: string[]; requiredTools: string[] }
  | { ok: false; missingTools: string[]; allowedTools: string[]; requiredTools: string[]; reason: string }

/**
 * Capability gate: `contract.capabilities.requiredTools ⊆ agent.allowedTools`.
 * Also derives implicit tool requirements from deliverables and acceptance commands
 * so a contract cannot omit `Write` while declaring required output files.
 */
export function validateTaskAssignment(
  contract: Pick<TaskContract, 'capabilities' | 'deliverables' | 'acceptance'>,
  agent: AgentCapabilityInput,
): TaskAssignmentValidation {
  const required = new Set(contract.capabilities.requiredTools.map(normalizeToolName).filter(Boolean))

  const needsFileWrite =
    contract.deliverables.some(d => (d.kind === 'file' || d.kind === 'test') && (d.required || d.mustChange))
    || (!contract.acceptance.allowNoChange && contract.capabilities.allowedPaths.length > 0)
  if (needsFileWrite) {
    required.add('Write')
  }
  if (contract.acceptance.commands.length > 0) {
    required.add('Bash')
  }

  const allowedTools = resolveAgentAllowedTools(agent)
  const allowedSet = new Set(allowedTools)
  const requiredTools = [...required]
  const missingTools = requiredTools.filter(tool => {
    if (tool === 'Write') {
      return !allowedSet.has('Write')
    }
    return !allowedSet.has(tool)
  })

  if (missingTools.length > 0) {
    return {
      ok: false,
      missingTools,
      allowedTools,
      requiredTools,
      reason: `角色「${agent.name}」仅允许工具 [${allowedTools.join(', ') || '无'}]，缺少任务所需工具 [${missingTools.join(', ')}]`,
    }
  }

  return { ok: true, allowedTools, requiredTools }
}

/**
 * Heuristic role matcher for fallback task assignment (L0 pure helper).
 */
export function findBestAgent<T extends { name: string }>(description: string, agents: T[]): T | undefined {
  const desc = String(description ?? '').toLowerCase()
  if (/前端|ui|css|组件|页面|按钮|样式/.test(desc)) return agents.find(a => a.name.includes('前端'))
  if (/后端|api|数据库|脚本|python|接口/.test(desc)) return agents.find(a => a.name.includes('后端'))
  if (/测试|验证|test/.test(desc)) return agents.find(a => a.name.includes('测试'))
  if (/架构|设计|方案/.test(desc)) return agents.find(a => a.name.includes('架构'))
  if (/产品|需求|prd/.test(desc)) return agents.find(a => a.name.includes('产品'))
  return undefined
}
