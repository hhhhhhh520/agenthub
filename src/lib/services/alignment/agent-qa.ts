/**
 * Alignment step 3 (`align_qa`): parallel clarifying Q&A across role agents,
 * auto-advancing into execution when no agent has questions.
 */
import { prisma } from '@/lib/db'
import { executeSingleAgent, callLLMForAnalysis } from '@/lib/orchestrator'
import { TimeoutError } from '@/lib/orchestrator/timeout'
import { buildAgentQuestionPrompt } from '@/lib/orchestrator/prompts'
import { transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '../review'
import { sendStopped } from './plan-protocol'
import { resolveAlignmentWorkDir } from './work-dir'
import { transitionToExecution } from './execution-entry'

export async function handleAgentQA(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  globalDeadline?: number,
  opts?: { recordTrace?: boolean },
) {
  void message
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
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
  const architectPlan = [...history].reverse().find(m => m.agentId === '架构师')?.rawContent || ''

  sendEvent({ agentId: 'orchestrator', type: 'status', content: '多个 Agent 正在整理问题...' })

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  const workDir = resolveAlignmentWorkDir(sessionId, session?.projectDir)

  const results = await Promise.allSettled(
    agents.map(async (agent) => {
      const prompt = buildAgentQuestionPrompt(agent.name, agent.expertise, originalRequest, architectPlan)
      try {
        const member = await prisma.sessionMember.findUnique({
          where: { sessionId_agentId: { sessionId, agentId: agent.id } },
        })
        const { result } = await executeSingleAgent(
          { name: agent.name, systemPrompt: agent.systemPrompt, platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: agent.id, tools: agent.tools, sessionId: member?.cliSessionId || undefined },
          prompt,
          '',
          (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
          sessionId,
          workDir,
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
    }),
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
    await transitionToExecution(sessionId, agents, sendEvent, undefined, undefined, globalDeadline, { recordExecuteTrace: true })
  }
}
