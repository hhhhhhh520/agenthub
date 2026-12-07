import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { executeSingleAgent, callLLMForAnalysis, analyzeScene, generateRoles, decomposeTasks, parseJSON, formatArchitectPlan } from '@/lib/orchestrator'
import { TimeoutError } from '@/lib/orchestrator/timeout'
import { PM_CONFIRMATION_PROMPT, buildAgentQuestionPrompt } from '@/lib/orchestrator/prompts'
import { topologicalSort, type ScheduledTask } from '@/lib/orchestrator/scheduler'
import { handleExecution } from './execution'
import type { SendEvent } from './review'
import type { AgentConfig } from '@/lib/adapter/types'
import { stateFromSession, transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import { VERIFY_RESULT_FAIL, VERIFY_RESULT_PASS, VERIFY_TARGETS_PREFIX } from '@/lib/execution/verification'
import { appendTrace } from '@/lib/execution/trace'
import {
  deriveTaskContractFromTask,
  saveTaskContract,
  type TaskContract,
} from '@/lib/contracts/task-contract'
import {
  buildArchitectPlanPrompt,
  buildArchitectRepairPrompt,
  compilePlan,
  parseArchitectPlanOutput,
  validateTaskAssignment,
} from './plan-compiler'

function sendStopped(sendEvent: SendEvent) {
  sendEvent({ agentId: 'orchestrator', type: 'text', content: '执行已停止' })
  sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
}

/** ISSUE-008: 代码文件后缀,用于识别代码任务(自动触发验证) */
const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|c|cc|cpp|h|hpp|cs|php|sh|html|css|scss|less|vue|svelte|sql|kt|swift|lua|pl|dart|scala)$/i

/** 判断任务是否为代码任务:声明文件含代码后缀,或任务描述提到代码文件 */
export function isCodeTask(task: { description: string; declaredFiles: string[] }): boolean {
  if (task.declaredFiles.some(f => CODE_EXT_RE.test(f))) return true
  return CODE_EXT_RE.test(task.description)
}

/** 构造验证任务描述:列出待验证代码任务及产出文件(依赖结果经 <dependency> 块注入) */
export function buildVerifyDescription(codeTasks: Array<{ id?: string; description: string; declaredFiles: string[] }>): string {
  const lines = codeTasks.map(t => {
    const idTag = t.id ? `[${t.id}] ` : ''
    return `- ${idTag}${t.description}${t.declaredFiles.length > 0 ? `（产出文件：${t.declaredFiles.join('、')}）` : ''}`
  })
  return [
    `[系统验证任务] 验证以下代码任务的产出物是否真实可用。请逐项实际检查产出文件（是否存在、语法是否正确、能否运行），不要修改任何文件，只检查并报告：`,
    lines.join('\n'),
    `逐项说明检查结果。如果验证不通过（FAIL），请在最后一行之前附加一行结构化定位（仅列出需要修改的最小失配任务集合，不要把无问题的上游任务一并列入）：`,
    `${VERIFY_TARGETS_PREFIX} {"failedTasks":[{"taskId":"<失配任务ID>","reason":"<具体失配原因与修复要求>","files":["<涉及文件>"]}]}`,
    `最后一行必须只输出 ${VERIFY_RESULT_PASS} 或 ${VERIFY_RESULT_FAIL} 之一，不要加标点、代码块或其它文字；全部通过用 PASS，有任何问题用 FAIL。`,
  ].join('\n')
}

/**
 * 计划 ID：任务 ID 集合的稳定指纹（P2-04）。
 * 不引入 schema 字段：plan ID 写进架构师计划消息的可见编号行；恢复时按当前任务集重算，
 * 只有同一任务集的计划消息才能作为执行依据。描述修改不改变任务身份，任务增删/重拆会改变。
 */
export function buildPlanId(taskIds: string[]): string {
  return createHash('sha256')
    .update([...taskIds].sort().join('\0'))
    .digest('hex')
    .slice(0, 16)
}

const PLAN_MARKER_PREFIX = '计划编号：plan-'
const PLAN_APPROVAL_PREFIX = '[PLAN_APPROVED]plan-'

/** 只有这些明确肯定文本能生成结构化批准记录；拒绝/澄清/修改不会命中。 */
const PLAN_APPROVAL_TEXTS = new Set([
  '执行',
  '确认执行',
  '确认',
  '同意',
  '同意执行',
  '批准',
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
])

function formatPlanMessage(planSummary: string, planId: string): string {
  return `${planSummary}\n\n回复「确认执行」批准该计划。\n\n> ${PLAN_MARKER_PREFIX}${planId}`
}

/** 结构化确认只认明确肯定短语；否定/修改/提问即使包含“执行”也不能当批准。 */
export function isExplicitPlanApproval(message: string): boolean {
  const normalized = message
    .trim()
    .toLowerCase()
    // 问号保留：`执行？` 是询问，不是明确批准；感叹号/句号等语气标点可忽略。
    .replace(/[\s，。！、；;：:,.]/g, '')
  return PLAN_APPROVAL_TEXTS.has(normalized)
}

function findApprovalRecordIndex(messages: PlanMessageLike[], planId: string): number {
  const marker = `${PLAN_APPROVAL_PREFIX}${planId}`
  let found = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'system' && m.rawContent === marker) found = i
  }
  return found
}

function findLastUserIndex(messages: PlanMessageLike[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return i
  }
  return -1
}

/**
 * 用户明确批准当前计划时，落一条绑定 plan ID 的结构化记录。
 * 不放宽 gate：记录写失败/未写时 ensureExecutableState 仍会拒绝执行。
 */
export async function recordPlanApproval(sessionId: string, message: string): Promise<boolean> {
  if (!isExplicitPlanApproval(message)) return false
  const [tasks, messages] = await Promise.all([
    prisma.task.findMany({ where: { sessionId }, select: { id: true } }),
    prisma.message.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'asc' },
      select: { role: true, agentId: true, rawContent: true },
    }),
  ])
  if (tasks.length === 0) return false
  const planId = buildPlanId(tasks.map(t => t.id))
  const planIndex = findPlanMessageIndex(messages, planId)
  if (planIndex < 0) return false
  const approvalIndex = findApprovalRecordIndex(messages, planId)
  const latestUserIndex = findLastUserIndex(messages)
  if (approvalIndex > planIndex && approvalIndex >= latestUserIndex) return true
  await prisma.message.create({
    data: { role: 'system', rawContent: `${PLAN_APPROVAL_PREFIX}${planId}`, sessionId },
  })
  return true
}

interface PlanMessageLike {
  role: string
  agentId?: string | null
  rawContent: string
}

function findPlanMessageIndex(messages: PlanMessageLike[], planId: string): number {
  const marker = `${PLAN_MARKER_PREFIX}${planId}`
  let found = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'agent' && m.agentId === '架构师' && m.rawContent.endsWith(marker)) found = i
  }
  return found
}

function parseStringArray(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

interface RecoveryTask {
  id: string
  description: string
  assignedAgentId?: string | null
  dependencies?: string | null
  declaredFiles?: string | null
  outputSchema?: string | null
}

function toScheduledTask(task: RecoveryTask, agents: AgentConfig[]): ScheduledTask {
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

/**
 * PM 需求确认。仅被 LLM 决策路径（chat-router align_confirm）调用。
 * P4 T1: opts.recordTrace 透传给内部 transitionPhase——决策点已记 align_confirm,默认抑制(false);
 * 决策点 append 失败时 chat-router 传 true 兜底补记,防丢审计。
 */
export async function handlePMConfirm(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  opts?: { recordTrace?: boolean }
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  let currentAgents = agents

  if (currentAgents.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'status', content: '正在分析任务并组建团队...' })
    try {
      const scene = await analyzeScene(message, sessionId)
      const agentConfigs = await generateRoles(scene.type, scene.description, sessionId)

      for (const config of agentConfigs) {
        const existing = await prisma.agent.findUnique({ where: { name: config.name } })
        const name = existing ? `${config.name}_${Date.now().toString(36).slice(-4)}` : config.name
        const agent = await prisma.agent.create({
          data: { name, expertise: config.expertise, systemPrompt: config.systemPrompt, platform: config.platform, capabilities: '[]', accentColor: '#6366f1', isPreset: false },
        })
        await prisma.sessionMember.create({ data: { sessionId, agentId: agent.id } })
      }

      const members = await prisma.sessionMember.findMany({ where: { sessionId }, include: { agent: true } })
      currentAgents = members.map(m => m.agent)
      const names = currentAgents.map(a => a.name).join('、')
      sendEvent({ agentId: 'orchestrator', type: 'text', content: `已组建团队：${names}` })
    } catch {
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return
      }
      sendEvent({ agentId: 'orchestrator', type: 'error', content: '组建团队失败，请重试或手动添加 Agent' })
      return
    }
  }

  // P4 T1: recordTrace 默认 false(handlePMConfirm 仅 LLM 决策路径调用,决策点已记 align_confirm);
  // 决策点 append 失败时 chat-router 传 true 兜底补记
  const phase = await transitionPhase(sessionId, 'align_confirm', { recordTrace: opts?.recordTrace ?? false })
  if (!phase.ok) {
    const msg = `进入需求确认状态失败：${phase.reason ?? '未知错误'}，请重试。`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 提示落库失败不掩盖 phase 失败；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return
  }
  sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'alignment' })

  const pmPrompt = PM_CONFIRMATION_PROMPT.replace('{userMessage}', message)
  const pmAgent = currentAgents.find(a => a.name === '产品经理')

  if (pmAgent) {
    const session = await prisma.session.findUnique({ where: { id: sessionId } })
    const workDir = session?.projectDir && session.projectDir.trim()
      ? session.projectDir.trim()
      : process.cwd()

    // 从 SessionMember 读取 cliSessionId 用于会话恢复
    const member = await prisma.sessionMember.findUnique({
      where: { sessionId_agentId: { sessionId, agentId: pmAgent.id } },
    })

    try {
      const { result } = await executeSingleAgent(
        { name: pmAgent.name, systemPrompt: pmAgent.systemPrompt, platform: pmAgent.platform, model: pmAgent.model, baseUrl: pmAgent.baseUrl, apiKey: pmAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: pmAgent.id, tools: pmAgent.tools, sessionId: member?.cliSessionId || undefined },
        pmPrompt,
        '',  // 不传 context，CLI 通过 session 恢复管理历史
        (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
        sessionId,
        workDir
      )
      await prisma.message.create({ data: { role: 'agent', rawContent: result, sessionId, agentId: '产品经理' } })
      sendEvent({ agentId: '产品经理', type: 'done', content: result })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'pm_confirm' })
    } catch {
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return
      }
      sendEvent({ agentId: 'orchestrator', type: 'error', content: '需求确认失败，请重试' })
    }
  } else {
    sendEvent({ agentId: '产品经理', type: 'status', content: '正在确认需求...' })
    try {
      // Build prompt with system context since callLLMForAnalysis doesn't support systemPrompt
      const systemContext = '你是一位经验丰富的产品经理，擅长需求分析和产品设计。请根据用户描述，整理出清晰的需求文档。'
      const enhancedPrompt = `${systemContext}\n\n---\n\n${pmPrompt}`
      const result = await callLLMForAnalysis(enhancedPrompt, sessionId)
      await prisma.message.create({ data: { role: 'agent', rawContent: result, sessionId, agentId: '产品经理' } })
      sendEvent({ agentId: '产品经理', type: 'done', content: result })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'pm_confirm' })
    } catch {
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return
      }
      sendEvent({ agentId: 'orchestrator', type: 'error', content: '需求确认失败，请重试' })
    }
  }
}

/** replan 硬停：连续拆解失败达到该轮数后不再烧 LLM 调用，直接转人工（与 MAX_CORRECTION_RETRIES 同量级）。 */
export const MAX_REPLAN_ROUNDS = 3

export interface ReplanHistoryEntry {
  role: string
  rawContent: unknown
}

/** 数连续 [REPLAN] 轮数：倒序走历史，首个非 [REPLAN] 的 orchestrator 消息即停（成功轮清零）。
 * '[REPLAN-EXHAUSTED]' 刻意不命中 '[REPLAN]'——硬停后用户发新输入进来时计数清零自动恢复，不死锁。 */
export function countConsecutiveReplans(history: ReplanHistoryEntry[]): number {
  let n = 0
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.role !== 'orchestrator') continue
    if (typeof m.rawContent === 'string' && m.rawContent.startsWith('[REPLAN]')) n++
    else break
  }
  return n
}

/**
 * 架构师拆解任务。返回 true=成功(任务全建 + phase 推进), false=0 任务或拆解超时(未写 phase,调用方应中止)。
 * P2 待办④: 0 任务时不把 phase 空转 align_arch(旧代码顶部先 transitionPhase,0 任务也停在对齐态)——
 * phase 转移到拆解成功且任务全建之后,0 任务持久化 [REPLAN] 标记 + 等用户重述;拆解超时同样中止。
 * P4 T1: opts.recordTrace 透传给内部 transitionPhase——LLM 决策路径(chat-router)传 false(决策点已记)；
 * 代码驱动路径(transitionToExecution 0-task 补拆)省略即 true(默认补记)。
 */
export async function handleArchitectPlan(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  opts?: { recordTrace?: boolean }
): Promise<boolean> {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }
  const history = await prisma.message.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } })
  // P2 待办④: 上一轮拆解 0 任务([REPLAN] 标记)时用最新 user 重述,否则用首条需求——
  // 否则重述只进 orchestrator 上下文,架构师拆的仍是冻结旧需求,无限重述零进展(审查抓出)
  const lastOrch = [...history].reverse().find(m => m.role === 'orchestrator')
  const lastOrchText = String(lastOrch?.rawContent ?? '')
  // EXHAUSTED 也按重述选最新 user 消息（否则复活尝试拆的仍是冻结首条需求，重蹈 P2④覆辙）
  const isReplan = lastOrch?.role === 'orchestrator' && (lastOrchText.startsWith('[REPLAN]') || lastOrchText.startsWith('[REPLAN-EXHAUSTED]'))
  // replan 硬停：连续失败达上限后不再烧一次 LLM 拆解，直接转人工
  if (countConsecutiveReplans(history) >= MAX_REPLAN_ROUNDS) {
    await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN-EXHAUSTED]连续 ${MAX_REPLAN_ROUNDS} 次未能生成有效任务方案（需求可能超出当前能力或模型不稳定），请手动指定任务分工，或换个说法/模型后重试`, sessionId } })
    sendEvent({ agentId: 'orchestrator', type: 'error', content: `连续 ${MAX_REPLAN_ROUNDS} 次拆解失败，已停止自动重试。请手动指定任务分工，或换个说法/模型后重试。` })
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: '' })
    return false
  }
  const originalRequest = isReplan
    ? [...history].reverse().find(m => m.role === 'user')?.rawContent || message
    : history.find(m => m.role === 'user')?.rawContent || message

function readProjectSpecIfPresent(projectDir?: string | null): string | undefined {
  const dir = projectDir?.trim()
  if (!dir) return undefined
  const candidates = ['EVAL_SPEC.md', 'SPEC.md', 'PRD.md', 'docs/EVAL_SPEC.md']
  for (const name of candidates) {
    try {
      const full = join(/* turbopackIgnore: true */ dir, name)
      if (existsSync(full) && statSync(full).isFile()) {
        return readFileSync(full, 'utf8').slice(0, 12_000)
      }
    } catch {
      // Ignore unreadable spec files
    }
  }
  return undefined
}

const MAX_PLAN_REPAIR_ATTEMPTS = 2

  const archAgent = agents.find(a => a.name === '架构师')
  let scheduledTasks: ScheduledTask[] = []
  const contractsByTaskId = new Map<string, TaskContract>()
  let architectureSummary = ''

  if (archAgent) {
    const session = await prisma.session.findUnique({ where: { id: sessionId } })
    const workDir = session?.projectDir && session.projectDir.trim()
      ? session.projectDir.trim()
      : process.cwd()
    const specText = readProjectSpecIfPresent(session?.projectDir)
    const archPrompt = buildArchitectPlanPrompt({
      requestText: originalRequest,
      specText,
      agents,
    })

    // 从 SessionMember 读取 cliSessionId 用于会话恢复
    const member = await prisma.sessionMember.findUnique({
      where: { sessionId_agentId: { sessionId, agentId: archAgent.id } },
    })

    sendEvent({ agentId: archAgent.name, type: 'status', content: '正在拆解任务与编译契约...' })
    try {
      const { result: firstResult, sessionId: archCliSessionId } = await executeSingleAgent(
        { name: archAgent.name, systemPrompt: archAgent.systemPrompt, platform: archAgent.platform, model: archAgent.model, baseUrl: archAgent.baseUrl, apiKey: archAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: archAgent.id, tools: archAgent.tools, sessionId: member?.cliSessionId || undefined },
        archPrompt,
        '',  // 不传 context，CLI 通过 session 恢复管理历史
        (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
        sessionId,
        workDir
      )

      let currentSessionId = archCliSessionId || member?.cliSessionId || undefined
      let candidateOutput = firstResult
      let preservedArchText = firstResult
      let compiledOk = false
      let lastDiagnostics: string[] = []

      for (let attempt = 0; attempt <= MAX_PLAN_REPAIR_ATTEMPTS; attempt++) {
        try {
          const { architectureMd, rawPlan } = parseArchitectPlanOutput(candidateOutput, parseJSON)
          if (architectureMd) preservedArchText = architectureMd
          const compiled = compilePlan({
            rawPlan,
            requestText: originalRequest,
            specText,
            agents,
          })
          if (compiled.ok) {
            architectureSummary = architectureMd || (preservedArchText !== candidateOutput ? preservedArchText : '')
            scheduledTasks = compiled.plan.tasks.map(t => t.scheduled)
            for (const item of compiled.plan.tasks) {
              contractsByTaskId.set(item.scheduled.id, item.contract)
            }
            compiledOk = true
            break
          }
          lastDiagnostics = compiled.errors.map(e => `[${e.code}] ${e.message}`)
        } catch (parseErr) {
          lastDiagnostics = [`[JSON_PARSE_ERROR] ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`]
        }

        if (attempt >= MAX_PLAN_REPAIR_ATTEMPTS) break
        if (isSessionCancelled(sessionId)) {
          sendStopped(sendEvent)
          return false
        }

        sendEvent({
          agentId: archAgent.name,
          type: 'status',
          content: `任务计划未通过校验，正在由架构师修复 plan.json（${attempt + 1}/${MAX_PLAN_REPAIR_ATTEMPTS}）...`,
        })
        const repairPrompt = buildArchitectRepairPrompt({
          requestText: originalRequest,
          specText,
          architectureText: preservedArchText,
          agents,
          diagnosticErrors: lastDiagnostics,
        })
        const repaired = await executeSingleAgent(
          { name: archAgent.name, systemPrompt: archAgent.systemPrompt, platform: archAgent.platform, model: archAgent.model, baseUrl: archAgent.baseUrl, apiKey: archAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: archAgent.id, tools: archAgent.tools, sessionId: currentSessionId },
          repairPrompt,
          '',
          (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
          sessionId,
          workDir,
        )
        if (repaired.sessionId) currentSessionId = repaired.sessionId
        candidateOutput = repaired.result
      }

      // Phase 2.9: 禁止回退 decomposeTasks() 有损降级！修复耗尽仍不合法必须 fail-closed 报 PLAN_INVALID。
      if (!compiledOk) {
        const reasonText = lastDiagnostics.join('；') || '架构师未输出有效 plan.json'
        const planInvalidMsg = `PLAN_INVALID：任务计划校验未通过，已拒绝创建不完整计划（${reasonText}）`
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN]${planInvalidMsg}`, sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'error', content: planInvalidMsg })
        sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
        return false
      }
    } catch (err) {
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return false
      }
      if (err instanceof TimeoutError) {
        console.error('[TIMEOUT] handleArchitectPlan')
        // 超时轮同样持久化 [REPLAN]：否则计数器看不见超时轮（无限超时零进展），且下一轮 isReplan 失效会拆冻结旧需求
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: '[REPLAN]架构师任务拆解超时，请重试', sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'error', content: '架构师任务拆解超时，请重试' })
        sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
        return false
      }
      const errReason = err instanceof Error ? err.message : String(err)
      const planInvalidMsg = `PLAN_INVALID：架构师拆解失败（${errReason}）`
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN]${planInvalidMsg}`, sessionId } })
      sendEvent({ agentId: 'orchestrator', type: 'error', content: planInvalidMsg })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
      return false
    }
  } else {
    sendEvent({ agentId: '架构师', type: 'status', content: '正在拆解任务...' })
    scheduledTasks = await decomposeTasks(originalRequest, agents.map(a => ({ name: a.name, expertise: a.expertise })), sessionId)
    for (const task of scheduledTasks) {
      const contract = deriveTaskContractFromTask({
        id: task.id,
        description: task.description,
        declaredFiles: task.declaredFiles,
        outputSchema: task.outputSchema ?? null,
      })
      const matchedAgent = agents.find(a => a.name === task.assignedAgent)
      if (matchedAgent) {
        const cap = validateTaskAssignment(contract, matchedAgent)
        if (!cap.ok) {
          const planInvalidMsg = `PLAN_INVALID：${cap.reason}`
          await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN]${planInvalidMsg}`, sessionId } })
          sendEvent({ agentId: 'orchestrator', type: 'error', content: planInvalidMsg })
          sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
          return false
        }
      }
      contractsByTaskId.set(task.id, contract)
    }
  }

  if (scheduledTasks.length === 0) {
    // P2 待办④: 0 任务不把 phase 空转 align_arch——持久化 [REPLAN] 标记 + 发 error + 等用户重述,
    // 返回 false 让调用方(transitionToExecution)中止。标记供下次拆解用最新重述(审查抓出重述不生效)
    await prisma.message.create({ data: { role: 'orchestrator', rawContent: '[REPLAN]未能生成有效任务方案，请重新描述需求或手动指定任务', sessionId } })
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '未能生成有效任务方案，请重新描述需求或手动指定任务' })
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
    return false
  }

  // 拆解可能持续数分钟；落库前再检查一次，取消后不创建半套任务。
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }

  const agentNameToId = new Map(agents.map(a => [a.name, a.id]))
  // ISSUE-008: 执行层强制 verify —— LLM 倾向直接 done 而非 verify,仅靠 prompt 无法改变决策。
  // 拆解出代码任务时自动追加验证任务:依赖全部代码任务,经既有依赖就绪门控在代码完成后自动执行
  // (handleExecution readyTasks 要求 deps 全 completed,verify 自然排在代码任务之后)。
  // verify- 前缀 id 用于识别;redo 路径不新建——若 verify 因依赖
  // 失败被 blocked,execution.ts 的"blocked 依赖补齐自动复活"机制会在 redo 后重新执行它。
  // 多轮对齐条件式：老 verify 仍 pending → 把本轮新代码并入其依赖（去重）；已终结/执行中 →
  // 新建本轮 verify（往终结任务上追加等于漏检）。无新任务时静默无操作。
  const codeTasks = scheduledTasks.filter(t => isCodeTask(t) && !t.id.startsWith('verify-'))
  const verifyAgent = agents.find(a => a.name.includes('测试'))
  let verifyNotice: string | null = null

  // 任务 + verify 必须同事务：中途失败要么全建、要么全不建，避免半套任务
  // （缺 verify 会让代码任务直接收尾，缺任务会让 phase 与任务板不一致）。
  try {
    const contractTraces = new Map<string, string>()
    for (const task of scheduledTasks) {
      const contract = contractsByTaskId.get(task.id)
      if (!contract) continue
      const saved = saveTaskContract(sessionId, contract)
      contractTraces.set(
        task.id,
        appendTrace('[]', {
          ts: new Date().toISOString(),
          event: 'contract',
          message: `v1 sha256:${saved.hash.slice(0, 12)}`,
          contract: {
            contractId: task.id,
            hash: saved.hash,
            version: 1,
            path: saved.path,
          },
        }),
      )
    }

    await prisma.$transaction(async (tx) => {
      for (const task of scheduledTasks) {
        const initialTrace = contractTraces.get(task.id)
        await tx.task.create({
          data: {
            id: task.id,
            description: task.description,
            status: 'pending',
            assignedAgentId: agentNameToId.get(task.assignedAgent) || null,
            sessionId,
            dependencies: JSON.stringify(task.dependencies),
            declaredFiles: JSON.stringify(task.declaredFiles),
            outputSchema: task.outputSchema ?? null,
            ...(initialTrace ? { trace: initialTrace } : {}),
          },
        })
      }

      // P6 T7: verify 维度实验开关——EXPERIMENT_VERIFY=off 只关自动创建(实验 harness),生产默认未设零影响。
      // done 守卫(chat-router.ts:127)天然正交:OFF 下已跳过,ON+no-verify 无 verify 可查。
      if (codeTasks.length > 0 && process.env.EXPERIMENT_VERIFY !== 'off') {
        const existingVerify = await tx.task.findFirst({ where: { sessionId, id: { startsWith: 'verify-' } } })
        const createVerify = (tasks: ScheduledTask[]) =>
          tx.task.create({
            data: {
              id: `verify-${crypto.randomUUID()}`,
              description: buildVerifyDescription(tasks),
              status: 'pending',
              // 优先测试工程师;无则 null,executeTaskBatch 的 findBestAgent 会按"验证/测试"关键词匹配,最终兜底到其他 agent
              assignedAgentId: verifyAgent?.id ?? null,
              sessionId,
              dependencies: JSON.stringify(tasks.map(t => t.id)),
              // 验证任务不产生文件,跳过文件校验(不误报越界);代码任务结果经 <dependency> 块注入
              declaredFiles: '[]',
            },
          })
        if (!existingVerify) {
          await createVerify(codeTasks)
          verifyNotice = `已自动创建验证任务：将验证 ${codeTasks.length} 个代码任务的产出物`
        } else if (existingVerify.status === 'pending') {
          const oldDeps: string[] = JSON.parse(existingVerify.dependencies || '[]')
          const fresh = codeTasks.filter(t => !oldDeps.includes(t.id))
          if (fresh.length > 0) {
            const oldTasks = await tx.task.findMany({ where: { id: { in: oldDeps } } })
            const covered = [
              ...oldTasks.map(t => ({ id: t.id, description: t.description, declaredFiles: JSON.parse(t.declaredFiles || '[]') as string[] })),
              ...fresh,
            ]
            await tx.task.update({
              where: { id: existingVerify.id },
              data: {
                dependencies: JSON.stringify([...oldDeps, ...fresh.map(t => t.id)]),
                description: buildVerifyDescription(covered),
              },
            })
            verifyNotice = `验证任务已扩展：新增 ${fresh.length} 个代码任务纳入验证`
          }
        } else {
          await createVerify(codeTasks)
          verifyNotice = `已自动创建验证任务：将验证 ${codeTasks.length} 个代码任务的产出物`
        }
      }
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const msg = `任务创建失败，未进入执行：${reason}`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 错误提示落库失败不掩盖原始错误；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return false
  }

  if (verifyNotice) {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: verifyNotice })
  }

  // 任务已落库但取消发生在创建过程中：不推进 phase，返回 false；任务保留，
  // 下次 execute 走 ensure/recovery 路径，不会重复拆解。
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }

  // P2-04 F6: 计划展示、plan ID、恢复/实际执行必须覆盖同一任务集。
  // 旧逻辑用 session 全任务算 ID，却只展示本轮 scheduledTasks，旧 pending/blocked 任务会被“顺带批准”。
  // 查询失败时退回本批任务；此时恢复侧按全任务重算会匹配失败，fail-closed 到重呈计划。
  let planTasks: RecoveryTask[] = scheduledTasks.map(t => ({
    id: t.id,
    description: t.description,
    assignedAgentId: agents.find(a => a.name === t.assignedAgent)?.id ?? null,
    dependencies: JSON.stringify(t.dependencies),
    declaredFiles: JSON.stringify(t.declaredFiles),
    outputSchema: t.outputSchema ?? null,
  }))
  try {
    const allTasks = await prisma.task.findMany({
      where: { sessionId },
      select: { id: true, description: true, assignedAgentId: true, dependencies: true, declaredFiles: true, outputSchema: true },
    })
    if (Array.isArray(allTasks) && allTasks.length > 0) planTasks = allTasks
  } catch (err) {
    console.warn('[alignment] 读取完整任务集失败，使用本批任务兜底:', err instanceof Error ? err.message : err)
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }

  const planId = buildPlanId(planTasks.map(t => t.id))
  let planSummary: string
  try {
    const formattedTasks = formatArchitectPlan(topologicalSort(planTasks.map(t => toScheduledTask(t, agents))), agents)
    planSummary = architectureSummary.trim()
      ? `${architectureSummary.trim()}\n\n---\n\n${formattedTasks}`
      : formattedTasks
  } catch (err) {
    const msg = `计划任务依赖异常，未进入执行：${err instanceof Error ? err.message : String(err)}`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 提示落库失败不掩盖原始错误；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return false
  }

  // P2 待办④: phase 在"任务全建"之后推进(0 任务/拆解失败/任务创建中途抛错都不留 align_arch 空转;
  // 声明审查 Q2: 先写 phase 后建任务会在 task.create 中途抛错时留"phase 已推进但任务不全"窗口)
  // P4 T1: recordTrace 默认 true(代码驱动补拆补记),LLM 决策路径由 chat-router 传 false。
  // 失败必须显式返回 false：任务已落库但 phase 未推进，交给 ensureExecutableState 恢复，
  // 绝不能继续发 plan/done（否则用户以为拆解成功，实际 phase 仍停在旧态）。
  const phaseRes = await transitionPhase(sessionId, 'align_decompose', { recordTrace: opts?.recordTrace ?? true })
  if (!phaseRes.ok) {
    const msg = `任务已创建，但进入对齐状态失败：${phaseRes.reason ?? '未知错误'}，请重试执行。`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 提示落库失败不掩盖 phase 失败；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return false
  }
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }
  sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'alignment' })

  await prisma.message.create({ data: { role: 'agent', rawContent: formatPlanMessage(planSummary, planId), sessionId, agentId: '架构师' } })
  sendEvent({ agentId: '架构师', type: 'done', content: planSummary })
  sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'architect_plan' })
  return true
}

/**
 * 对齐 Q&A（多 Agent 整理问题）。align_qa 入口仅被 LLM 决策路径（chat-router align_qa）调用。
 * P4 T1: opts.recordTrace 透传给内部 transitionPhase——决策点已记 align_qa,默认抑制(false);
 * 决策点 append 失败时 chat-router 传 true 兜底补记。内部"无疑问直发 exec"恒为代码驱动(recordExecuteTrace:true)。
 */
export async function handleAgentQA(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  globalDeadline?: number,
  opts?: { recordTrace?: boolean }
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  // P4 T1: recordTrace 默认 false(handleAgentQA 入口仅 LLM 决策路径,决策点已记 align_qa);
  // 决策点 append 失败时 chat-router 传 true 兜底补记
  const phase = await transitionPhase(sessionId, 'align_qa', { recordTrace: opts?.recordTrace ?? false })
  if (!phase.ok) {
    const msg = `进入问答状态失败：${phase.reason ?? '未知错误'}，请重试。`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 提示落库失败不掩盖 phase 失败；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return
  }

  const history = await prisma.message.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } })
  const originalRequest = history.find(m => m.role === 'user')?.rawContent || ''
  const architectPlan = history.find(m => m.agentId === '架构师')?.rawContent || ''

  sendEvent({ agentId: 'orchestrator', type: 'status', content: '多个 Agent 正在整理问题...' })

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  const workDir = session?.projectDir && session.projectDir.trim()
    ? session.projectDir.trim()
    : process.cwd()

  const results = await Promise.allSettled(
    agents.map(async (agent) => {
      const prompt = buildAgentQuestionPrompt(agent.name, agent.expertise, originalRequest, architectPlan)
      try {
        // 从 SessionMember 读取 cliSessionId 用于会话恢复
        const member = await prisma.sessionMember.findUnique({
          where: { sessionId_agentId: { sessionId, agentId: agent.id } },
        })
        const { result } = await executeSingleAgent(
          { name: agent.name, systemPrompt: agent.systemPrompt, platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: agent.id, tools: agent.tools, sessionId: member?.cliSessionId || undefined },
          prompt,
          '',  // 不传 context，CLI 通过 session 恢复管理历史
          (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
          sessionId,
          workDir
        )
        return { agent, response: result }
      } catch (err) {
        if (isSessionCancelled(sessionId)) {
          return { agent, response: '[已停止]' }
        }
        if (err instanceof TimeoutError) {
          console.error('[TIMEOUT] handleAgentQA', agent.name)
          return { agent, response: '[问答超时]' }
        }
        try {
          const response = await callLLMForAnalysis(prompt, sessionId)
          return { agent, response }
        } catch {
          return { agent, response: '[问答失败]' }
        }
      }
    })
  )

  const questions: Array<{ agentName: string; content: string }> = []
  for (const r of results) {
    if (r.status === 'fulfilled') {
      const { agent, response } = r.value
      if (response.trim() !== '无问题') {
        questions.push({ agentName: agent.name, content: response })
      }
    }
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }

  if (questions.length > 0) {
    for (const q of questions) {
      await prisma.message.create({ data: { role: 'agent', rawContent: q.content, sessionId, agentId: q.agentName } })
      sendEvent({ agentId: q.agentName, type: 'done', content: q.content })
    }
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'agent_qa' })
  } else {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: '所有 Agent 无疑问，开始执行...' })
    // P4 T1: 无疑问直发 exec = 代码驱动转移(QA 直发 exec),recordExecuteTrace:true 补记
    await transitionToExecution(sessionId, agents, sendEvent, undefined, undefined, globalDeadline, { recordExecuteTrace: true })
  }
}

export type EnsureExecutableStateResult =
  | { ok: true; atExec: boolean }
  | { ok: false; reason: string; needsPlan?: boolean }

/**
 * 执行恢复边界：任务已落库但 phase 未推进（拆解后崩溃/phase 写失败）时，
 * 沿转移表合法边把会话恢复到 exec；不重新拆解、不重复建任务。
 *
 * - align_pm → align_decompose(align_arch) → execute(exec)
 * - align_arch / align_qa → execute(exec)
 * - exec → no-op
 * - idle / done → 交由调用方执行合法 execute（本函数不写 phase）
 *
 * 每一步 transitionPhase 都检查返回值；任一步失败立即返回错误，绝不继续发 done。
 */
export async function ensureExecutableState(
  sessionId: string,
  opts?: { recordExecuteTrace?: boolean },
): Promise<EnsureExecutableStateResult> {
  const [session, taskCount, taskRows, messages] = await Promise.all([
    prisma.session.findUnique({ where: { id: sessionId }, select: { phase: true, phaseStep: true } }),
    prisma.task.count({ where: { sessionId } }),
    prisma.task.findMany({ where: { sessionId }, select: { id: true } }),
    prisma.message.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'asc' },
      select: { role: true, agentId: true, rawContent: true },
    }),
  ])
  if (!session) return { ok: false, reason: '会话不存在' }
  if (taskCount === 0) return { ok: false, reason: '没有可执行任务' }

  const rawStep = session.phaseStep ?? ''
  const knownPhase = session.phase === 'idle'
    || session.phase === 'execution'
    || session.phase === 'done'
    || (session.phase === 'alignment' && ['pm_confirm', 'architect_plan', 'agent_qa'].includes(rawStep))
  if (!knownPhase) {
    return { ok: false, reason: `会话 phase 异常（${session.phase}/${rawStep || '空'}），拒绝恢复执行` }
  }

  const state = stateFromSession(session.phase, rawStep)
  if (state === 'exec') return { ok: true, atExec: true }
  // idle 的 execute 是调用方的合法动作，不经过对齐恢复；done 仍有未执行任务时
  // 必须先通过计划 gate（否则“任务已提交、计划未展示”的恢复会绕过审批）。
  if (state === 'idle') return { ok: true, atExec: false }

  // P2-04: 任务已建但 phase 未推进时不能凭 taskCount 直接执行。计划消息必须对应当前任务集，
  // 且之后有用户消息（用户确认/执行指令）。缺失时返回 needsPlan，由 transitionToExecution
  // 重新展示计划并等待确认，绝不自动执行未呈现或未获用户回应的计划。
  const planId = buildPlanId((taskRows ?? []).map(t => t.id))
  const messageRows = messages ?? []
  const planIndex = findPlanMessageIndex(messageRows, planId)
  if (planIndex < 0) {
    return { ok: false, needsPlan: true, reason: '计划尚未呈现给用户，拒绝自动执行' }
  }
  const latestUserIndex = findLastUserIndex(messageRows)
  if (latestUserIndex <= planIndex) {
    return { ok: false, needsPlan: true, reason: '计划尚未获得用户确认，拒绝自动执行' }
  }
  const approvalIndex = findApprovalRecordIndex(messageRows, planId)
  if (approvalIndex < 0 || approvalIndex <= planIndex || approvalIndex < latestUserIndex) {
    return { ok: false, needsPlan: true, reason: '计划尚未获得用户明确批准，拒绝自动执行' }
  }

  // F9: 查询计划/批准记录期间可能已被 stop/delete；任何 phase 写入前必须复查。
  if (isSessionCancelled(sessionId)) return { ok: false, reason: '会话已取消' }

  if (state === 'done') {
    // 计划已展示且已明确批准：done 恢复为调用方合法 execute，不额外写 phase。
    return { ok: true, atExec: false }
  }

  if (state === 'align_pm') {
    const decompose = await transitionPhase(sessionId, 'align_decompose', { recordTrace: true })
    if (!decompose.ok) {
      return { ok: false, reason: `恢复 align_decompose 失败：${decompose.reason ?? '未知错误'}` }
    }
    // F9: align_pm → align_decompose 期间取消，不再写 execute。
    if (isSessionCancelled(sessionId)) return { ok: false, reason: '会话已取消' }
  }

  if (state === 'align_pm' || state === 'align_arch' || state === 'align_qa') {
    const execute = await transitionPhase(sessionId, 'execute', { recordTrace: opts?.recordExecuteTrace ?? true })
    if (!execute.ok) {
      return { ok: false, reason: `恢复 execute 失败：${execute.reason ?? '未知错误'}` }
    }
    return { ok: true, atExec: true }
  }

  return { ok: false, reason: `当前状态 ${state} 不支持恢复执行` }
}

/**
 * P2-04: 恢复时计划缺失/未获批，用现有任务重新展示计划并停在对齐态等待用户确认。
 * 不重新拆解、不重复建任务，也不启动 handleExecution。
 */
async function presentPlanForConfirmation(
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  existingTasks: RecoveryTask[],
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  if (existingTasks.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '没有可展示的任务计划，无法恢复执行' })
    return
  }

  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { phase: true, phaseStep: true },
  })
  if (!session) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '会话不存在，无法恢复执行' })
    return
  }
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }

  const state = stateFromSession(session.phase, session.phaseStep ?? '')
  if (state !== 'align_arch') {
    if (state !== 'align_pm' && state !== 'align_qa' && state !== 'done') {
      sendEvent({ agentId: 'orchestrator', type: 'error', content: `当前状态 ${state} 不支持重新展示计划` })
      return
    }
    const phase = await transitionPhase(sessionId, 'align_decompose', { recordTrace: true })
    if (!phase.ok) {
      sendEvent({
        agentId: 'orchestrator',
        type: 'error',
        content: `无法回到计划确认状态：${phase.reason ?? '未知错误'}，本次未启动执行。`,
      })
      return
    }
    if (isSessionCancelled(sessionId)) {
      sendStopped(sendEvent)
      return
    }
    sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'alignment' })
  }

  const planId = buildPlanId(existingTasks.map(t => t.id))
  const messages = await prisma.message.findMany({
    where: { sessionId },
    orderBy: { createdAt: 'asc' },
    select: { role: true, agentId: true, rawContent: true },
  })
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  if (findPlanMessageIndex(messages, planId) < 0) {
    let scheduledTasks: ScheduledTask[]
    try {
      scheduledTasks = topologicalSort(existingTasks.map(t => toScheduledTask(t, agents)))
    } catch (err) {
      sendEvent({
        agentId: 'orchestrator',
        type: 'error',
        content: `计划任务依赖异常，无法重新展示：${err instanceof Error ? err.message : String(err)}`,
      })
      return
    }
    if (isSessionCancelled(sessionId)) {
      sendStopped(sendEvent)
      return
    }
    const planSummary = formatArchitectPlan(scheduledTasks, agents)
    await prisma.message.create({
      data: { role: 'agent', rawContent: formatPlanMessage(planSummary, planId), sessionId, agentId: '架构师' },
    })
    sendEvent({ agentId: '架构师', type: 'done', content: planSummary })
  } else {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: '计划已生成，请先确认计划后再执行。' })
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'architect_plan' })
}

export async function transitionToExecution(
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  userMessage?: string,
  orchSessionId?: string,
  globalDeadline?: number,
  opts?: { recordExecuteTrace?: boolean }
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  // 兜底：Task 为空时先自动补拆，再进入 execution。
  // 顺序关键：不能先写 exec 再补拆（会写回 align_arch，执行期间 phase 停在对齐态、
  // allDone 时 align_arch+done 在转移表非法、fail-closed 拒绝写 done）。先补拆到 align_arch，再 execute -> exec 是合法转移。
  const existingTasks = await prisma.task.findMany({ where: { sessionId } })
  let atExec = false
  if (existingTasks.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'status', content: '任务列表为空，正在自动拆解...' })
    // P2 待办④: 补拆 0 任务(handleArchitectPlan 返回 false)则中止,不进 execute 空跑 handleExecution
    // P4 T1: 0-task 补拆 = 代码驱动,handleArchitectPlan 省略 opts -> recordTrace 默认 true 补记。
    // 审查锁定(声明vs实现 Finding 4): 此分支只从代码驱动路径触发——chat-router execute case 有 0-task
    // 守卫(idle 闸门/非 idle 都要求 tasks>0),LLM execute 路径不可能进这里;若未来取消守卫,会出现
    // "决策点已记 execute + 补拆补记 align_decompose"的转移分歧 + 缺 align_arch→exec 边,禁止打破此前提。
    const ok = await handleArchitectPlan(userMessage || '', sessionId, agents, sendEvent)
    if (!ok) return
  } else {
    // 执行恢复边界：任务已存在但 phase 可能停在 align_pm/align_arch/align_qa（拆解后崩溃或
    // phase 写失败）。先沿合法边恢复到 exec，避免直接 execute 被转移表 fail-closed 拒绝后
    // 仍继续 handleExecution（phase 与执行脱节、allDone→done 也写不进去）。
    const ensured = await ensureExecutableState(sessionId, { recordExecuteTrace: opts?.recordExecuteTrace })
    if (isSessionCancelled(sessionId)) {
      sendStopped(sendEvent)
      return
    }
    if (!ensured.ok) {
      if (ensured.needsPlan) {
        await presentPlanForConfirmation(sessionId, agents, sendEvent, existingTasks)
        return
      }
      const msg = `执行状态恢复失败：${ensured.reason}，本次未启动执行。`
      sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'escalate' })
      return
    }
    atExec = ensured.atExec
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }

  if (!atExec) {
    // P4 T1: recordTrace 默认 true(代码驱动补记);LLM 决策路径(chat-router 'execute')显式传 false 防双记
    const phaseRes = await transitionPhase(sessionId, 'execute', { recordTrace: opts?.recordExecuteTrace ?? true })
    if (!phaseRes.ok) {
      const msg = `进入执行状态失败：${phaseRes.reason ?? '未知错误'}，本次未启动执行。`
      sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'escalate' })
      return
    }
  }
  sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'execution' })

  sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: '' })
  await handleExecution(userMessage || '', sessionId, agents, sendEvent, orchSessionId, globalDeadline)
}
