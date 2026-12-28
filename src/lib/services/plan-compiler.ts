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
import { MAX_CORRECTION_RETRIES } from '@/lib/contracts/state-machine-spec'
import {
  normalizeToolName,
  resolveAgentAllowedTools,
  isReadOnlyAgent,
  validateTaskAssignment,
  type AgentCapabilityInput,
  type TaskAssignmentValidation,
} from '@/lib/contracts/agent-capabilities'
import type {
  TaskContract,
  TaskContractCommand,
  TaskContractDeliverable,
} from '@/lib/contracts/task-contract'
import type {
  PlanRequirement,
  RawPlanCommand,
  RawPlanTask,
  RawArchitectPlan,
} from '@/lib/contracts/plan-schema'
import {
  isPathInAllowedScopes,
  normalizeScopePattern,
  scopesOverlap,
} from '@/lib/contracts/file-scopes'
import {
  deriveSpecRequirements,
  mergeAndValidateSpecRequirements,
} from '@/lib/contracts/spec-requirements'
import { checkTaskAcceptanceSatisfiability } from './plan-satisfiability'

export type {
  PlanRequirement,
  RawPlanCommand,
  RawPlanTask,
  RawArchitectPlan,
}

export {
  resolveAgentAllowedTools,
  isReadOnlyAgent,
  validateTaskAssignment,
  type AgentCapabilityInput,
  type TaskAssignmentValidation,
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
  | 'INVALID_DECLARED_FILE'
  | 'OVERLAPPING_FILES_WITHOUT_DEPENDENCY'
  | 'MISSING_ACCEPTANCE_COMMAND'
  | 'UNSATISFIABLE_ACCEPTANCE_COMMAND'
  | 'UNSAFE_ACCEPTANCE_COMMAND'
  | 'TECH_STACK_MISMATCH'
  | 'INVALID_ALLOWED_SCOPE'
  | 'OVERLAPPING_ALLOWED_SCOPES'
  | 'MISSING_CROSS_STACK_CONTRACT'
  | 'TASK_TOO_LARGE'

/** Loose anti-giant-task ceiling; skeletons with many small config files stay valid. */
export const MAX_TASK_DECLARED_FILES = 16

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
  /** Pre-existing relative file paths already on disk in brownfield repositories. */
  existingFiles?: readonly string[]
  /** Defaults to true for architect plans; can be false for lightweight non-spec fallback. */
  requireCodeAcceptanceCommands?: boolean
}

const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|c|cc|cpp|h|hpp|cs|php|sh|html|css|scss|less|vue|svelte|sql|kt|swift|lua|pl|dart|scala)$/i
const BACKEND_FILE_RE = /(?:^|\/)(?:backend|server|api|app)\/.*\.(?:py|ts|js|go|java|rs|rb|cs|php|sql)$|\.(?:py|go|rs|java|rb|php|sql)$/i
const FRONTEND_FILE_RE = /(?:^|\/)(?:frontend|client|web)\/.*\.(?:tsx|ts|jsx|js|vue|svelte|css|scss|html)$|\.(?:tsx|jsx|vue|svelte|html|css|scss)$/i
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$/i
const CONTRACT_FILE_RE = /(?:^|\/)(?:(?:api[_-]?)?contract|openapi|swagger|schema|types)\.(?:md|json|ya?ml|ts|d\.ts|py|graphql|proto)$/i
const CONTRACT_DESC_RE = /(?:接口契约|api\s*契约|api[_-]?contract|openapi|共享契约|数据契约|schema\s*定义|schema-first)/i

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
        const isProcessExec = command === process.execPath
        const badCmd = !command
          || /[;&|`$<>\r\n\0]/.test(command)
          || (!isProcessExec && /\s/.test(command))
        const badArgs = args.some(a => /[;&|`$<>\r\n\0]/.test(a))
        if (badCmd || badArgs) {
          errors.push({
            code: 'UNSAFE_ACCEPTANCE_COMMAND',
            taskId: taskLabel,
            message: `任务 ${taskLabel} 的验收命令或参数包含禁止的 shell 操作符或控制字符：${command}`,
          })
          continue
        }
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

function isSafeRelativePlanPath(raw: string): boolean {
  const s = raw.trim().replace(/\\/g, '/')
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || /^\/\//.test(s)) return false
  const parts = s.replace(/^\.\//, '').split('/').filter(Boolean)
  return parts.length > 0 && !parts.some(p => p === '.' || p === '..')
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

    for (const filePath of declaredFiles) {
      if (!isSafeRelativePlanPath(filePath)) {
        errors.push({
          code: 'INVALID_DECLARED_FILE',
          taskId: rawKey,
          message: `任务 #${rawKey} 声明了非法路径（禁止绝对路径或 .. 穿越）：${filePath}`,
        })
      }
    }

    if (!taskId.startsWith('verify-') && declaredFiles.length > MAX_TASK_DECLARED_FILES) {
      errors.push({
        code: 'TASK_TOO_LARGE',
        taskId: rawKey,
        message: `任务 #${rawKey} 声明了 ${declaredFiles.length} 个文件，超过单任务宽松上限 ${MAX_TASK_DECLARED_FILES}；请拆分为可独立验收的业务垂直切片（工程骨架/配置绑定阶段可适当放宽，但不应把整个应用塞进单任务）`,
      })
    }

    const rawScopes = rawTask.allowed_scopes ?? rawTask.allowedScopes ?? []
    const allowedScopes: string[] = []
    if (Array.isArray(rawScopes)) {
      for (const rawScope of rawScopes) {
        if (typeof rawScope !== 'string' || !rawScope.trim()) continue
        const normalized = normalizeScopePattern(rawScope)
        if (!normalized) {
          errors.push({
            code: 'INVALID_ALLOWED_SCOPE',
            taskId: rawKey,
            message: `任务 #${rawKey} 的 allowedScopes 不合法（须为工作区内相对目录范围，如 tests/** 或 frontend/src/**）：${rawScope}`,
          })
          continue
        }
        if (!allowedScopes.includes(normalized)) allowedScopes.push(normalized)
      }
    }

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

    for (const d of deliverables) {
      if (d.kind !== 'command-result' && !isSafeRelativePlanPath(d.path || '')) {
        errors.push({
          code: 'INVALID_DECLARED_FILE',
          taskId: rawKey,
          message: `任务 #${rawKey} 的 deliverables 包含非法路径：${d.path}`,
        })
      }
    }

    const explicitAllowNoChange = rawTask.allow_no_change ?? rawTask.allowNoChange
    const allowNoChange = typeof explicitAllowNoChange === 'boolean'
      ? explicitAllowNoChange
      : deliverables.length === 0 && declaredFiles.length === 0 && allowedScopes.length === 0

    const explicitTools = (rawTask.required_tools ?? rawTask.requiredTools ?? []).map(normalizeToolName)
    const derivedTools = new Set<string>(['Read', ...explicitTools])
    if (
      deliverables.some(d => d.kind !== 'command-result' && (d.required || d.mustChange))
      || (!allowNoChange && declaredFiles.length > 0)
      || allowedScopes.length > 0
    ) {
      derivedTools.add('Write')
    }
    if (commands.length > 0) {
      derivedTools.add('Bash')
    }

    // Default schemaMode is `soft`: real deliverables/commands are enforced hard by
    // proof-of-done, while missing trailing JSON blocks only warn instead of failing
    // a whole task (Phase 2.10 P0). Explicit `schema_mode: "hard"` is still honored.
    const schemaMode = rawTask.schema_mode ?? rawTask.schemaMode ?? (outputSchemaArr.length > 0 ? 'soft' : 'none')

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
        ...(allowedScopes.length > 0 ? { allowedScopes } : {}),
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
    const hasNonDocScope = allowedScopes.some(s => !/^(?:docs|documentation)\//i.test(s))
    const hasCodeFile = declaredFiles.some(f => CODE_EXT_RE.test(f)) || (declaredFiles.length === 0 && hasNonDocScope)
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
      ...(allowedScopes.length > 0 ? { allowedScopes } : {}),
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

  let ancestors = new Map<string, Set<string>>()
  let draftById = new Map<string, (typeof draftTasks)[number]>()
  if (sortedScheduled.length === draftTasks.length) {
    ancestors = buildReachability(sortedScheduled)
    draftById = new Map(draftTasks.map(d => [d.scheduled.id, d]))
    for (let i = 0; i < draftTasks.length; i++) {
      for (let j = i + 1; j < draftTasks.length; j++) {
        const a = draftTasks[i]
        const b = draftTasks[j]
        const ordered =
          ancestors.get(a.scheduled.id)?.has(b.scheduled.id)
          || ancestors.get(b.scheduled.id)?.has(a.scheduled.id)
        if (ordered) continue

        const aFiles = new Map(a.scheduled.declaredFiles.map(f => [normalizeFileKey(f), f]))
        const shared: string[] = []
        for (const f of b.scheduled.declaredFiles) {
          const k = normalizeFileKey(f)
          if (aFiles.has(k)) shared.push(f)
        }
        if (shared.length > 0) {
          errors.push({
            code: 'OVERLAPPING_FILES_WITHOUT_DEPENDENCY',
            taskId: `${a.rawKey},${b.rawKey}`,
            message: `任务 #${a.rawKey} 与 #${b.rawKey} 声明了重叠文件 [${shared.join(', ')}]，但彼此没有依赖顺序`,
          })
        }

        const aScopes = a.contract.capabilities.allowedScopes ?? []
        const bScopes = b.contract.capabilities.allowedScopes ?? []
        const overlappingScopes: string[] = []
        for (const sa of aScopes) {
          for (const sb of bScopes) {
            if (scopesOverlap(sa, sb)) overlappingScopes.push(sa === sb ? sa : `${sa} ↔ ${sb}`)
          }
        }
        // Cross checks: one task's allowed scope must not cover a parallel task's
        // required deliverables (both directions), otherwise added files can collide.
        for (const sa of aScopes) {
          for (const fb of b.scheduled.declaredFiles) {
            if (isPathInAllowedScopes(fb, [sa])) overlappingScopes.push(`${sa} 覆盖 #${b.rawKey} 声明文件 ${fb}`)
          }
        }
        for (const sb of bScopes) {
          for (const fa of a.scheduled.declaredFiles) {
            if (isPathInAllowedScopes(fa, [sb])) overlappingScopes.push(`${sb} 覆盖 #${a.rawKey} 声明文件 ${fa}`)
          }
        }
        if (overlappingScopes.length > 0) {
          errors.push({
            code: 'OVERLAPPING_ALLOWED_SCOPES',
            taskId: `${a.rawKey},${b.rawKey}`,
            message: `并行任务 #${a.rawKey} 与 #${b.rawKey} 的 allowedScopes/声明文件存在冲突 [${[...new Set(overlappingScopes)].join(', ')}]，但彼此没有依赖顺序；请改为互斥目录范围或声明串行依赖`,
          })
        }
      }
    }

    // Acceptance-command satisfiability: each command must be satisfiable from
    // this task's + its dependency closure's declared files (or pre-existing workspace files).
    for (const d of draftTasks) {
      const closureIds = [d.scheduled.id, ...(ancestors.get(d.scheduled.id) ?? [])]
      const closureDeclaredFiles = closureIds.flatMap(id => draftById.get(id)?.scheduled.declaredFiles ?? [])
      errors.push(...checkTaskAcceptanceSatisfiability({
        taskId: d.rawKey,
        commands: d.contract.acceptance.commands,
        closureDeclaredFiles,
        existingFiles: input.existingFiles,
        techStack,
      }))
    }
  }

  // Requirement coverage check (including auto-derived spec section requirements)
  const coveredReqIds = new Set(draftTasks.flatMap(d => d.contract.requirementIds))
  const derivedSpecReqs = deriveSpecRequirements(specText)
  const reqValidation = mergeAndValidateSpecRequirements(requirements, derivedSpecReqs, coveredReqIds)
  errors.push(...reqValidation.errors)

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

  // Schema-First cross-stack contract guard (2A):
  // If a plan has both backend and frontend tasks that can run in parallel (no dependency
  // edge between them), they MUST share a common upstream contract/schema ancestor task
  // (e.g. docs/api-contract.md, openapi.json, shared/types.ts) to prevent cross-stack drift.
  if (sortedScheduled.length === draftTasks.length) {
    const isContractTask = (d: typeof draftTasks[number]) =>
      d.scheduled.declaredFiles.some(f => CONTRACT_FILE_RE.test(f.replace(/\\/g, '/')))
      || (d.scheduled.declaredFiles.length > 0 && CONTRACT_DESC_RE.test(d.scheduled.description))
    const isBackendCodeTask = (d: typeof draftTasks[number]) => {
      if (isContractTask(d)) return false
      const scopes = d.contract.capabilities.allowedScopes ?? []
      const hasBe = d.scheduled.declaredFiles.some(f => BACKEND_FILE_RE.test(f))
        || scopes.some(s => /^(?:backend|server|api|app)\//i.test(s))
      const hasFe = d.scheduled.declaredFiles.some(f => FRONTEND_FILE_RE.test(f))
        || scopes.some(s => /^(?:frontend|client|web)\//i.test(s))
      return hasBe && !hasFe
    }
    const isFrontendCodeTask = (d: typeof draftTasks[number]) => {
      if (isContractTask(d)) return false
      const scopes = d.contract.capabilities.allowedScopes ?? []
      const hasFe = d.scheduled.declaredFiles.some(f => FRONTEND_FILE_RE.test(f))
        || scopes.some(s => /^(?:frontend|client|web)\//i.test(s))
      const hasBe = d.scheduled.declaredFiles.some(f => BACKEND_FILE_RE.test(f))
        || scopes.some(s => /^(?:backend|server|api|app)\//i.test(s))
      return hasFe && !hasBe
    }

    const backendTasks = draftTasks.filter(isBackendCodeTask)
    const frontendTasks = draftTasks.filter(isFrontendCodeTask)

    if (backendTasks.length > 0 && frontendTasks.length > 0) {
      const uncontractedPairs: string[] = []
      for (const fe of frontendTasks) {
        const feAnc = ancestors.get(fe.scheduled.id) ?? new Set<string>()
        for (const be of backendTasks) {
          const beAnc = ancestors.get(be.scheduled.id) ?? new Set<string>()
          if (feAnc.has(be.scheduled.id) || beAnc.has(fe.scheduled.id)) continue
          let hasSharedContractAncestor = false
          for (const ancId of feAnc) {
            if (!beAnc.has(ancId)) continue
            const ancDraft = draftById.get(ancId)
            if (ancDraft && isContractTask(ancDraft)) {
              hasSharedContractAncestor = true
              break
            }
          }
          if (!hasSharedContractAncestor) {
            uncontractedPairs.push(`#${be.rawKey} ↔ #${fe.rawKey}`)
          }
        }
      }
      if (uncontractedPairs.length > 0) {
        errors.push({
          code: 'MISSING_CROSS_STACK_CONTRACT',
          message: `并行前后端任务 [${uncontractedPairs.join('、')}] 缺少共同的前置共享接口契约任务（如 docs/api-contract.md、openapi.json 或共享 types 文件）或串行依赖；请新增前置契约任务并让前后端共同依赖它，或让前端依赖后端接口任务`,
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

  return {
    ok: true,
    plan: {
      techStack,
      requirements: reqValidation.requirements,
      tasks: orderedTasks,
    },
  }
}

export {
  parseArchitectPlanOutput,
  formatAgentCapabilityTable,
  buildArchitectPlanPrompt,
  buildArchitectRepairPrompt,
} from './architect-plan-prompts'
