/**
 * Plan approval persistence, executable-state recovery gate, and transition into execution.
 */
import { prisma } from '@/lib/db'
import { formatArchitectPlan } from '@/lib/orchestrator'
import { topologicalSort, type ScheduledTask } from '@/lib/orchestrator/scheduler'
import { stateFromSession, transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import { handleExecution } from '../execution'
import type { SendEvent } from '../review'
import { handleArchitectPlan } from './architect-plan'
import {
  PLAN_APPROVAL_PREFIX,
  buildPlanId,
  findApprovalRecordIndex,
  findLastUserIndex,
  findPlanMessageIndex,
  formatPlanMessage,
  isExplicitPlanApproval,
  sendStopped,
  toScheduledTask,
  type RecoveryTask,
} from './plan-protocol'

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

export type EnsureExecutableStateResult =
  | { ok: true; atExec: boolean }
  | { ok: false; reason: string; needsPlan?: boolean }

export async function ensureExecutableState(
  sessionId: string,
  opts?: { recordExecuteTrace?: boolean },
): Promise<EnsureExecutableStateResult> {
  const [session, taskRows, messages] = await Promise.all([
    prisma.session.findUnique({ where: { id: sessionId }, select: { phase: true, phaseStep: true } }),
    prisma.task.findMany({ where: { sessionId }, select: { id: true } }),
    prisma.message.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'asc' },
      select: { role: true, agentId: true, rawContent: true },
    }),
  ])
  const taskCount = typeof prisma.task?.count === 'function'
    ? await prisma.task.count({ where: { sessionId } })
    : (taskRows?.length ?? 0)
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
  if (state === 'idle') return { ok: true, atExec: false }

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
  // In `align_qa`, if the user already explicitly approved THIS planId before Q&A ran,
  // a follow-up clarifying answer to the agent's Q&A question satisfies execution without
  // bouncing back to `align_arch` (refusals/revisions are routed to `align_decompose` instead).
  const qaAlreadyApprovedPlan = state === 'align_qa' && approvalIndex > planIndex
  if (approvalIndex < 0 || approvalIndex <= planIndex || (!qaAlreadyApprovedPlan && approvalIndex < latestUserIndex)) {
    return { ok: false, needsPlan: true, reason: '计划尚未获得用户明确批准，拒绝自动执行' }
  }

  if (isSessionCancelled(sessionId)) return { ok: false, reason: '会话已取消' }

  if (state === 'done') {
    return { ok: true, atExec: false }
  }

  if (state === 'align_pm') {
    const decompose = await transitionPhase(sessionId, 'align_decompose', { recordTrace: true })
    if (!decompose.ok) {
      return { ok: false, reason: `恢复 align_decompose 失败：${decompose.reason ?? '未知错误'}` }
    }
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
    const savedPlanMsg = await prisma.message.create({
      data: { role: 'agent', rawContent: formatPlanMessage(planSummary, planId), sessionId, agentId: '架构师' },
    })
    sendEvent({ agentId: '架构师', type: 'done', content: planSummary, messageId: savedPlanMsg?.id })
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
  opts?: { recordExecuteTrace?: boolean },
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  const existingTasks = await prisma.task.findMany({ where: { sessionId } })
  let atExec = false
  if (existingTasks.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'status', content: '任务列表为空，正在自动拆解...' })
    await handleArchitectPlan(userMessage || '', sessionId, agents, sendEvent)
    // handleArchitectPlan 已写入计划消息并进入 align_arch 等待用户「确认执行」，
    // 绝不可直接继续自动执行未经批准的新计划。
    return
  } else {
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
    const phaseRes = await transitionPhase(sessionId, 'execute', { recordTrace: opts?.recordExecuteTrace ?? true })
    if (!phaseRes.ok) {
      const msg = `进入执行状态失败：${phaseRes.reason ?? '未知错误'}，本次未启动执行。`
      sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'escalate' })
      return
    }
  }
  sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'execution' })
  await handleExecution(userMessage || '', sessionId, agents, sendEvent, orchSessionId, globalDeadline)
}
