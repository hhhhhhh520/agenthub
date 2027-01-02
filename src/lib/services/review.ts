import { prisma } from '@/lib/db'
import { executeSingleAgent, runDiscussion } from '@/lib/orchestrator'
import { isSessionCancelled } from '@/lib/cancellation'
import { resolveAlignmentWorkDir } from '@/lib/services/alignment/work-dir'
import { warnIfPendingU14Review } from './u14-review-notice'
import type { TaskAttachment, AgentConfig } from '@/lib/adapter/types'

export type SendEvent = (data: { agentId: string; type: string; content: string; messageId?: string; data?: { requestId?: string; toolName?: string; toolInput?: Record<string, unknown>; quality?: string } }) => void

export async function delegateToAgent(
  agentName: string,
  taskMessage: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  attachments?: TaskAttachment[]
) {
  let agent = agents.find(a => a.name === agentName)
  if (!agent) {
    agent = agents.find(a => a.name.includes(agentName) || agentName.includes(a.name))
  }
  if (!agent) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: `未找到名为「${agentName}」的 Agent。可用：${agents.map(a => a.name).join('、')}` })
    return
  }

  sendEvent({ agentId: agent.name, type: 'status', content: '执行中...' })
  await warnIfPendingU14Review(sessionId, sendEvent)

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  const workDir = resolveAlignmentWorkDir(sessionId, session?.projectDir)
  const effectivePermissionMode = session?.permissionMode || 'default'

  // 从 SessionMember 读取 cliSessionId 用于会话恢复
  const member = await prisma.sessionMember.findUnique({
    where: { sessionId_agentId: { sessionId, agentId: agent.id } },
  })

  const { result, sessionId: cliSessionId } = await executeSingleAgent(
    { id: agent.id, name: agent.name, systemPrompt: agent.systemPrompt, platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, tools: agent.tools, workDir, permissionMode: effectivePermissionMode, sessionId: member?.cliSessionId || undefined },
    taskMessage,
    '',  // 不传 context，CLI 通过 session 恢复管理历史
    (agentId, chunk) => {
      // status chunk 不发送给前端（如 "completed"）
      if (chunk.type === 'status') return
      sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data })
    },
    sessionId,
    workDir,
    attachments
  )

  if (isSessionCancelled(sessionId)) {
    sendEvent({ agentId: agent.name, type: 'done', content: '执行已停止' })
    return
  }

  if (cliSessionId && typeof prisma.sessionMember?.update === 'function') {
    await prisma.sessionMember.update({
      where: { sessionId_agentId: { sessionId, agentId: agent.id } },
      data: { cliSessionId },
    })
  }

  const savedMsg = await prisma.message.create({
    data: { role: 'agent', rawContent: result, sessionId, agentId: agent.name },
  })

  sendEvent({ agentId: agent.name, type: 'done', content: result, messageId: savedMsg?.id })
}

export async function runMultiAgentDiscussion(
  agentNames: string[],
  topic: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  workDir?: string
) {
  const discussionAgents = agentNames
    .map(name => {
      let found = agents.find(a => a.name === name)
      if (!found) {
        found = agents.find(a => a.name.includes(name) || name.includes(a.name))
      }
      return found
    })
    .filter(Boolean)
    .map(a => ({ name: a!.name, systemPrompt: a!.systemPrompt, platform: a!.platform, model: a!.model, baseUrl: a!.baseUrl, apiKey: a!.apiKey }))

  if (discussionAgents.length === 0) {
    sendEvent({ agentId: 'orchestrator', type: 'error', content: `未找到参与讨论的 Agent。请求：${agentNames.join('、')}，可用：${agents.map(a => a.name).join('、')}` })
    return
  }

  sendEvent({ agentId: 'orchestrator', type: 'status', content: `${agentNames.join('、')} 回复中...` })

  const opinions = await runDiscussion(
    topic,
    discussionAgents,
    1,
    (agentName, chunk) => {
      // ISSUE-003:过滤 CLI 适配器的 status 噪音(completed/retrying...),
      // 防止泄漏进前端 streaming 文本(与 review.ts 其他路径的过滤一致)
      if (chunk.type === 'status') return
      sendEvent({ agentId: agentName, type: chunk.type, content: chunk.content, data: chunk.data })
    },
    sessionId,
    workDir
  )

  if (isSessionCancelled(sessionId)) {
    sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
    return
  }

  const summary = opinions.join('\n\n')
  // 判断讨论是否成功：至少有一个 Agent 给出了有效内容（非超时/出错）
  const hasValidContent = opinions.some(
    op => !op.includes('讨论超时') && !op.includes('讨论出错') && !op.includes('未返回有效内容')
  )
  const statusTag = hasValidContent ? '[STATUS:success]' : '[STATUS:failed]'
  const savedSummary = await prisma.message.create({
    data: {
      role: 'orchestrator',
      rawContent: `[DISCUSSION_SUMMARY]${statusTag}${summary}`,
      sessionId,
    },
  })
  sendEvent({ agentId: 'orchestrator', type: 'done', content: summary, messageId: savedSummary?.id })
}
