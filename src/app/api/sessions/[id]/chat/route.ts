import { prisma } from '@/lib/db'
import { executeSingleAgent } from '@/lib/orchestrator'
import { acquireSessionLock } from '@/lib/session-lock'
import { handleCreateAgent } from '@/lib/services/agent-factory'
import { handleOrchestratorDecision, handleMentionAllDiscussion, handleDirectAgentChat, isCreateAgentIntent } from '@/lib/services/chat-router'
import { createEventLogger, type EventLogger } from '@/lib/services/event-log'
import { maybeAutoTitleSession } from '@/lib/services/session-title'
import { isSessionCancelled } from '@/lib/cancellation'
import { isSessionDeleting } from '@/lib/session-lifecycle'
import type { TaskAttachment } from '@/lib/adapter/types'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params

  let message: string, mentionAll: boolean | undefined, targetAgent: string | undefined, replyToId: string | undefined, regenerate: string | undefined, attachmentIds: string[] | undefined
  try {
    ({ message, mentionAll, targetAgent, replyToId, regenerate, attachmentIds } = await request.json())
  } catch {
    return new Response('Invalid JSON body', { status: 400 })
  }
  // Allow empty message if attachments or regenerate are present
  if ((!message || typeof message !== 'string') && (!attachmentIds || attachmentIds.length === 0) && !regenerate) {
    return new Response('message is required and must be a string', { status: 400 })
  }
  message = message || ''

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
      // Link attachments to the message
      if (attachmentIds && attachmentIds.length > 0) {
        await prisma.attachment.updateMany({
          where: { id: { in: attachmentIds }, sessionId },
          data: { messageId: userMsg.id },
        })
      }
    }

    const encoder = new TextEncoder()
    const SSE_TIMEOUT_MS = 60 * 60_000
    const globalDeadline = Date.now() + 50 * 60 * 1000
    // P2-06: 客户端取消/超时/推流异常后只停止推流，后台执行继续；锁仍由 start 的 finally 释放。
    let streamClosed = false
    let sseTimeout: ReturnType<typeof setTimeout> | undefined
    const stream = new ReadableStream({
      async start(controller) {
        const safeEnqueue = (event: unknown): boolean => {
          if (streamClosed) return false
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
            return true
          } catch {
            // 客户端已取消/流已关闭：不能再让 enqueue 异常穿透到业务 handler。
            streamClosed = true
            return false
          }
        }
        let eventLogger: EventLogger | undefined

        try {
          // roadmap §3.1: 四类过程事件持久化 + 帧 seq 化（eventLogger.stream 即推流）。
          // 持久化与推流解耦：streamClosed 后仍落库、只是不推流——刷新后按 seq 补发的前提。
          eventLogger = await createEventLogger(sessionId, {
            stream: (event) => {
              safeEnqueue(event)
            },
          })
          const sendEvent = eventLogger.sendEvent

          sseTimeout = setTimeout(() => {
            if (streamClosed) return
            safeEnqueue({ agentId: 'orchestrator', type: 'error', content: '请求超时（60分钟），请重试' })
            streamClosed = true
            try { controller.close() } catch {}
          }, SSE_TIMEOUT_MS)
          if (streamClosed) {
            clearTimeout(sseTimeout)
            sseTimeout = undefined
          }

          const existingMembers = await prisma.sessionMember.findMany({
            where: { sessionId },
            include: { agent: true },
          })
          const existingAgents = existingMembers.filter(m => !m.agent.isOrchestrator).map(m => m.agent)

          if (regenerate) {
            const original = await prisma.message.findUnique({ where: { id: regenerate }, include: { attachments: true } })
            if (!original || original.sessionId !== sessionId) {
              sendEvent({ agentId: 'orchestrator', type: 'error', content: '原消息不存在' })
            } else {
              const agent = original.agentId ? existingAgents.find(a => a.name === original.agentId) : null
              const agentName = agent?.name || 'orchestrator'
              sendEvent({ agentId: agentName, type: 'status', content: '重新生成中...' })

              const { result } = await executeSingleAgent(
                { id: agent?.id, name: agentName, systemPrompt: agent?.systemPrompt || '', platform: agent?.platform || 'claude-code', model: agent?.model || undefined, baseUrl: agent?.baseUrl, apiKey: agent?.apiKey, workDir, permissionMode },
                original.rawContent,
                '',
                (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
                sessionId,
                workDir,
                original.attachments as TaskAttachment[]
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
            const isCreateIntent = isCreateAgentIntent(message)

            if (isCreateIntent) {
              await handleCreateAgent(message, sessionId, sendEvent)
            } else {
              await handleOrchestratorDecision(message, sessionId, existingAgents, sendEvent, { phase: currentSession.phase, phaseStep: currentSession.phaseStep, decisionTrace: currentSession.decisionTrace }, msgAttachments, workDir, permissionMode, globalDeadline)
            }
          }
        } catch (error) {
          // 用户 stop / delete 时，进程被杀会以 send 错误形式冒出来；不要把停止说成系统故障。
          if (isSessionCancelled(sessionId)) {
            const stopped = '执行已停止'
            if (eventLogger) {
              eventLogger.sendEvent({ agentId: 'orchestrator', type: 'text', content: stopped })
              eventLogger.sendEvent({ agentId: 'orchestrator', type: 'done', content: stopped })
            } else {
              safeEnqueue({ agentId: 'orchestrator', type: 'text', content: stopped })
              safeEnqueue({ agentId: 'orchestrator', type: 'done', content: stopped })
            }
            return
          }

          console.error('[Chat API] Error:', error)
          const errMsg = error instanceof Error ? error.message : String(error)
          // 对用户友好的提示，隐藏技术细节
          let friendlyMsg = '处理消息时出错，请稍后重试'
          if (errMsg.includes('400') || errMsg.includes('Param')) {
            friendlyMsg = 'AI 服务暂时不可用，请检查 API 配置后重试'
          } else if (errMsg.includes('timeout') || errMsg.includes('超时')) {
            friendlyMsg = '请求超时，请稍后重试'
          } else if (errMsg.includes('ECONNREFUSED') || errMsg.includes('fetch')) {
            friendlyMsg = '无法连接到 AI 服务，请检查网络连接'
          }
          if (eventLogger) {
            eventLogger.sendEvent({ agentId: 'orchestrator', type: 'error', content: friendlyMsg })
          } else {
            // eventLogger 创建失败时仍要尽量给客户端一个帧；失败则只关闭流。
            safeEnqueue({ agentId: 'orchestrator', type: 'error', content: friendlyMsg })
          }
        } finally {
          if (sseTimeout) clearTimeout(sseTimeout)
          // §3.1: 流关闭前排空持久化写队列，保证断线补发不缺尾部。
          // flush 失败/异常不能跳过锁释放（锁泄漏会让该会话后续请求永久 429）。
          try {
            if (eventLogger) await eventLogger.flush()
          } catch (err) {
            console.warn('[Chat API] eventLogger.flush failed:', err instanceof Error ? err.message : err)
          }
          // 超时/取消/推流异常路径可能已关闭/失效；二次 close 抛 TypeError 必须吞掉，
          // 不能跳过锁释放（锁泄漏会让该会话后续请求永久 429）。
          try { controller.close() } catch { /* 已关闭 */ }
          releaseLock()
        }
      },
      cancel() {
        // 客户端主动取消 body：只停止推流，不释放锁、不取消后台执行。
        streamClosed = true
        if (sseTimeout) {
          clearTimeout(sseTimeout)
          sseTimeout = undefined
        }
      },
    })

    const response = new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    })
    // 从这里开始锁归 stream 的 finally 所有；外层 finally 不再释放。
    lockHandedOff = true
    return response
  } finally {
    if (!lockHandedOff) releaseLock()
  }
}
