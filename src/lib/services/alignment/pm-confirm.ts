/**
 * Alignment step 1 (`align_confirm`): automatic team assembly + PM requirement confirmation.
 */
import { prisma } from '@/lib/db'
import { executeSingleAgent, callLLMForAnalysis, analyzeScene, generateRoles } from '@/lib/orchestrator'
import { PM_CONFIRMATION_PROMPT } from '@/lib/orchestrator/prompts'
import { transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '../review'
import { sendStopped } from './plan-protocol'
import { resolveAlignmentWorkDir } from './work-dir'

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
      const { result } = await executeSingleAgent(
        { name: pmAgent.name, systemPrompt: pmAgent.systemPrompt, platform: pmAgent.platform, model: pmAgent.model, baseUrl: pmAgent.baseUrl, apiKey: pmAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: pmAgent.id, tools: pmAgent.tools, sessionId: member?.cliSessionId || undefined },
        pmPrompt,
        '',
        (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
        sessionId,
        workDir,
      )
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
