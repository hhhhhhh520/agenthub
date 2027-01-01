/**
 * Explicit user-intent entry points (Phase 2.10 P0 control-flow convergence).
 *
 * Pure deterministic classifiers live here so the chat route (`create_agent`)
 * and the state-machine decision point (`resume_execution` / `confirm_execution`)
 * share one entry instead of scattering regex patches and post-hoc guards.
 */
import type { Action, State } from '@/lib/contracts/state-machine-spec'
import { isExplicitPlanApproval } from './alignment/plan-protocol'

export type ExplicitIntent =
  | 'create_agent'
  | 'confirm_requirements'
  | 'confirm_execution'
  | 'resume_execution'
  | null

const SOFTWARE_CONTEXT_RE = /(?:前后端|前端|后端|数据库|接口|fastapi|flask|django|express|react|vue|vite|sqlite|pytest|vitest)/i
const APP_ARTIFACT_SUFFIX_RE = /^\s*(?:["”'’）)]*\s*)?(?:web\s*)?(?:应用|网站|项目|系统|小程序|服务|页面|前端|后端|代码|仓库|app)\b/i
const RBAC_DOMAIN_RE = /(?:权限|权限管理|用户角色|角色管理|角色权限|访问控制|鉴权|菜单|表结构|数据模型|登录|rbac)/i

/**
 * 判断消息是否是"创建 Agent"意图（chat route 的路由启发式）。
 *
 * 严格约束：
 * 1. 创建动词与 Agent/智能体/助手 必须在同一分句构成直接动宾关系（排除“创建可运行代码…实现手机选购助手”跨子句误判）；
 * 2. 目标词后紧接“Web 应用/网站/项目/系统/小程序/App”等软件产物时属于开发业务系统，不是添加平台角色；
 * 3. 包含“可运行代码/验收命令/EVAL_SPEC”等项目实施规格，或目标仅是泛化的“XX助手”且伴随前后端技术栈描述时，一律走编排流程。
 */
export function isCreateAgentIntent(message: string): boolean {
  if (!message) return false
  const text = message.trim()
  if (!text) return false

  // 含项目规格或明确要求产出可运行代码时，必然是开发任务而非新建 Agent 配置
  if (/可运行代码|验收命令|EVAL_SPEC/i.test(text)) return false

  const clauses = text.split(/[。！？!?\r\n；;]+/)
  for (const clause of clauses) {
    const trimmed = clause.trim()
    if (!trimmed) continue

    // 英文显式句式：create/add a [role] agent（\b 词边界排除 AgentHub / helloAgent）
    const enMatch = /\b(?:create|add)\s+(?:a\s+|an\s+|the\s+|new\s+)?(?:[a-z0-9_-]+\s+){0,3}agent\b/i.exec(trimmed)
    if (enMatch) {
      const rest = trimmed.slice(enMatch.index + enMatch[0].length)
      if (!/^\s+(?:app|application|website|project|system|service|repo|repository)\b/i.test(rest)) {
        return true
      }
    }

    // 中文显式动宾句式：创建/新建/添加 + (量词/简短修饰语，不含“代码/文件/项目/实现”等词) + (智能体|agent|角色|助手)
    const zhMatch = /(?:创建|新建|添加|新增|帮我建|建一?个)\s*(?:一?[个名位]\s*)?(?:新的?\s*)?([a-z0-9_\-\u4e00-\u9fa5\s]{0,16}?)(智能体|\bagent\b|角色|助手)/i.exec(trimmed)
    if (!zhMatch) continue

    const modifier = zhMatch[1] || ''
    const targetNoun = zhMatch[2] || ''
    const afterTarget = trimmed.slice(zhMatch.index + zhMatch[0].length)

    // 修饰语中若已经出现代码/文件/目录/实现等宾语或二次动词，说明“创建”修饰的不是后面的角色词
    if (/代码|文件|目录|项目|应用|网站|系统|接口|组件|页面|脚本|实现|开发|复刻|编写/.test(modifier)) {
      continue
    }
    // RBAC / 用户角色权限管理类业务需求，不是在 AgentHub 平台添加 Agent 角色
    if (targetNoun === '角色' && (RBAC_DOMAIN_RE.test(trimmed) || /用户/.test(modifier))) {
      continue
    }
    // 目标词后面紧跟“Web 应用 / 项目 / 网站”等软件形态词 -> 是在开发一个“XX助手应用”
    if (APP_ARTIFACT_SUFFIX_RE.test(afterTarget)) {
      continue
    }
    // 仅命中模糊词“助手”（未显式说 Agent/智能体/角色）且上下文带有前后端开发技术栈 -> 开发业务助手项目
    if (targetNoun === '助手' && SOFTWARE_CONTEXT_RE.test(text)) {
      continue
    }

    return true
  }

  return false
}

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

/** Single deterministic classification entry used by route + decision point. */
export function classifyExplicitIntent(message: string): ExplicitIntent {
  if (!message) return null
  const text = message.trim()
  if (!text) return null
  if (isCreateAgentIntent(text)) return 'create_agent'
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
  const isAlignmentApprovalState = ctx.state === 'align_arch' || ctx.state === 'align_qa'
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
