import { prisma } from '@/lib/db'
import { executeSingleAgent } from '@/lib/orchestrator'
import { acquireSessionLock } from '@/lib/session-lock'
import { handleCreateAgent } from '@/lib/services/agent-factory'
import { handleOrchestratorDecision, handleMentionAllDiscussion, handleDirectAgentChat, isCreateAgentIntent } from '@/lib/services/chat-router'
import { sessionEventBus } from '@/lib/services/session-event-bus'
import { startSessionRun } from '@/lib/services/session-runner'
import { maybeAutoTitleSession } from '@/lib/services/session-title'
import { isSessionCancelled } from '@/lib/cancellation'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import { hasLoneSurrogates } from '@/lib/utils'
import { getExecutionDeadlineMs } from '@/lib/contracts/workspace-config'
import { isNonRegenerableMessage, resolveRegenerateInput } from '@/lib/message-regenerate'
import type { TaskAttachment } from '@/lib/adapter/types'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params

  let message: string, mentionAll: boolean | undefined, targetAgent: string | undefined, replyToId: string | undefined, regenerate: string | undefined, attachmentIds: string[] | undefined
  try {
    const body = await request.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return new Response('Invalid JSON body', { status: 400 })
    }
    ({ message, mentionAll, targetAgent, replyToId, regenerate, attachmentIds } = body)
  } catch {
    return new Response('Invalid JSON body', { status: 400 })
  }
  if (message !== undefined && typeof message !== 'string') {
    return new Response('message must be a string', { status: 400 })
  }
  if (mentionAll !== undefined && typeof mentionAll !== 'boolean') {
    return new Response('mentionAll must be a boolean', { status: 400 })
  }
  if (targetAgent !== undefined && typeof targetAgent !== 'string') {
    return new Response('targetAgent must be a string', { status: 400 })
  }
  if (regenerate !== undefined && typeof regenerate !== 'string') {
    return new Response('regenerate must be a string', { status: 400 })
  }
  if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || !attachmentIds.every(id => typeof id === 'string'))) {
    return new Response('attachmentIds must be an array of strings', { status: 400 })
  }
  // Allow empty message if attachments or regenerate are present
  if ((!message || typeof message !== 'string') && (!attachmentIds || attachmentIds.length === 0) && !regenerate) {
    return new Response('message is required and must be a string', { status: 400 })
  }
  message = message || ''
  if (hasLoneSurrogates(message)) {
    return new Response('message contains invalid UTF-16 surrogates', { status: 400 })
  }

  // P3 #15: replyToId 必须指向当前会话内的消息；在拿锁/写消息前 fail-closed。
  if (replyToId !== undefined && typeof replyToId !== 'string') {
    return new Response('replyToId must be a string', { status: 400 })
  }
  if (replyToId) {
    const target = await prisma.message.findUnique({
      where: { id: replyToId },
      select: { sessionId: true },
    })
    if (!target) {
      return new Response('Referenced message not found', { status: 400 })
    }
    if (target.sessionId !== sessionId) {
      return new Response('Referenced message belongs to different session', { status: 400 })
    }
  }

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  if (!session) {
    return new Response('Session not found', { status: 404 })
  }
  if (isSessionCancelled(sessionId) || isSessionDeleting(sessionId)) {
    return Response.json({ error: '会话正在停止或删除，请稍后重试' }, { status: 409 })
  }

  // 锁放在廉价校验之后拿：400/404 早退路径不再持有锁（此前漏释放会导致该会话后续请求每次都等满 60s）。
  // 等锁超时 fail-closed 回 429：绝不与上一持有者并发写 phase（phase 写入竞态根因）。
  let releaseLock: () => void
  try {
    releaseLock = await acquireSessionLock(sessionId, request.signal)
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'SESSION_BUSY') {
      return Response.json(
        { error: '会话正忙（上一请求仍在执行），请稍后重试' },
        { status: 429, headers: { 'Retry-After': '60' } },
      )
    }
    if ((err as { name?: unknown })?.name === 'AbortError') {
      return Response.json(
        { error: '请求已取消' },
        { status: 499 },
      )
    }
    throw err
  }

  // 统一锁释放：拿锁后的所有提前返回/异常都必须先释放；一旦把锁交给 stream，
  // 后续只由 stream.start 的 finally 释放（客户端 abort 不代表后台执行结束）。
  let lockHandedOff = false
  try {
    // P2-07: 等锁期间上一持有者可能已修改 phase/permissionMode/projectDir。
    // 拿锁前读取只用于早退校验；拿到锁后必须以 DB 最新值为准，不能用排队前的快照。
    const currentSession = await prisma.session.findUnique({ where: { id: sessionId } })
    if (!currentSession) {
      return new Response('Session not found', { status: 404 })
    }

    // 等锁期间可能已被 stop/delete 标记；拿到锁后再检查一次，避免取消后启动新执行。
    if (isSessionCancelled(sessionId) || isSessionDeleting(sessionId)) {
      return Response.json({ error: '会话正在停止或删除，请稍后重试' }, { status: 409 })
    }

    const permissionMode = currentSession.permissionMode as 'default' | 'auto'
    // U14: never fall back to process.cwd() (the application source tree).
    // Task-type sessions require an explicit projectDir; direct/private chats
    // get an empty scratch directory so they cannot overwrite AgentHub itself.
    const trimmedDir = currentSession.projectDir?.trim()
    let workDir = trimmedDir || ''
    if (!workDir && currentSession.type !== 'group') {
      const { tmpdir } = await import('os')
      const { join } = await import('path')
      workDir = join(tmpdir(), 'agenthub-scratch', sessionId)
      const { mkdirSync } = await import('fs')
      mkdirSync(workDir, { recursive: true })
    }

    // /permission command
    if (message.trim().startsWith('/permission')) {
      const args = message.trim().split(/\s+/)
      const newMode = args[1]

      if (newMode === 'auto' || newMode === 'default') {
        await prisma.session.update({ where: { id: sessionId }, data: { permissionMode: newMode } })
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            const content = newMode === 'auto'
              ? '已切换到自动模式，Agent 操作将自动执行，无需确认。'
              : '已切换到默认模式，Agent 操作需要用户确认。'
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ agentId: 'orchestrator', type: 'text', content })}\n\n`))
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ agentId: 'orchestrator', type: 'done', content })}\n\n`))
            controller.close()
          },
        })
        // 本分支没有后台工作，直接返回；外层 finally 负责释放锁。
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' } })
      } else {
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            const content = '用法：/permission auto 或 /permission default\n\n- auto: 自动模式，减少打扰\n- default: 默认模式，需要确认每次操作'
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ agentId: 'orchestrator', type: 'text', content })}\n\n`))
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ agentId: 'orchestrator', type: 'done', content })}\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' } })
      }
    }

    // Fetch attachments if provided
    let msgAttachments: TaskAttachment[] = []
    if (attachmentIds && attachmentIds.length > 0) {
      msgAttachments = await prisma.attachment.findMany({
        where: { id: { in: attachmentIds }, sessionId },
      }) as TaskAttachment[]
    }

    let createdUserMessageId: string | undefined
    if (!regenerate) {
      // 首条用户消息自动命名。只覆盖系统占位标题，失败不阻塞聊天。
      try {
        await maybeAutoTitleSession({
          sessionId,
          currentTitle: currentSession.title,
          message,
        })
      } catch (err) {
        console.warn(
          `[chat] 自动会话标题失败: ${err instanceof Error ? err.message : String(err)}`,
        )
      }

      const userMsg = await prisma.message.create({
        data: { role: 'user', rawContent: message, sessionId, replyToId },
      })
      createdUserMessageId = userMsg?.id
      // Link attachments to the message
      if (attachmentIds && attachmentIds.length > 0 && createdUserMessageId) {
        await prisma.attachment.updateMany({
          where: { id: { in: attachmentIds }, sessionId },
          data: { messageId: createdUserMessageId },
        })
      }
    }

    const encoder = new TextEncoder()
    const executionDeadlineMs = getExecutionDeadlineMs()
    const SSE_TIMEOUT_MS = Math.max(60 * 60_000, executionDeadlineMs + 10 * 60_000)
    const globalDeadline = Date.now() + executionDeadlineMs
    // 2C: Execute in durable background SessionRunner decoupled from this HTTP SSE
    // response. Closing/aborting/timing out this stream only unsubscribes from
    // SessionEventBus; SessionRunner keeps running, flushes EventLogger, and owns releaseLock().
    let streamClosed = false
    let sseTimeout: ReturnType<typeof setTimeout> | undefined
    let unsubscribeBus: (() => void) | undefined
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined

    const closeStream = () => {
      if (streamClosed) return
      streamClosed = true
      if (sseTimeout) {
        clearTimeout(sseTimeout)
        sseTimeout = undefined
      }
      unsubscribeBus?.()
      unsubscribeBus = undefined
      try { streamController?.close() } catch { /* 已关闭 */ }
    }

    const safeEnqueue = (event: unknown): boolean => {
      if (streamClosed || !streamController) return false
      try {
        streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        return true
      } catch {
        // 客户端已取消/流已关闭：退订总线，后台 SessionRunner 继续执行。
        closeStream()
        return false
      }
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
        if (createdUserMessageId) {
          safeEnqueue({
            agentId: 'user',
            type: 'user_message',
            content: message,
            messageId: createdUserMessageId,
          })
        }
        // Subscribe before starting the background run so no early frame can be missed.
        unsubscribeBus = sessionEventBus.subscribe(sessionId, (event) => {
          safeEnqueue(event)
        })

        sseTimeout = setTimeout(() => {
          if (streamClosed) return
          safeEnqueue({ agentId: 'orchestrator', type: 'error', content: '请求超时（60分钟），请重试' })
          closeStream()
        }, SSE_TIMEOUT_MS)

        const run = startSessionRun({
          sessionId,
          releaseLock,
          execute: async (sendEvent) => {
            const existingMembers = await prisma.sessionMember.findMany({
              where: { sessionId },
              include: { agent: true },
            })
            const existingAgents = existingMembers.filter(m => !m.agent.isOrchestrator).map(m => m.agent)

            if (regenerate) {
              const original = await prisma.message.findUnique({ where: { id: regenerate }, include: { attachments: true } })
              if (!original || original.sessionId !== sessionId) {
                sendEvent({ agentId: 'orchestrator', type: 'error', content: '原消息不存在' })
              } else if (isNonRegenerableMessage(original)) {
                sendEvent({
                  agentId: 'orchestrator',
                  type: 'error',
                  content: '架构计划与任务交付消息已绑定任务契约，不支持原地重新生成；请直接发送修改意见重新拆解，或在右侧任务卡点击「重做」。',
                })
              } else {
                const agent = original.agentId ? existingAgents.find(a => a.name === original.agentId) : null
                const agentName = agent?.name || 'orchestrator'
                sendEvent({ agentId: agentName, type: 'status', content: '重新生成中...' })

                const historyRows = typeof prisma.message?.findMany === 'function'
                  ? await prisma.message.findMany({
                      where: { sessionId },
                      orderBy: { createdAt: 'asc' },
                      include: { attachments: true },
                    })
                  : []
                const resolvedInput = resolveRegenerateInput(original, historyRows)
                const sourceUserRow = resolvedInput.sourceMessageId
                  ? historyRows.find(m => m.id === resolvedInput.sourceMessageId)
                  : undefined
                const regenAttachments = (sourceUserRow?.attachments?.length
                  ? sourceUserRow.attachments
                  : original.attachments) as TaskAttachment[]

                const { result } = await executeSingleAgent(
                  { id: agent?.id, name: agentName, systemPrompt: agent?.systemPrompt || '', platform: agent?.platform || 'claude-code', model: agent?.model || undefined, baseUrl: agent?.baseUrl, apiKey: agent?.apiKey, tools: agent?.tools, workDir, permissionMode },
                  resolvedInput.prompt,
                  resolvedInput.context,
                  (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
                  sessionId,
                  workDir,
                  regenAttachments
                )

                // P2-02: 执行期间可能已被 stop/delete 取消；取消后不得把结果写回原消息或发成功 done。
                if (isSessionCancelled(sessionId)) {
                  sendEvent({ agentId: agentName, type: 'text', content: '执行已停止' })
                  return
                }

                await prisma.message.update({ where: { id: regenerate }, data: { rawContent: result } })
                sendEvent({ agentId: agentName, type: 'done', content: result, messageId: regenerate })
              }
            } else if (mentionAll && existingAgents.length > 0) {
              await handleMentionAllDiscussion(message, sessionId, existingAgents, sendEvent, workDir)
            } else if (targetAgent) {
              const agent = existingAgents.find(a => a.name === targetAgent)
              if (!agent) {
                sendEvent({ agentId: 'orchestrator', type: 'error', content: `未找到名为 ${targetAgent} 的 Agent` })
              } else {
                await handleDirectAgentChat(agent, message, sessionId, sendEvent, workDir, permissionMode, msgAttachments)
              }
            } else if (currentSession.type === 'private' && existingAgents.length > 0) {
              try {
                await handleDirectAgentChat(existingAgents[0], message, sessionId, sendEvent, workDir, permissionMode, msgAttachments)
              } catch (err) {
                // 用户点停止/删除触发的取消应走外层统一「执行已停止」分支，不闪现 error 帧。
                if (isSessionCancelled(sessionId)) throw err
                sendEvent({ agentId: existingAgents[0].name, type: 'error', content: `执行失败: ${err instanceof Error ? err.message : String(err)}` })
              }
            } else {
              // Only hijack for create-agent flow in idle/done phases; during active
              // alignment/execution phases, route through the orchestrator state machine.
              const isCreateIntent =
                (currentSession.phase === 'idle' || currentSession.phase === 'done')
                && isCreateAgentIntent(message)

              if (isCreateIntent) {
                await handleCreateAgent(message, sessionId, sendEvent)
              } else {
                await handleOrchestratorDecision(message, sessionId, existingAgents, sendEvent, { phase: currentSession.phase, phaseStep: currentSession.phaseStep, decisionTrace: currentSession.decisionTrace }, msgAttachments, workDir, permissionMode, globalDeadline)
              }
            }
          },
        })
        lockHandedOff = true

        void run.beforeLockRelease.then(() => {
          closeStream()
        })
      },
      cancel() {
        // 客户端主动取消 body：只退订总线停止推流，不释放锁、不取消后台 SessionRunner。
        closeStream()
      },
    })

    const response = new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    })
    return response
  } finally {
    if (!lockHandedOff) releaseLock()
  }
}
