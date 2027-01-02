/**
 * Alignment step 1 (`align_confirm`): default core-team attach (when empty) + PM requirement clarification.
 */
import { prisma } from '@/lib/db'
import { executeSingleAgent, callLLMForAnalysis } from '@/lib/orchestrator'
import { PM_CONFIRMATION_PROMPT } from '@/lib/orchestrator/prompts'
import { transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '../review'
import { sendStopped } from './plan-protocol'
import { resolveAlignmentWorkDir } from './work-dir'

const CORE_ROLE_NAMES = ['架构师', '前端工程师', '后端工程师', '测试工程师'] as const

export async function handlePMConfirm(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  opts?: { recordTrace?: boolean },
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  let currentAgents = agents

  if (currentAgents.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'status', content: '正在为当前群聊挂载核心开发成员...' })
    try {
      const available = await prisma.agent.findMany({
        where: { isOrchestrator: false },
      })
      const coreMatched = CORE_ROLE_NAMES
        .map(roleName => available.find(a => a.name === roleName))
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
      const selected = coreMatched.length > 0 ? coreMatched : available.slice(0, 4)

      if (selected.length === 0) {
        sendEvent({
          agentId: 'orchestrator',
          type: 'error',
          content: '当前群聊暂无成员且未找到可用预设智能体，请先在「智能体」页面配置后再试。',
        })
        return
      }

      for (const agent of selected) {
        await prisma.sessionMember.create({ data: { sessionId, agentId: agent.id } })
      }

      const members = await prisma.sessionMember.findMany({ where: { sessionId }, include: { agent: true } })
      currentAgents = members.map(m => m.agent)
      const names = currentAgents.map(a => a.name).join('、')
      sendEvent({ agentId: 'orchestrator', type: 'members_changed', content: names })
      sendEvent({ agentId: 'orchestrator', type: 'text', content: `已自动加入核心成员：${names}` })
    } catch {
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return
      }
      sendEvent({ agentId: 'orchestrator', type: 'error', content: '自动挂载成员失败，请手动添加智能体后重试' })
      return
    }
  }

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
    const workDir = resolveAlignmentWorkDir(sessionId, session?.projectDir)

    const member = await prisma.sessionMember.findUnique({
      where: { sessionId_agentId: { sessionId, agentId: pmAgent.id } },
    })

    try {
      const { result, sessionId: cliSessionId } = await executeSingleAgent(
        { name: pmAgent.name, systemPrompt: pmAgent.systemPrompt, platform: pmAgent.platform, model: pmAgent.model, baseUrl: pmAgent.baseUrl, apiKey: pmAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: pmAgent.id, tools: pmAgent.tools, sessionId: member?.cliSessionId || undefined },
        pmPrompt,
        '',
        (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
        sessionId,
        workDir,
      )
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return
      }
      if (cliSessionId && member && cliSessionId !== member.cliSessionId && typeof prisma.sessionMember?.update === 'function') {
        try {
          await prisma.sessionMember.update({
            where: { sessionId_agentId: { sessionId, agentId: pmAgent.id } },
            data: { cliSessionId },
          })
        } catch { /* best effort */ }
      }
      const savedPmMsg = await prisma.message.create({ data: { role: 'agent', rawContent: result, sessionId, agentId: '产品经理' } })
      sendEvent({ agentId: '产品经理', type: 'done', content: result, messageId: savedPmMsg?.id })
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
      const systemContext = '你是一位经验丰富的产品经理，擅长需求分析和产品设计。请根据用户描述，整理出清晰的需求文档。'
      const enhancedPrompt = `${systemContext}\n\n---\n\n${pmPrompt}`
      const result = await callLLMForAnalysis(enhancedPrompt, sessionId)
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return
      }
      const savedPmMsg = await prisma.message.create({ data: { role: 'agent', rawContent: result, sessionId, agentId: '产品经理' } })
      sendEvent({ agentId: '产品经理', type: 'done', content: result, messageId: savedPmMsg?.id })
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
