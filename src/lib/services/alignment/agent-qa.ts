/**
 * Alignment step 3 (`align_qa`): parallel clarifying Q&A across assigned task
 * agents, auto-advancing into execution when no agent has questions.
 */
import { prisma } from '@/lib/db'
import { executeSingleAgent, callLLMForAnalysis } from '@/lib/orchestrator'
import { TimeoutError } from '@/lib/orchestrator/timeout'
import { buildAgentQuestionPrompt } from '@/lib/orchestrator/prompts'
import { transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '../review'
import { sendStopped, sliceHistorySinceLastApproval } from './plan-protocol'
import { resolveAlignmentWorkDir } from './work-dir'
import { transitionToExecution } from './execution-entry'

const NO_QUESTION_EXACT_RE = /^(?:无问题|没有问题|暂无问题|无疑问|没有疑问|暂无疑问|无需澄清|无补充|无异议|没问题|ok|lgtm|none|no\s+questions?(?:\s+at\s+this\s+time)?)$/i
const NO_QUESTION_SHORT_TAIL_RE = /(?:方案(?:很)?(?:清晰|明确|合理|完善|完整)?[，,、\s]*)?(?:目前|暂时|我这边|本角色|当前)?(?:无问题|没有问题|暂无问题|无疑问|没有疑问|暂无疑问|无需澄清|无异议|no\s+questions?)$/i
const QA_SYSTEM_SKIP_MARKERS = new Set(['[已停止]', '[问答超时]', '[问答失败]'])

/**
 * Tolerant check for "agent has no clarifying questions" replies so polite
 * punctuation ("无问题。") or brief confirmations ("方案清晰，无问题。") do not
 * deadlock alignment in `agent_qa`.
 */
export function isAgentNoQuestionReply(raw: string): boolean {
  const trimmed = (raw || '').trim()
  if (!trimmed) return true
  if (QA_SYSTEM_SKIP_MARKERS.has(trimmed)) return true
  // Real questions normally include a question mark — never swallow them.
  if (/[？?]/.test(trimmed)) return false

  // Strip surrounding markdown emphasis, quotes, and trailing Chinese/English punctuation.
  const cleaned = trimmed
    .replace(/^[*_`"'“”‘’「」【】\[\]()（）\s]+/, '')
    .replace(/[*_`"'“”‘’「」【】\[\]()（）\s。！!.,;；]+$/, '')
    .trim()
  if (!cleaned) return true
  if (NO_QUESTION_EXACT_RE.test(cleaned)) return true
  // Allow short single-line confirmations ending in "无问题 / 没有疑问" (<= 40 chars).
  if (cleaned.length <= 40 && !cleaned.includes('\n') && NO_QUESTION_SHORT_TAIL_RE.test(cleaned)) {
    return true
  }
  return false
}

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
  const scopedHistory = sliceHistorySinceLastApproval(history)
  const originalRequest = scopedHistory.find(m => m.role === 'user')?.rawContent || ''
  const architectPlan = [...scopedHistory].reverse().find(m => m.agentId === '架构师')?.rawContent || ''

  // Only ask agents that actually have pending tasks in this round; avoids
  // cold-starting idle members or Round 1 completed-task agents for zero value.
  let qaAgents = agents
  if (typeof prisma.task?.findMany === 'function') {
    try {
      const assignedTasks = await prisma.task.findMany({
        where: { sessionId, status: 'pending' },
        select: { assignedAgentId: true },
      })
      const assignedIds = new Set(
        assignedTasks
          .map(t => t.assignedAgentId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      )
      if (assignedIds.size > 0) {
        const matched = agents.filter(a => assignedIds.has(a.id))
        if (matched.length > 0) {
          qaAgents = matched
        }
      }
    } catch {
      // Fall back to full session agent list on query errors.
    }
  }

  sendEvent({ agentId: 'orchestrator', type: 'status', content: '正在确认执行成员是否有疑问...' })

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  const workDir = resolveAlignmentWorkDir(sessionId, session?.projectDir)

  const results = await Promise.allSettled(
    qaAgents.map(async (agent) => {
      const prompt = buildAgentQuestionPrompt(agent.name, agent.expertise, originalRequest, architectPlan)
      try {
        const member = await prisma.sessionMember.findUnique({
          where: { sessionId_agentId: { sessionId, agentId: agent.id } },
        })
        const { result, sessionId: cliSessionId } = await executeSingleAgent(
          { name: agent.name, systemPrompt: agent.systemPrompt, platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: agent.id, tools: agent.tools, sessionId: member?.cliSessionId || undefined },
          prompt,
          '',
          (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
          sessionId,
          workDir,
        )
        if (cliSessionId && member && cliSessionId !== member.cliSessionId && typeof prisma.sessionMember?.update === 'function') {
          try {
            await prisma.sessionMember.update({
              where: { sessionId_agentId: { sessionId, agentId: agent.id } },
              data: { cliSessionId },
            })
          } catch {
            // Best-effort CLI session persistence
          }
        }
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
      if (!isAgentNoQuestionReply(response)) {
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
      const savedMsg = await prisma.message.create({ data: { role: 'agent', rawContent: q.content, sessionId, agentId: q.agentName } })
      sendEvent({ agentId: q.agentName, type: 'done', content: q.content, messageId: savedMsg?.id })
    }
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'agent_qa' })
  } else {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: '所有执行成员无疑问，开始执行...' })
    await transitionToExecution(sessionId, agents, sendEvent, undefined, undefined, globalDeadline, { recordExecuteTrace: true })
  }
}
