/**
 * Plan Compiler & Capability Validator (Phase 2.9).
 *
 * Compiles an architect's structured plan into validated TaskContracts and
 * ScheduledTasks BEFORE any Task row is persisted. Fails closed with
 * `PLAN_INVALID` whenever requirements, agent capabilities, file overlaps,
 * acceptance commands, or tech-stack rules are violated.
 */
import { isAbsolute } from 'node:path'
import { topologicalSort, type ScheduledTask } from '@/lib/orchestrator/scheduler'
import { MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import type {
  TaskContract,
  TaskContractCommand,
  TaskContractDeliverable,
} from '@/lib/contracts/task-contract'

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

export interface AgentCapabilityInput {
  id?: string
  name: string
  expertise?: string
  platform?: string
  tools?: string
  allowedTools?: string[]
  isOrchestrator?: boolean
}

export type PlanValidationErrorCode =
  | 'EMPTY_PLAN'
  | 'INVALID_DEPENDENCY'
  | 'DEPENDENCY_CYCLE'
  | 'UNKNOWN_ASSIGNED_AGENT'
  | 'UNCOVERED_REQUIREMENT'
  | 'MISSING_BACKEND_COVERAGE'
  | 'MISSING_FRONTEND_COVERAGE'
  | 'MISSING_BACKEND_AGENT_COVERAGE'
  | 'CAPABILITY_MISMATCH'
  | 'OVERLAPPING_FILES_WITHOUT_DEPENDENCY'
  | 'MISSING_ACCEPTANCE_COMMAND'
  | 'UNSAFE_ACCEPTANCE_COMMAND'
  | 'TECH_STACK_MISMATCH'

export interface PlanValidationError {
  code: PlanValidationErrorCode
  taskId?: string
  message: string
}

export interface CompiledPlanTask {
  scheduled: ScheduledTask
  contract: TaskContract
}

export interface CompiledPlan {
  techStack: string
  requirements: PlanRequirement[]
  tasks: CompiledPlanTask[]
}

export type CompilePlanResult =
  | { ok: true; plan: CompiledPlan }
  | { ok: false; code: 'PLAN_INVALID'; errors: PlanValidationError[] }

export interface CompilePlanInput {
  rawPlan: RawArchitectPlan
  requestText: string
  specText?: string
  agents: AgentCapabilityInput[]
  /** Defaults to true for architect plans; can be false for lightweight non-spec fallback. */
  requireCodeAcceptanceCommands?: boolean
}

const DEFAULT_UNRESTRICTED_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']

const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|c|cc|cpp|h|hpp|cs|php|sh|html|css|scss|less|vue|svelte|sql|kt|swift|lua|pl|dart|scala)$/i
const BACKEND_FILE_RE = /(?:^|\/)(?:backend|server|api|app)\/.*\.(?:py|ts|js|go|java|rs|rb|cs|php|sql)$|\.(?:py|go|rs|java|rb|php|sql)$/i
const FRONTEND_FILE_RE = /(?:^|\/)(?:frontend|client|web)\/.*\.(?:tsx|ts|jsx|js|vue|svelte|css|scss|html)$|\.(?:tsx|jsx|vue|svelte|html|css|scss)$/i
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$/i

const ALLOWED_COMMAND_BINARIES = new Set([
  'pytest',
  'python',
  'python3',
  'py',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'vitest',
  'jest',
  'tsc',
  'uv',
  'cargo',
  'go',
  'dotnet',
])

function normalizeFileKey(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '').toLowerCase()
}

function normalizeToolName(tool: string): string {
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
      // Creating deliverables requires Write (Edit alone cannot reliably create new files on all platforms,
      // though having Write satisfies file output; read-only agents have neither).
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

function isSafeRelativeCwd(cwd: string): boolean {
  const trimmed = cwd.trim()
  if (!trimmed || trimmed === '.') return true
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return false
  }
  const parts = trimmed.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.every(p => p !== '..')
}

function tokenizeCommandString(raw: string): { command: string; args: string[] } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Reject shell chaining / redirection operators inside string shorthand.
  if (/[;&|`$<>\r\n]/.test(trimmed)) return null
  const tokens = trimmed.match(/(?:"[^"]*"|'[^']*'|\S+)/g)
  if (!tokens || tokens.length === 0) return null
  const clean = tokens.map(t => t.replace(/^["']|["']$/g, ''))
  return { command: clean[0], args: clean.slice(1) }
}

function normalizeCommands(
  rawCommands: Array<string | RawPlanCommand> | undefined,
  taskLabel: string,
  errors: PlanValidationError[],
): TaskContractCommand[] {
  if (!rawCommands || rawCommands.length === 0) return []
  const commands: TaskContractCommand[] = []
  for (const item of rawCommands) {
    let cwd = '.'
    let command = ''
    let args: string[] = []
    let timeoutMs = 120_000
    let required = true

    if (typeof item === 'string') {
      const parsed = tokenizeCommandString(item)
      if (!parsed) {
        errors.push({
          code: 'UNSAFE_ACCEPTANCE_COMMAND',
          taskId: taskLabel,
          message: `任务 ${taskLabel} 的验收命令不合法或包含禁止的 shell 操作符：${item}`,
        })
        continue
      }
      command = parsed.command
      args = parsed.args
    } else if (item && typeof item === 'object' && typeof item.command === 'string') {
      cwd = item.cwd?.trim() || '.'
      if (Array.isArray(item.args)) {
        command = item.command.trim()
        args = item.args.map(a => String(a))
      } else {
        const parsed = tokenizeCommandString(item.command)
        if (!parsed) {
          errors.push({
            code: 'UNSAFE_ACCEPTANCE_COMMAND',
            taskId: taskLabel,
            message: `任务 ${taskLabel} 的验收命令不合法：${item.command}`,
          })
          continue
        }
        command = parsed.command
        args = parsed.args
      }
      if (typeof item.timeoutMs === 'number' && item.timeoutMs > 0) {
        timeoutMs = Math.min(item.timeoutMs, 10 * 60 * 1000)
      }
      if (typeof item.required === 'boolean') required = item.required
    } else {
      errors.push({
        code: 'UNSAFE_ACCEPTANCE_COMMAND',
        taskId: taskLabel,
        message: `任务 ${taskLabel} 的验收命令格式无效`,
      })
      continue
    }

    if (!isSafeRelativeCwd(cwd)) {
      errors.push({
        code: 'UNSAFE_ACCEPTANCE_COMMAND',
        taskId: taskLabel,
        message: `任务 ${taskLabel} 的验收命令 cwd 越界（必须为工作区内相对路径）：${cwd}`,
      })
      continue
    }

    const baseBin = command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
    const isProcessExec = command === process.execPath
    if (!isProcessExec && !ALLOWED_COMMAND_BINARIES.has(baseBin)) {
      errors.push({
        code: 'UNSAFE_ACCEPTANCE_COMMAND',
        taskId: taskLabel,
        message: `任务 ${taskLabel} 的验收命令程序不在允许白名单内：${command}`,
      })
      continue
    }

    commands.push({ cwd, command, args, timeoutMs, required })
  }
  return commands
}

function detectSpecExpectations(requestText: string, specText?: string): {
  requiresBackend: boolean
  requiresFrontend: boolean
  allowsPython: boolean
  allowsFrontendTsJs: boolean
} {
  const combined = `${requestText}\n${specText || ''}`
  const requiresBackend = /(?:fastapi|flask|django|uvicorn|pytest|后端\s*[：:]|(?:post|get)\s+\/api\/|sqlite)/i.test(combined)
  const requiresFrontend = /(?:react|vue|vite|svelte|前端\s*[：:]|聊天界面|对比视图|vitest)/i.test(combined)
  const allowsPython = /(?:python|fastapi|flask|django|pytest|uvicorn)/i.test(combined)
  const allowsFrontendTsJs = /(?:react|vue|vite|typescript|javascript|node\.?js|vitest|tsx|前端)/i.test(combined)
  return { requiresBackend, requiresFrontend, allowsPython, allowsFrontendTsJs }
}

function formatTechStack(raw: RawArchitectPlan['techStack']): string {
  if (!raw) return ''
  if (typeof raw === 'string') return raw.trim()
  return Object.entries(raw)
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ')
}

function buildReachability(tasks: ScheduledTask[]): Map<string, Set<string>> {
  const byId = new Map(tasks.map(t => [t.id, t]))
  const memo = new Map<string, Set<string>>()

  const ancestorsOf = (id: string, stack = new Set<string>()): Set<string> => {
    const cached = memo.get(id)
    if (cached) return cached
    if (stack.has(id)) return new Set()
    stack.add(id)
    const result = new Set<string>()
    const task = byId.get(id)
    for (const dep of task?.dependencies || []) {
      result.add(dep)
      for (const grand of ancestorsOf(dep, stack)) result.add(grand)
    }
    stack.delete(id)
    memo.set(id, result)
    return result
  }

  for (const t of tasks) ancestorsOf(t.id)
  return memo
}

export function compilePlan(input: CompilePlanInput): CompilePlanResult {
  const { rawPlan, requestText, specText, agents } = input
  const requireCodeAcceptance = input.requireCodeAcceptanceCommands ?? true
  const errors: PlanValidationError[] = []

  if (!rawPlan || !Array.isArray(rawPlan.tasks) || rawPlan.tasks.length === 0) {
    return {
      ok: false,
      code: 'PLAN_INVALID',
      errors: [{ code: 'EMPTY_PLAN', message: '任务计划为空，至少需要 1 个可执行任务' }],
    }
  }

  const techStack = formatTechStack(rawPlan.techStack)
  const requirements: PlanRequirement[] = Array.isArray(rawPlan.requirements) ? rawPlan.requirements : []
  const agentByName = new Map(
    agents
      .filter(a => !a.isOrchestrator)
      .map(a => [a.name.trim(), a]),
  )

  // Map raw task IDs to UUIDs while validating uniqueness.
  const idMap = new Map<string, string>()
  const rawKeyByUuid = new Map<string, string>()
  for (const rawTask of rawPlan.tasks) {
    const rawKey = String(rawTask.id)
    if (idMap.has(rawKey)) {
      errors.push({
        code: 'INVALID_DEPENDENCY',
        taskId: rawKey,
        message: `任务 ID 重复：${rawKey}`,
      })
      continue
    }
    const uuid = crypto.randomUUID()
    idMap.set(rawKey, uuid)
    rawKeyByUuid.set(uuid, rawKey)
  }

  const draftTasks: Array<{
    raw: RawPlanTask
    rawKey: string
    scheduled: ScheduledTask
    contract: TaskContract
  }> = []

  for (const rawTask of rawPlan.tasks) {
    const rawKey = String(rawTask.id)
    const taskId = idMap.get(rawKey) || crypto.randomUUID()
    const assignedName = (rawTask.assignedAgent || '').trim()
    const agent = agentByName.get(assignedName)
    if (!assignedName || !agent) {
      errors.push({
        code: 'UNKNOWN_ASSIGNED_AGENT',
        taskId: rawKey,
        message: `任务 #${rawKey} 分配的角色「${assignedName || '空'}」不在当前会话可用角色中（可用：${[...agentByName.keys()].join('、') || '无'}）`,
      })
    }

    const rawDeps = Array.isArray(rawTask.dependencies) ? rawTask.dependencies : []
    const mappedDeps: string[] = []
    for (const dep of rawDeps) {
      const depKey = String(dep)
      const depUuid = idMap.get(depKey)
      if (!depUuid || depUuid === taskId) {
        errors.push({
          code: 'INVALID_DEPENDENCY',
          taskId: rawKey,
          message: `任务 #${rawKey} 引用了不存在或自环的依赖任务：${depKey}`,
        })
      } else {
        mappedDeps.push(depUuid)
      }
    }

    const declaredFiles = (rawTask.declared_files ?? rawTask.declaredFiles ?? [])
      .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
      .map(f => f.trim())

    const outputSchemaArr = (rawTask.output_schema ?? rawTask.outputSchema ?? [])
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)

    const reqIds = (rawTask.requirementIds ?? rawTask.requirement_ids ?? [])
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)

    const commands = normalizeCommands(
      rawTask.acceptance_commands ?? rawTask.acceptanceCommands,
      `#${rawKey}`,
      errors,
    )

    const deliverables: TaskContractDeliverable[] = Array.isArray(rawTask.deliverables) && rawTask.deliverables.length > 0
      ? rawTask.deliverables
      : declaredFiles.map(path => ({
          path,
          kind: TEST_FILE_RE.test(path) ? 'test' : 'file',
          required: true,
          mustChange: true,
        }))

    const explicitAllowNoChange = rawTask.allow_no_change ?? rawTask.allowNoChange
    const allowNoChange = typeof explicitAllowNoChange === 'boolean'
      ? explicitAllowNoChange
      : deliverables.length === 0 && declaredFiles.length === 0

    const explicitTools = (rawTask.required_tools ?? rawTask.requiredTools ?? []).map(normalizeToolName)
    const derivedTools = new Set<string>(['Read', ...explicitTools])
    if (deliverables.some(d => d.kind !== 'command-result' && (d.required || d.mustChange)) || (!allowNoChange && declaredFiles.length > 0)) {
      derivedTools.add('Write')
    }
    if (commands.length > 0) {
      derivedTools.add('Bash')
    }

    const schemaMode = rawTask.schema_mode ?? rawTask.schemaMode ?? (outputSchemaArr.length > 0 ? 'hard' : 'none')

    const contract: TaskContract = {
      version: 1,
      taskId,
      requirementIds: reqIds,
      intent: {
        goal: String(rawTask.description || '').trim(),
        nonGoals: [],
      },
      capabilities: {
        requiredTools: [...derivedTools],
        allowedPaths: declaredFiles,
        allowNetwork: false,
        allowBackgroundProcesses: false,
      },
      deliverables,
      acceptance: {
        commands,
        schemaMode,
        allowNoChange,
      },
      budget: {
        maxCorrections: MAX_CORRECTION_RETRIES,
        deadlineMs: 15 * 60 * 1000,
      },
      cleanup: {
        worktree: true,
        terminateProcesses: true,
      },
    }

    // Validate agent capability match
    if (agent) {
      const cap = validateTaskAssignment(contract, agent)
      if (!cap.ok) {
        errors.push({
          code: 'CAPABILITY_MISMATCH',
          taskId: rawKey,
          message: `任务 #${rawKey}（${contract.intent.goal.slice(0, 40)}）：${cap.reason}`,
        })
      }
    }

    // Validate code tasks have acceptance commands (unless explicitly exempted with reason)
    const hasCodeFile = declaredFiles.some(f => CODE_EXT_RE.test(f))
    const testsNotRequiredReason = (rawTask.testsReason ?? rawTask.tests_not_required_reason ?? '').trim()
    if (requireCodeAcceptance && hasCodeFile && commands.length === 0) {
      if (rawTask.tests !== 'not-required' || !testsNotRequiredReason) {
        errors.push({
          code: 'MISSING_ACCEPTANCE_COMMAND',
          taskId: rawKey,
          message: `代码任务 #${rawKey} 缺少可执行的 acceptance_commands（或显式 tests: "not-required" + testsReason）`,
        })
      }
    }

    const scheduled: ScheduledTask = {
      id: taskId,
      description: contract.intent.goal,
      assignedAgent: assignedName,
      dependencies: mappedDeps,
      declaredFiles,
      outputSchema: outputSchemaArr.length > 0 ? JSON.stringify(outputSchemaArr) : undefined,
      batch: 0,
    }

    draftTasks.push({ raw: rawTask, rawKey, scheduled, contract })
  }

  // Topological sort & cycle check
  let sortedScheduled: ScheduledTask[] = []
  try {
    sortedScheduled = topologicalSort(draftTasks.map(d => d.scheduled))
  } catch (err) {
    errors.push({
      code: 'DEPENDENCY_CYCLE',
      message: `任务依赖存在循环：${err instanceof Error ? err.message : String(err)}`,
    })
  }

  // Overlapping files must have an explicit dependency edge (direct or transitive)
  if (sortedScheduled.length === draftTasks.length) {
    const ancestors = buildReachability(sortedScheduled)
    for (let i = 0; i < draftTasks.length; i++) {
      for (let j = i + 1; j < draftTasks.length; j++) {
        const a = draftTasks[i]
        const b = draftTasks[j]
        const aFiles = new Map(a.scheduled.declaredFiles.map(f => [normalizeFileKey(f), f]))
        const shared: string[] = []
        for (const f of b.scheduled.declaredFiles) {
          const k = normalizeFileKey(f)
          if (aFiles.has(k)) shared.push(f)
        }
        if (shared.length === 0) continue
        const ordered =
          ancestors.get(a.scheduled.id)?.has(b.scheduled.id)
          || ancestors.get(b.scheduled.id)?.has(a.scheduled.id)
        if (!ordered) {
          errors.push({
            code: 'OVERLAPPING_FILES_WITHOUT_DEPENDENCY',
            taskId: `${a.rawKey},${b.rawKey}`,
            message: `任务 #${a.rawKey} 与 #${b.rawKey} 声明了重叠文件 [${shared.join(', ')}]，但彼此没有依赖顺序`,
          })
        }
      }
    }
  }

  // Requirement coverage check
  const coveredReqIds = new Set(draftTasks.flatMap(d => d.contract.requirementIds))
  for (const req of requirements) {
    if (!coveredReqIds.has(req.id)) {
      errors.push({
        code: 'UNCOVERED_REQUIREMENT',
        message: `需求项「${req.id}」（${req.summary}）未被任何任务覆盖`,
      })
    }
  }

  // Spec-level full-stack coverage & backend engineer assignment check
  const specExpectations = detectSpecExpectations(requestText, specText)
  const allDeclaredFiles = draftTasks.flatMap(d => d.scheduled.declaredFiles)

  if (specExpectations.requiresBackend) {
    const hasBackendTask =
      allDeclaredFiles.some(f => BACKEND_FILE_RE.test(f))
      || draftTasks.some(d => d.scheduled.assignedAgent.includes('后端') && d.scheduled.declaredFiles.length > 0)
    if (!hasBackendTask) {
      errors.push({
        code: 'MISSING_BACKEND_COVERAGE',
        message: '需求/规格要求后端实现（如 FastAPI/SQLite/API），但当前计划缺少任何后端代码任务',
      })
    } else {
      const dedicatedBackendAgent = agents.find(a => !a.isOrchestrator && a.name.includes('后端') && !isReadOnlyAgent(a))
      if (dedicatedBackendAgent) {
        const assignedToBackend = draftTasks.some(d => d.scheduled.assignedAgent === dedicatedBackendAgent.name)
        if (!assignedToBackend) {
          errors.push({
            code: 'MISSING_BACKEND_AGENT_COVERAGE',
            message: `会话中存在专职角色「${dedicatedBackendAgent.name}」（平台：${dedicatedBackendAgent.platform || 'default'}），但后端需求未分配给该角色`,
          })
        }
      }
    }
  }

  if (specExpectations.requiresFrontend) {
    const hasFrontendTask =
      allDeclaredFiles.some(f => FRONTEND_FILE_RE.test(f))
      || draftTasks.some(d => d.scheduled.assignedAgent.includes('前端') && d.scheduled.declaredFiles.length > 0)
    if (!hasFrontendTask) {
      errors.push({
        code: 'MISSING_FRONTEND_COVERAGE',
        message: '需求/规格要求前端界面实现（如 React/Vite），但当前计划缺少任何前端代码任务',
      })
    }
  }

  // Tech-stack consistency check
  if (techStack) {
    const stackLower = techStack.toLowerCase()
    const stackMentionsPython = /(?:python|fastapi|flask|django|pytest)/.test(stackLower) || specExpectations.allowsPython
    const stackMentionsJsTs = /(?:typescript|javascript|react|vue|vite|node|next|vitest|tsx)/.test(stackLower) || specExpectations.allowsFrontendTsJs

    for (const d of draftTasks) {
      const pyFiles = d.scheduled.declaredFiles.filter(f => /\.py$/i.test(f))
      if (pyFiles.length > 0 && !stackMentionsPython) {
        errors.push({
          code: 'TECH_STACK_MISMATCH',
          taskId: d.rawKey,
          message: `任务 #${d.rawKey} 声明了 Python 文件 [${pyFiles.join(', ')}]，与技术栈「${techStack}」不一致`,
        })
      }
      const tsxFiles = d.scheduled.declaredFiles.filter(f => /\.(?:tsx|jsx|vue|svelte)$/i.test(f))
      if (tsxFiles.length > 0 && !stackMentionsJsTs) {
        errors.push({
          code: 'TECH_STACK_MISMATCH',
          taskId: d.rawKey,
          message: `任务 #${d.rawKey} 声明了前端组件文件 [${tsxFiles.join(', ')}]，与技术栈「${techStack}」不一致`,
        })
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, code: 'PLAN_INVALID', errors }
  }

  const byId = new Map(draftTasks.map(d => [d.scheduled.id, d]))
  const orderedTasks: CompiledPlanTask[] = sortedScheduled.map(scheduled => {
    const matched = byId.get(scheduled.id)!
    return {
      scheduled,
      contract: matched.contract,
    }
  })

  void rawKeyByUuid
  return {
    ok: true,
    plan: {
      techStack,
      requirements,
      tasks: orderedTasks,
    },
  }
}

function defaultParsePlanJson<T>(text: string, requiredKeys?: string[]): T {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch { /* fall through */ }

  if (parsed === undefined) {
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (fenceMatch) {
      try {
        parsed = JSON.parse(fenceMatch[1].trim())
      } catch { /* fall through */ }
    }
  }

  if (parsed === undefined) {
    const startObj = text.indexOf('{')
    const startArr = text.indexOf('[')
    const start = startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr)
    if (start !== -1) {
      const opener = text[start]
      const closer = opener === '{' ? '}' : ']'
      let depth = 0
      for (let i = start; i < text.length; i++) {
        if (text[i] === opener) depth++
        if (text[i] === closer) depth--
        if (depth === 0) {
          try {
            parsed = JSON.parse(text.substring(start, i + 1))
          } catch { /* fall through */ }
          break
        }
      }
    }
  }

  if (parsed === undefined) {
    throw new Error(`Failed to parse JSON from: ${text.slice(0, 200)}`)
  }

  if (requiredKeys && typeof parsed === 'object' && parsed !== null) {
    for (const key of requiredKeys) {
      if (!(key in (parsed as Record<string, unknown>))) {
        throw new Error(`Missing required field: ${key}`)
      }
    }
  }

  return parsed as T
}

/**
 * Extract `architecture.md` prose + structured `plan.json` from an architect's reply.
 * Supports `<plan_json>...</plan_json>`, ```json fenced blocks containing `"tasks"`,
 * or raw JSON objects containing `"tasks"`.
 */
export function parseArchitectPlanOutput(
  rawOutput: string,
  parseJsonFn: <T>(text: string, requiredKeys?: string[]) => T = defaultParsePlanJson,
): {
  architectureMd: string
  rawPlan: RawArchitectPlan
} {
  if (!rawOutput || !rawOutput.trim()) {
    throw new Error('架构师返回内容为空，未包含 plan.json')
  }

  // 1. Explicit <plan_json>...</plan_json> tag
  const tagMatch = /<plan_json>\s*([\s\S]*?)\s*<\/plan_json>/i.exec(rawOutput)
  if (tagMatch) {
    const rawPlan = parseJsonFn<RawArchitectPlan>(tagMatch[1], ['tasks'])
    const architectureMd = (rawOutput.slice(0, tagMatch.index) + rawOutput.slice(tagMatch.index + tagMatch[0].length)).trim()
    return { architectureMd, rawPlan }
  }

  // 2. Scan fenced code blocks from last to first so trailing plan.json wins over API examples in architecture.md
  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g
  const fences: Array<{ full: string; inner: string; index: number }> = []
  let m: RegExpExecArray | null
  while ((m = fenceRegex.exec(rawOutput)) !== null) {
    fences.push({ full: m[0], inner: m[1].trim(), index: m.index })
  }
  for (let i = fences.length - 1; i >= 0; i--) {
    const f = fences[i]
    if (!f.inner.includes('"tasks"')) continue
    try {
      const parsed = JSON.parse(f.inner) as RawArchitectPlan
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
        const architectureMd = (rawOutput.slice(0, f.index) + rawOutput.slice(f.index + f.full.length)).trim()
        return { architectureMd, rawPlan: parsed }
      }
    } catch {
      // Try earlier fence or fallback
    }
  }

  // 3. Fallback to general parseJSON (handles pure JSON replies)
  const rawPlan = parseJsonFn<RawArchitectPlan>(rawOutput, ['tasks'])
  return { architectureMd: '', rawPlan }
}

export function formatAgentCapabilityTable(agents: AgentCapabilityInput[]): string {
  return agents
    .filter(a => !a.isOrchestrator)
    .map(a => {
      const tools = resolveAgentAllowedTools(a)
      const readOnlyNote = isReadOnlyAgent(a)
        ? '【只读角色：严禁分配任何写文件（declared_files 必须为空 []）或执行命令的任务】'
        : '【可读写/执行】'
      return `- ${a.name}（平台：${a.platform || 'claude-code'}，专长：${a.expertise || '通用'}，允许工具：[${tools.join(', ')}]）${readOnlyNote}`
    })
    .join('\n')
}

export function buildArchitectPlanPrompt(opts: {
  requestText: string
  specText?: string
  agents: AgentCapabilityInput[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = opts.specText
    ? `\n\n工作区规格文件内容（权威需求基准，所有要求必须完整覆盖，不得遗漏后端或前端）：\n<spec>\n${opts.specText.slice(0, 8000)}\n</spec>`
    : ''

  return `你是本项目的软件架构师。请根据用户需求与工作区规格，输出两部分内容：
第一部分：简洁清晰的架构设计说明（architecture.md，包含技术栈、目录与模块边界、核心接口/数据契约；不要在工作区写代码文件）。
第二部分：在回复末尾附上严格的 \`\`\`json 代码块（plan.json），供计划编译器做硬校验后派发执行。

用户需求：
${opts.requestText}${specSection}

当前会话可用角色及工具权限（硬约束）：
${roleTable}

计划编译器硬校验规则（违反任一条将直接报 PLAN_INVALID 拒绝执行）：
1. **需求全覆盖**：列出 requirements 清单（含 id、summary、kind），每个 requirementId 必须至少被一个任务的 requirementIds 覆盖。若规格要求后端（如 FastAPI + SQLite）和前端（如 React + Vite），必须同时包含后端实现任务与前端实现任务，且后端任务必须分配给「后端工程师」，前端任务分配给「前端工程师」。
2. **能力严格匹配（requiredTools ⊆ allowedTools）**：
   - 只读角色（允许工具不含 Write，如仅 [Read, Glob, Grep]）**严禁分配任何写文件或跑命令任务**（包括不得让只读角色写 docs/*.md 或 README.md）！文档落盘（如 README.md）必须交给具备 Write 权限的角色；如果不需要只读角色产生产物，不要给只读角色派空任务。
3. **文件边界无冲突**：declared_files 必须完整列出该任务会创建或修改的所有相对文件路径。若两个任务存在重叠文件，必须在 dependencies 中声明先后依赖关系；鼓励按目录隔离（如后端在根目录/app/tests，前端在 frontend/）以减少重叠。
4. **代码任务必带可运行验收命令**：每个代码任务必须提供 acceptance_commands 数组（例如后端 \`{"cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true}\`，前端 \`{"cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 120000, "required": true}\` 和 \`{"cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 120000, "required": true}\`）。命令只跑单次退出型测试/构建，禁止填 \`uvicorn\` / \`npm run dev\` 等常驻服务命令！
5. **技术栈一致性约束**：技术方案（techStack）必须与各任务 declared_files 的文件后缀一致及验收命令匹配（例如单栈声明 Node.js+TypeScript 则用 .ts/.tsx，不得写成其他技术栈（如 Python）；全栈项目则如实写清后端与前端各自技术栈，各任务的 declared_files 后缀分别与对应子栈一致）。
6. **任务粒度精炼**：控制在 3–7 个高内聚可独立验收的任务，避免把半成品拆得过碎导致中间任务无法跑通测试。

请在回复最后严格按以下 JSON 结构输出代码块（不要省略 \`\`\`json 围栏）：
\`\`\`json
{
  "techStack": "Backend: Python 3 + FastAPI + SQLite (pytest); Frontend: React + Vite + TypeScript (vitest)",
  "requirements": [
    { "id": "req-backend", "summary": "后端数据与接口实现", "kind": "backend" },
    { "id": "req-frontend", "summary": "前端交互与视图实现", "kind": "frontend" }
  ],
  "tasks": [
    {
      "id": 1,
      "requirementIds": ["req-backend"],
      "description": "明确说明要实现的功能、文件与测试要求",
      "assignedAgent": "后端工程师",
      "dependencies": [],
      "declared_files": ["app/__init__.py", "app/main.py", "tests/test_api.py"],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true }
      ]
    }
  ]
}
\`\`\``
}

export function buildArchitectRepairPrompt(opts: {
  requestText: string
  specText?: string
  architectureText: string
  agents: AgentCapabilityInput[]
  diagnosticErrors: string[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = opts.specText
    ? `\n规格文件摘要：\n<spec>\n${opts.specText.slice(0, 5000)}\n</spec>\n`
    : ''

  return `你上一轮产出的任务计划未能通过 Plan Compiler 校验。请保留你已设计的完整技术架构（严禁降级或删减后端/前端模块），仅针对以下错误修复并输出完整的 \`\`\`json 代码块（plan.json）：

校验失败原因：
${opts.diagnosticErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

原始用户需求：
${opts.requestText}
${specSection}
你上一轮的架构方案上下文（请完整保留其中的架构决策、接口契约与技术栈）：
<previous_architecture>
${opts.architectureText.slice(0, 8000)}
</previous_architecture>

可用角色与工具权限（只读角色严禁分配写文件任务）：
${roleTable}

只输出修复后的 \`\`\`json 代码块，确保包含合法的 techStack、requirements 和 tasks（含 requirementIds、assignedAgent、dependencies、declared_files、acceptance_commands）。`
}
