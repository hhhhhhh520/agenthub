/**
 * Pure alignment protocol rules: code-task detection, verify-task prompt builder,
 * deterministic plan ID fingerprinting, explicit approval matching, and replan counting.
 * Zero DB / filesystem / subprocess I/O.
 */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ScheduledTask } from '@/lib/orchestrator/scheduler'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '../review'
import { VERIFY_RESULT_FAIL, VERIFY_RESULT_PASS, VERIFY_TARGETS_PREFIX } from '@/lib/contracts/verification-spec'
import { buildBrowserSmokeVerifyGuidance } from '@/lib/contracts/browser-smoke-spec'
import { buildLintVerifyGuidance } from '@/lib/contracts/project-lint-gate'

export function sendStopped(sendEvent: SendEvent) {
  sendEvent({ agentId: 'orchestrator', type: 'text', content: '执行已停止' })
  sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
}

/** ISSUE-008: 代码文件后缀,用于识别代码任务(自动触发验证) */
const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|c|cc|cpp|h|hpp|cs|php|sh|html|css|scss|less|vue|svelte|sql|kt|swift|lua|pl|dart|scala)$/i
const CODE_EXT_IN_TEXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|c|cc|cpp|h|hpp|cs|php|sh|html|css|scss|less|vue|svelte|sql|kt|swift|lua|pl|dart|scala)(?=$|[\s，。、；;：:）)》」"'\`\]/])/i

/** 判断任务是否为代码任务:声明文件含代码后缀,或任务描述提到代码文件 */
export function isCodeTask(task: { description: string; declaredFiles: string[] }): boolean {
  if (task.declaredFiles.some(f => CODE_EXT_RE.test(f))) return true
  return CODE_EXT_IN_TEXT_RE.test(task.description)
}

/** 构造验证任务描述:列出待验证代码任务及产出文件(依赖结果经 <dependency> 块注入) */
export function buildVerifyDescription(codeTasks: Array<{ id?: string; description: string; declaredFiles: string[] }>): string {
  const lines = codeTasks.map(t => {
    const idTag = t.id ? `[${t.id}] ` : ''
    return `- ${idTag}${t.description}${t.declaredFiles.length > 0 ? `（产出文件：${t.declaredFiles.join('、')}）` : ''}`
  })
  const browserSmokeScript = resolve(/*turbopackIgnore: true*/ process.cwd(), 'scripts', 'browser-smoke.mjs')
  const browserGuidance = buildBrowserSmokeVerifyGuidance(codeTasks, browserSmokeScript)
  const lintGuidance = buildLintVerifyGuidance(codeTasks)
  return [
    `[系统验证任务] 验证以下代码任务的产出物是否真实可用。请逐项实际检查产出文件（是否存在、语法是否正确、能否运行），不要修改任何文件，只检查并报告：`,
    lines.join('\n'),
    ...(lintGuidance ? [lintGuidance] : []),
    ...(browserGuidance ? [browserGuidance] : []),
    `逐项说明检查结果。优先调用 MCP 工具 submit_task_result 提交权威结论（传 verify_result: "PASS" 或 "FAIL"、summary；若不通过，在 blocked_targets 中仅列出需要修改的最小失配上游任务集合）。`,
    `同时请在正文末尾保留文本兜底标记：若不通过（FAIL），最后一行之前附加一行结构化定位：`,
    `${VERIFY_TARGETS_PREFIX} {"failedTasks":[{"taskId":"<失配任务ID>","reason":"<具体失配原因与修复要求>","files":["<涉及文件>"]}]}`,
    `最后一行只输出 ${VERIFY_RESULT_PASS} 或 ${VERIFY_RESULT_FAIL} 之一，不要加标点、代码块或其它文字；全部通过用 PASS，有任何问题用 FAIL。`,
  ].join('\n')
}

/**
 * 计划 ID：任务 ID 集合的稳定指纹（P2-04）。
 * 不引入 schema 字段：plan ID 写进架构师计划消息的可见编号行；恢复时按当前任务集重算。
 */
export function buildPlanId(taskIds: string[]): string {
  return createHash('sha256')
    .update([...taskIds].sort().join('\0'))
    .digest('hex')
    .slice(0, 16)
}

export const PLAN_MARKER_PREFIX = '计划编号：plan-'
export const PLAN_APPROVAL_PREFIX = '[PLAN_APPROVED]plan-'
export const STEER_MESSAGE_PREFIX = '[运行中插话]'

export function isSteerMessage(rawContent: string | null | undefined): boolean {
  return typeof rawContent === 'string' && rawContent.trimStart().startsWith(STEER_MESSAGE_PREFIX)
}

const PLAN_APPROVAL_TEXTS = new Set([
  '执行',
  '确认执行',
  '确认并执行',
  '确认开始执行',
  '确认并开始执行',
  '确认开始',
  '确认方案',
  '确认方案并执行',
  '确认无误',
  '确认',
  '同意',
  '同意执行',
  '同意并执行',
  '同意开始执行',
  '同意并开始执行',
  '批准',
  '批准执行',
  '批准并执行',
  '批准开始执行',
  '批准并开始执行',
  '开始执行',
  '按计划执行',
  '可以执行',
  '继续执行',
  '没问题',
  '好的',
  '可以',
  'ok',
  'okay',
  'approve',
  'approved',
  'confirm',
  'confirmexecution',
])

export function formatPlanMessage(planSummary: string, planId: string): string {
  return `${planSummary}\n\n回复「确认执行」批准该计划。\n\n> ${PLAN_MARKER_PREFIX}${planId}`
}

/** 结构化确认只认明确肯定短语；否定/修改/提问即使包含“执行”也不能当批准。 */
export function isExplicitPlanApproval(message: string): boolean {
  const normalized = message
    .trim()
    .toLowerCase()
    .replace(/[\s，。！!、；;：:,.]/g, '')
  return PLAN_APPROVAL_TEXTS.has(normalized)
}

export interface PlanMessageLike {
  role: string
  agentId?: string | null
  rawContent: string
}

export function findPlanMessageIndex(messages: PlanMessageLike[], planId: string): number {
  const marker = `${PLAN_MARKER_PREFIX}${planId}`
  let found = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'agent' && m.agentId === '架构师' && m.rawContent.endsWith(marker)) found = i
  }
  return found
}

export function findApprovalRecordIndex(messages: PlanMessageLike[], planId: string): number {
  const marker = `${PLAN_APPROVAL_PREFIX}${planId}`
  let found = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'system' && m.rawContent === marker) found = i
  }
  return found
}

export function findLastUserIndex(messages: PlanMessageLike[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !isSteerMessage(messages[i].rawContent)) return i
  }
  return -1
}

/**
 * Scope message history to the current planning round by slicing after the most
 * recent `[PLAN_APPROVED]` marker whenever a subsequent substantive user message
 * exists (prevents Round 1 requirements / PM summaries from polluting Round 2).
 */
export function sliceHistorySinceLastApproval(
  history: PlanMessageLike[],
  currentMessage?: string,
): PlanMessageLike[] {
  let lastApprovalIdx = -1
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.role === 'system' && m.rawContent.startsWith(PLAN_APPROVAL_PREFIX)) {
      lastApprovalIdx = i
      break
    }
  }
  if (lastApprovalIdx < 0) return history
  const tail = history.slice(lastApprovalIdx + 1)
  const hasSubstantiveUserInTail = tail.some(
    m => m.role === 'user' && !isSteerMessage(m.rawContent) && !isExplicitPlanApproval(m.rawContent) && m.rawContent.trim().length > 0,
  )
  const trimmedCurrent = (currentMessage || '').trim()
  const hasSubstantiveCurrent = Boolean(
    trimmedCurrent && !isSteerMessage(trimmedCurrent) && !isExplicitPlanApproval(trimmedCurrent),
  )
  return hasSubstantiveUserInTail || hasSubstantiveCurrent ? tail : history
}

/**
 * Build the structured requirement text passed to the architect planner so that:
 * - Single-turn initial plans pass the original user message unchanged.
 * - `align_pm -> align_decompose` includes the original requirement, PM's summary, and user's answers.
 * - `align_arch -> align_decompose` includes revision feedback from the user's latest message.
 * - `done -> align_decompose` focuses on the new requirement in `currentMessage` instead of turn 1.
 * - Multi-round sessions scope after the last `[PLAN_APPROVED]` boundary so Round 1 never pollutes Round 2.
 * - Mid-flight steer notes (`[运行中插话]`) are never confused with requirement messages.
 */
export function buildArchitectRequestContext(params: {
  history: PlanMessageLike[]
  currentMessage: string
  isReplan: boolean
  sourcePhase?: string
}): string {
  const { history, currentMessage, isReplan, sourcePhase } = params
  const trimmedCurrent = currentMessage.trim()
  const scopedHistory = sliceHistorySinceLastApproval(history, trimmedCurrent)
  const userMsgs = scopedHistory.filter(m => m.role === 'user' && !isSteerMessage(m.rawContent) && m.rawContent.trim().length > 0)

  if (sourcePhase === 'done' && trimmedCurrent) {
    return trimmedCurrent
  }

  if (isReplan) {
    const latestUser = [...userMsgs].reverse().find(m => !isExplicitPlanApproval(m.rawContent))
    const fallbackFirst = userMsgs[0]?.rawContent.trim() || ''
    const base = latestUser?.rawContent.trim() || trimmedCurrent || fallbackFirst
    if (fallbackFirst && base !== fallbackFirst && base.length < 40) {
      return `${fallbackFirst}\n\n## 用户补充 / 重拆说明\n${base}`
    }
    return base
  }

  const firstUser = userMsgs[0]?.rawContent.trim() || trimmedCurrent
  if (!firstUser) return trimmedCurrent

  // Find latest PM confirmation message within this round (if any)
  const latestPm = [...scopedHistory]
    .reverse()
    .find(m => m.role === 'agent' && m.agentId === '产品经理' && m.rawContent.trim().length > 0)

  // Collect subsequent user messages after the first one (excluding trivial confirmations like "确认")
  const followUps: string[] = []
  for (let i = 1; i < userMsgs.length; i++) {
    const text = userMsgs[i].rawContent.trim()
    if (!text || text === firstUser || isExplicitPlanApproval(text)) continue
    followUps.push(text)
  }
  if (
    trimmedCurrent
    && trimmedCurrent !== firstUser
    && !isExplicitPlanApproval(trimmedCurrent)
    && !isSteerMessage(trimmedCurrent)
    && !followUps.includes(trimmedCurrent)
  ) {
    followUps.push(trimmedCurrent)
  }

  if (!latestPm && followUps.length === 0) {
    return firstUser
  }

  const sections: string[] = [firstUser]
  if (latestPm) {
    const pmExcerpt = latestPm.rawContent.trim().slice(0, 4000)
    sections.push(`## 产品经理确认的需求整理\n${pmExcerpt}`)
  }
  if (followUps.length > 0) {
    const recentFollowUps = followUps.slice(-5).map((item, idx) => `${idx + 1}. ${item}`).join('\n')
    sections.push(`## 用户后续补充与修改意见（务必采纳并覆盖此前方案中的冲突点）\n${recentFollowUps}`)
  }
  return sections.join('\n\n')
}

function parseStringArray(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export interface RecoveryTask {
  id: string
  description: string
  assignedAgentId?: string | null
  dependencies?: string | null
  declaredFiles?: string | null
  outputSchema?: string | null
}

export function toScheduledTask(task: RecoveryTask, agents: AgentConfig[]): ScheduledTask {
  return {
    id: task.id,
    description: task.description,
    assignedAgent: agents.find(a => a.id === task.assignedAgentId)?.name || task.assignedAgentId || '未分配',
    dependencies: parseStringArray(task.dependencies),
    declaredFiles: parseStringArray(task.declaredFiles),
    outputSchema: task.outputSchema ?? undefined,
    batch: 0,
  }
}

/** replan 硬停：连续拆解失败达到该轮数后不再烧 LLM 调用，直接转人工。 */
export const MAX_REPLAN_ROUNDS = 3

export interface ReplanHistoryEntry {
  role: string
  agentId?: string | null
  rawContent: unknown
}

/**
 * 数连续 [REPLAN] 轮数：倒序走历史，遇到成功产出的架构师计划消息、计划审批记录
 * 或首个非 [REPLAN] 的 orchestrator 消息即停并归零，避免跨轮永久累计。
 */
export function countConsecutiveReplans(history: ReplanHistoryEntry[]): number {
  let n = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    const raw = typeof m.rawContent === 'string' ? m.rawContent : ''
    if (m.role === 'agent' && m.agentId === '架构师') break
    if (m.role === 'system' && raw.startsWith(PLAN_APPROVAL_PREFIX)) break
    if (m.role !== 'orchestrator') continue
    if (raw.startsWith('[REPLAN]')) n++
    else break
  }
  return n
}

/** 判断上一次规划结果是否为失败重拆（成功产出的架构师方案或计划审批会将其重置为 false）。 */
export function isLastPlanningOutcomeReplan(history: ReplanHistoryEntry[]): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    const raw = typeof m.rawContent === 'string' ? m.rawContent : ''
    if (m.role === 'agent' && m.agentId === '架构师') return false
    if (m.role === 'system' && raw.startsWith(PLAN_APPROVAL_PREFIX)) return false
    if (m.role === 'orchestrator') {
      return raw.startsWith('[REPLAN]') || raw.startsWith('[REPLAN-EXHAUSTED]')
    }
  }
  return false
}
