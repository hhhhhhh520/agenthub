import { prisma } from '@/lib/db'
import { join } from 'path'
import { tmpdir } from 'os'
import { executeSingleAgent, runDiscussion, getOrchestratorAgent } from '@/lib/orchestrator'
import { buildMonitoringPrompt } from '@/lib/orchestrator/prompts'
import { MAX_CORRECTION_RETRIES } from '@/lib/orchestrator/state-machine'
import { TIMEOUT } from '@/lib/orchestrator/timeout'
import { isSessionCancelled } from '@/lib/cancellation'
import { extractJsonCandidates } from '@/lib/contracts/json-extract'
import { resolveAlignmentWorkDir } from '@/lib/services/alignment/work-dir'
import { warnIfPendingU14Review } from './u14-review-notice'
import type { TaskAttachment, AgentConfig } from '@/lib/adapter/types'

export type SendEvent = (data: { agentId: string; type: string; content: string; messageId?: string; data?: { requestId?: string; toolName?: string; toolInput?: Record<string, unknown>; quality?: string } }) => void

const REVIEW_MAX_ELAPSED_MS = 10 * 60 * 1000

export async function reviewResult(
  result: string,
  taskDescription: string,
  sessionId: string,
  sendEvent: SendEvent,
  retryContext?: {
    agent: { name: string; systemPrompt: string; platform: string; model?: string; baseUrl?: string; apiKey?: string; id?: string; tools?: string; permissionMode?: string }
    currentRetry?: number
    chatSessionId?: string
    projectDir?: string
    onRetryResult?: (newResult: string, messageId?: string) => void
  },
  orchSessionId?: string,
  startTime: number = Date.now()
): Promise<{ quality: string }> {
  if (isSessionCancelled(sessionId)) return { quality: 'poor' }
  // 总耗时超限检查
  if (Date.now() - startTime > REVIEW_MAX_ELAPSED_MS) {
    console.error('[TIMEOUT] reviewResult 总耗时超限')
    return { quality: 'poor' }
  }
  const ownerChatSessionId = retryContext?.chatSessionId ?? sessionId
  try {
    const monitoringPrompt = buildMonitoringPrompt(taskDescription, result, [], { declared: [], undeclared: [] }, 'single', retryContext?.projectDir)
    let reviewSession: { projectDir: string | null } | null = null
    if (!retryContext?.projectDir) {
      try {
        reviewSession = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
      } catch {
        reviewSession = null
      }
    }
    const reviewWorkDir = retryContext?.projectDir
      || reviewSession?.projectDir?.trim()
      || join(tmpdir(), 'agenthub-analysis')
    const orch = await getOrchestratorAgent()
    const { result: reviewOutput } = await executeSingleAgent(
      {
        name: 'Orchestrator',
        systemPrompt: '你是代码审查专家，负责检查 Agent 输出质量。返回 JSON 格式的审查结果。',
        platform: orch.platform,
        model: orch.model || undefined,
        baseUrl: orch.baseUrl || undefined,
        apiKey: orch.apiKey || undefined,
        sessionId: orchSessionId,
        workDir: reviewWorkDir,
        permissionMode: undefined,
        id: orch.id,
        timeoutMs: TIMEOUT.MONITORING,
      },
      monitoringPrompt,
      '',
      () => {},
      ownerChatSessionId,
      retryContext?.projectDir
    )
    if (isSessionCancelled(sessionId)) return { quality: 'poor' }
    const candidates = extractJsonCandidates(reviewOutput).filter(
      (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v),
    )
    const review = [...candidates].reverse().find(obj => 'quality' in obj || 'needsCorrection' in obj)
      ?? candidates[candidates.length - 1]
    if (review) {
      if (review.needsCorrection && typeof review.correctionNote === 'string' && review.correctionNote) {
        const correctionMsg = `Orchestrator 纠偏：${review.correctionNote}`
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: correctionMsg, sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'text', content: correctionMsg, data: { quality: 'poor' } })

        // 如果有重试上下文且未超过最大重试次数，自动重新执行 Agent
        // P2: 上限合一——删除可覆盖的 maxRetries 字段，单源约束从类型层闭合，调用方无法绕过（§5.4）
        const maxRetries = MAX_CORRECTION_RETRIES
        const currentRetry = retryContext?.currentRetry ?? 0

        if (retryContext?.agent && currentRetry < maxRetries && Date.now() - startTime < REVIEW_MAX_ELAPSED_MS && !isSessionCancelled(sessionId)) {
          sendEvent({ agentId: 'orchestrator', type: 'text', content: `正在要求 Agent 改进（第 ${currentRetry + 1}/${maxRetries} 次重试）...` })

          const retryPrompt = `之前的结果有问题：${review.correctionNote}\n\n原始任务：${taskDescription}\n\n请重新完成任务，确保修复上述问题。`

          try {
            const { result: retryResult } = await executeSingleAgent(
              {
                ...retryContext.agent,
                workDir: retryContext.projectDir,
              },
              retryPrompt,
              '',
              (agentId, chunk) => {
                if (chunk.type === 'status') return
                sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data })
              },
              ownerChatSessionId,
              retryContext.projectDir,
            )
            if (isSessionCancelled(sessionId)) return { quality: 'poor' }

            // 保存重试结果
            const savedRetry = await prisma.message.create({
              data: { role: 'agent', rawContent: retryResult, sessionId, agentId: retryContext.agent.name },
            })
            retryContext.onRetryResult?.(retryResult, savedRetry?.id)

            // 递归检查重试结果
            return reviewResult(retryResult, taskDescription, sessionId, sendEvent, {
              ...retryContext,
              currentRetry: currentRetry + 1,
            }, orchSessionId, startTime)
          } catch (retryErr) {
            // 重试失败，明确标记为差
            console.warn(`[reviewResult] Agent retry failed (attempt ${currentRetry + 1}/${maxRetries}): ${retryErr}`)
            return { quality: 'poor' }
          }
        }

        return { quality: typeof review.quality === 'string' ? review.quality : 'poor' }
      }
      return { quality: typeof review.quality === 'string' ? review.quality : 'good' }
    }
  } catch (err) {
    console.warn(`[reviewResult] Monitoring failed, skipping: ${err}`)
  }
  return { quality: 'good' }
}

export async function delegateToAgent(
  agentName: string,
  taskMessage: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  attachments?: TaskAttachment[],
  orchSessionId?: string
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

  const { result } = await executeSingleAgent(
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

  const savedMsg = await prisma.message.create({
    data: { role: 'agent', rawContent: result, sessionId, agentId: agent.name },
  })

  let finalResult = result
  let finalMessageId: string | undefined = savedMsg?.id
  const { quality } = await reviewResult(result, taskMessage, sessionId, sendEvent, {
    agent: { name: agent.name, systemPrompt: agent.systemPrompt, platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, id: agent.id, tools: agent.tools, permissionMode: effectivePermissionMode },
    currentRetry: 0,
    chatSessionId: sessionId,
    projectDir: workDir,
    onRetryResult: (newResult, retryMsgId) => {
      finalResult = newResult
      if (retryMsgId) finalMessageId = retryMsgId
    },
  }, orchSessionId)
  sendEvent({ agentId: agent.name, type: 'done', content: finalResult, messageId: finalMessageId, data: { quality } })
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

  sendEvent({ agentId: 'orchestrator', type: 'status', content: `${agentNames.join('、')} 讨论中...` })

  const opinions = await runDiscussion(
    topic,
    discussionAgents,
    3,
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
  const { quality: discQuality } = await reviewResult(summary, topic, sessionId, sendEvent, undefined, undefined)
  sendEvent({ agentId: 'orchestrator', type: 'done', content: summary, messageId: savedSummary?.id, data: { quality: discQuality } })
}
