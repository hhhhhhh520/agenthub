'use client'
import { useState, useCallback, useRef, useEffect } from 'react'
import { createSeqGate, recordLastSeq, loadLastSeq } from '@/lib/events-replay'
import { createRequestEpoch } from '@/lib/hooks/latest-request'

interface Attachment {
  id: string
  filename: string
  mimeType: string
  size: number
}

interface Message {
  id: string
  role: 'user' | 'agent' | 'orchestrator'
  rawContent: string
  agentId?: string
  taskId?: string | null
  replyToId?: string
  replyTo?: { id: string; rawContent: string; role: string } | null
  isPinned?: boolean
  createdAt: string
  attachments?: Attachment[]
}

interface SSEEvent {
  agentId: string
  type: string
  content: string
  messageId?: string
  seq?: number           // §3.1 持久化事件的重放游标（text/done 等成品帧无 seq）
  replay?: boolean       // §3.1 补发帧标记（permission_request 不重新弹窗）
  data?: { requestId?: string; toolName?: string; toolInput?: Record<string, unknown> }
}

interface ToolCall {
  id: string
  agentId: string
  toolName: string
  toolInput: Record<string, unknown>
  toolResult?: string
  status: 'running' | 'completed'
}

export function useChat(sessionId: string | null) {
  const [messages, setMessages] = useState<Message[]>([])
  const [streaming, setStreaming] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [phase, setPhase] = useState<string>('idle')
  const [awaitingInput, setAwaitingInput] = useState<string | null>(null)
  const [pendingPermissions, setPendingPermissions] = useState<Array<{
    requestId: string
    toolName: string
    toolInput: Record<string, unknown>
    agentId: string
  }>>([])
  const [thinking, setThinking] = useState<Record<string, string>>({})
  const [toolCalls, setToolCalls] = useState<ToolCall[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const loadAbortRef = useRef<AbortController | null>(null)
  const requestEpochRef = useRef(createRequestEpoch())
  const sessionIdRef = useRef<string | null>(sessionId)
  sessionIdRef.current = sessionId
  const seqGateRef = useRef(createSeqGate(0))
  const streamBufferRef = useRef<Record<string, string>>({})
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const loadMessages = useCallback(async () => {
    if (!sessionId) return
    const requestId = requestEpochRef.current.next()
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller
    try {
      const res = await fetch(`/api/sessions/${sessionId}/messages`, { signal: controller.signal })
      const data = await res.json()
      // 迟到响应可能属于已切走的会话；只有最后一次请求允许写 messages。
      if (!requestEpochRef.current.isCurrent(requestId)) return
      setMessages(data)
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        console.warn('[useChat] loadMessages failed:', err)
      }
    } finally {
      if (loadAbortRef.current === controller) loadAbortRef.current = null
    }
  }, [sessionId])

  // §3.1: 事件分发统一入口——POST chat 流（首屏实时）与 EventSource 重放流共用。
  // 持久化事件（带 seq）经单调门去重（双通道同帧只处理一次），游标跨刷新恢复。
  const applyEvent = useCallback((event: SSEEvent) => {
    // 旧会话的 POST 流/节流定时器可能在切换后才把事件送达，不能写入新会话。
    if (sessionIdRef.current !== sessionId) return
    if (!seqGateRef.current.accept(event.seq)) return
    if (event.seq !== undefined && sessionId) recordLastSeq(sessionId, event.seq)

    if (event.type === 'done') {
      // Bug fix: extract message from orchestrator decision JSON if present
      let content = event.content
      if (event.agentId === 'orchestrator') {
        try {
          const parsed = JSON.parse(content)
          if (parsed.action && parsed.message && parsed.reason) {
            content = parsed.message
          }
        } catch { /* not JSON, use as-is */ }
      }

      if (event.messageId) {
        // Regenerate: replace existing message
        setMessages(prev => prev.map(m =>
          m.id === event.messageId ? { ...m, rawContent: content } : m
        ))
      } else {
        // New message: add to messages list
        setMessages(prev => [...prev, {
          id: crypto.randomUUID(),
          role: event.agentId === 'orchestrator' ? 'orchestrator' : 'agent',
          rawContent: content,
          agentId: event.agentId === 'orchestrator' ? undefined : event.agentId,
          createdAt: new Date().toISOString(),
        }])
      }
      // Bug fix: clear streaming for this agent to prevent duplicate display
      // Discard any buffered streaming content for this agent
      delete streamBufferRef.current[event.agentId]
      setStreaming(prev => { const next = { ...prev }; delete next[event.agentId]; return next })
      setThinking(prev => { const next = { ...prev }; delete next[event.agentId]; return next })
      setToolCalls(prev => prev.filter(tc => tc.agentId !== event.agentId))
    } else if (event.type === 'error') {
      setMessages(prev => [...prev, {
        id: crypto.randomUUID(),
        role: 'orchestrator',
        rawContent: event.content,
        createdAt: new Date().toISOString(),
      }])
      // 清除 streaming 状态，防止后续 text chunk 拼接到旧内容上
      delete streamBufferRef.current[event.agentId]
      setStreaming(prev => { const next = { ...prev }; delete next[event.agentId]; return next })
      setThinking(prev => { const next = { ...prev }; delete next[event.agentId]; return next })
      setToolCalls(prev => prev.filter(tc => tc.agentId !== event.agentId))
    } else if (event.type === 'awaiting_user_input') {
      setAwaitingInput(event.content)
      streamBufferRef.current = {}
      setStreaming({})
      setLoading(false)
    } else if (event.type === 'phase_transition') {
      setPhase(event.content)
      setAwaitingInput(null)
    } else if (event.type === 'task_status') {
      // Task status updates are handled by the agent panel polling
    } else if (event.type === 'session') {
      // CLI session ID - don't display, just ignore
    } else if (event.type === 'permission_request') {
      // §3.1: 补发帧不重新弹确认框——执行已结束的等待方必然已 resolve（弹了是
      // 死按钮）；执行中刷新的边界：等待方在服务端仍存活，但补发无法区分
      // "等待中"与"已结束"，统一不弹（与改动前"事件直接丢失"等价，用户可重发）
      if (event.replay) return
      setPendingPermissions(prev => [...prev, {
        requestId: event.data?.requestId || '',
        toolName: event.data?.toolName || '',
        toolInput: event.data?.toolInput || {},
        agentId: event.agentId,
      }])
    } else if (event.type === 'permission_cancel') {
      setPendingPermissions(prev => prev.filter(p => p.requestId !== event.data?.requestId))
    } else if (event.type === 'thinking') {
      // 思考过程：累积到 thinking 状态
      setThinking(prev => ({
        ...prev,
        [event.agentId]: (prev[event.agentId] || '') + event.content,
      }))
    } else if (event.type === 'tool_use') {
      // 工具调用：添加到 toolCalls 列表
      const toolCall: ToolCall = {
        id: crypto.randomUUID(),
        agentId: event.agentId,
        toolName: event.data?.toolName || 'unknown',
        toolInput: event.data?.toolInput || {},
        status: 'running',
      }
      setToolCalls(prev => [...prev, toolCall])
    } else if (event.type === 'tool_result') {
      // 工具结果：更新最后一个匹配的 toolCall
      setToolCalls(prev => {
        const updated = [...prev]
        // 找到最后一个同 agent 的 running 状态的 toolCall
        for (let i = updated.length - 1; i >= 0; i--) {
          if (updated[i].agentId === event.agentId && updated[i].status === 'running') {
            updated[i] = { ...updated[i], toolResult: event.content, status: 'completed' }
            break
          }
        }
        return updated
      })
    } else {
      // Throttle: buffer chunks, flush every 100ms to reduce re-renders
      streamBufferRef.current[event.agentId] =
        (streamBufferRef.current[event.agentId] || '') + event.content
      if (!streamTimerRef.current) {
        const timerSessionId = sessionId
        streamTimerRef.current = setTimeout(() => {
          if (sessionIdRef.current !== timerSessionId) return
          const snapshot = { ...streamBufferRef.current }
          streamBufferRef.current = {}
          streamTimerRef.current = null
          setStreaming(prev => {
            const next = { ...prev }
            for (const [id, buf] of Object.entries(snapshot)) {
              next[id] = (next[id] || '') + buf
            }
            return next
          })
        }, 100)
      }
    }
  }, [sessionId])

  // P3 #21: 切换会话必须中止旧流并清空瞬时状态，避免 A 会话的 streaming/权限/
  // 思考块/工具调用串到 B；游标同时切到 B 的 lastSeq（或 0），不能继承 A。
  useEffect(() => {
    abortRef.current?.abort()
    abortRef.current = null
    loadAbortRef.current?.abort()
    loadAbortRef.current = null
    requestEpochRef.current.invalidate()
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current)
      streamTimerRef.current = null
    }
    streamBufferRef.current = {}
    setMessages([])
    setStreaming({})
    setLoading(false)
    setPhase('idle')
    setAwaitingInput(null)
    setPendingPermissions([])
    setThinking({})
    setToolCalls([])
    if (sessionId) {
      seqGateRef.current = createSeqGate(loadLastSeq(sessionId))
    } else {
      seqGateRef.current = createSeqGate(0)
    }
  }, [sessionId])

  // §3.1 + 2C: 重放与后台 Runner 实时接管通道——连接内断线由 EventSource 原生自动重连
  // （带 Last-Event-ID）；页面刷新/多标签页后游标经 sessionStorage 恢复（?after=&live=1），
  // 当本地无活跃 POST 流时无缝接管后台 SessionRunner 的实时事件。
  useEffect(() => {
    if (!sessionId) return
    const es = new EventSource(`/api/sessions/${sessionId}/events?after=${seqGateRef.current.current()}&live=1`)
    es.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data) as SSEEvent
        // Non-sequenced live events are already delivered on the active local POST stream;
        // only consume them over EventSource when detached (page reload, second tab, or redo).
        if (event.seq === undefined && abortRef.current !== null) return
        if (event.seq === undefined) {
          if (event.type === 'text' || event.type === 'status') {
            setLoading(true)
          } else if (event.type === 'done' || event.type === 'error' || event.type === 'awaiting_user_input') {
            setLoading(false)
          }
        }
        applyEvent(event)
      } catch { /* 非 JSON 帧忽略 */ }
    }
    return () => es.close()
  }, [sessionId, applyEvent])

  const send = useCallback(async (content: string, mentionAll?: boolean, targetAgent?: string, replyToId?: string, regenerate?: string, attachmentIds?: string[]) => {
    if (!sessionId || (!content.trim() && !regenerate && (!attachmentIds || attachmentIds.length === 0))) return

    if (!regenerate) {
      const userMsg: Message = {
        id: crypto.randomUUID(),
        role: 'user',
        rawContent: content,
        replyToId,
        createdAt: new Date().toISOString(),
      }
      setMessages(prev => [...prev, userMsg])
    }
    setLoading(true)
    setStreaming({})

    const controller = new AbortController()
    abortRef.current = controller
    const isCurrentRequest = () => abortRef.current === controller

    try {
      const res = await fetch(`/api/sessions/${sessionId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: content, mentionAll, targetAgent, replyToId, regenerate, attachmentIds }),
        signal: controller.signal,
      })

      if (!res.ok) {
        if (!isCurrentRequest()) return
        let errorMsg = `请求失败 (${res.status})`
        try {
          const errData = await res.json()
          if (errData.error) errorMsg = errData.error
        } catch {}
        setMessages(prev => [...prev, {
          id: crypto.randomUUID(),
          role: 'orchestrator',
          rawContent: `Error: ${errorMsg}`,
          createdAt: new Date().toISOString(),
        }])
        return
      }

      // 首条消息可能触发服务端自动命名；通知侧栏刷新标题/排序。
      if (!regenerate && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('agenthub:sessions-changed'))
      }

      const reader = res.body?.getReader()
      if (!reader) return

      const decoder = new TextDecoder()
      let buffer = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          if (!isCurrentRequest()) return
          if (!line.startsWith('data: ')) continue
          let event: SSEEvent
          try {
            event = JSON.parse(line.slice(6))
          } catch {
            console.warn('SSE parse failed:', line.slice(6, 100))
            continue
          }

          applyEvent(event)
        }
      }
    } catch (err) {
      if (!isCurrentRequest()) return
      if ((err as Error).name !== 'AbortError') {
        console.error('Chat error:', err)
        setMessages(prev => [...prev, {
          id: crypto.randomUUID(),
          role: 'orchestrator',
          rawContent: `Error: 网络请求失败，请检查连接后重试。(${(err as Error).message || 'Unknown error'})`,
          createdAt: new Date().toISOString(),
        }])
      }
    } finally {
      // 只有仍持有当前 controller 的请求才能收尾；旧请求不能清掉新请求的 loading/停止句柄。
      if (abortRef.current === controller) {
        setLoading(false)
        abortRef.current = null
      }
    }
  }, [sessionId, applyEvent])

  const stop = useCallback(() => {
    if (!sessionId) return
    // 客户端 abort 只是断开 HTTP，不等于停止后台执行；先请求服务端取消（杀进程 +
    // 等真实退出），本地流立即断开。keepalive 保证页面离开时请求仍发出。
    void fetch(`/api/sessions/${sessionId}/stop`, { method: 'POST', keepalive: true }).catch((err) => {
      console.warn('[useChat] stop request failed:', err instanceof Error ? err.message : err)
    })
    abortRef.current?.abort()
  }, [sessionId])

  const respondPermission = useCallback(async (requestId: string, behavior: 'allow' | 'deny') => {
    if (!sessionId) return
    const target = pendingPermissions.find(p => p.requestId === requestId)
    if (!target) return
    await fetch(`/api/sessions/${sessionId}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId,
        behavior,
        agentId: target.agentId,
      }),
    })
    setPendingPermissions(prev => prev.filter(p => p.requestId !== requestId))
  }, [sessionId, pendingPermissions])

  // Cleanup streaming throttle timer on unmount
  useEffect(() => () => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current)
      streamTimerRef.current = null
    }
  }, [])

  return { messages, streaming, loading, send, stop, loadMessages, phase, awaitingInput, pendingPermissions, respondPermission, thinking, toolCalls }
}
