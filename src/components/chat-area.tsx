'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useChat, type PendingPermissionState } from '@/lib/hooks/use-chat'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { getAgentStyle } from '@/lib/agent-colors'
import { parseMessage, stripProtocolMarkers } from '@/lib/message-parser'
import { normalizeAgentSelfIntro } from '@/lib/agent-identity'
import { SessionHeader, type SessionHeaderTaskCounts } from '@/components/session-header'
import { SessionProjectDirDialog } from '@/components/session-header-controls'
import { SystemEventNotice } from '@/components/system-event-notice'
import { SystemEventDrawer } from '@/components/system-event-drawer'
import { EmptyState } from '@/components/empty-state'
import { collectSystemEvents, groupMessagesForChat } from '@/lib/system-events'
import { isSystemTask, summarizeTaskBoard } from '@/lib/task-board'
import { getLastTraceEvent, getTaskStartedAt } from '@/lib/task-timing'
import { deriveWaitingReason } from '@/lib/waiting-state'
import { MessageActionMenu } from '@/components/message-action-menu'
import { formatMessageClock, formatMessageFullTime } from '@/lib/message-time'
import { COMPLETION_GUIDE_KEY } from '@/lib/onboarding'
import { ArrowDown, Pin, Info } from 'lucide-react'
import type { AttachmentPreview } from '@/components/attachment-input'
import { toast } from 'sonner'
import { MessageAttachmentList, MessageContent, MessageErrorBoundary } from './chat/message-content'
import { LiveActivityStream } from './chat/live-activity-stream'
import { PendingPermissionsBar, TaskRecoveryDialog } from './chat/composer-panels'
import { ChatComposer, type ReplyTarget } from './chat/chat-composer'
import { SteerQueueBar } from './chat/steer-queue-bar'
import { PlanConfirmCard, TEAM_REVIEW_PROMPT } from './chat/plan-confirm-card'
import { ContextActionBar } from './chat/context-action-bar'
import { BatchBroadcastCard } from './chat/batch-broadcast-card'
import { parseArchitectPlanMessage } from '@/lib/plan-message-parser'
import { isNonRegenerableMessage } from '@/lib/message-regenerate'
import { buildExecutionBroadcast } from '@/lib/batch-progress-summary'
import {
  clearSessionDraft,
  consumePendingInitialPrompt,
  loadSessionDraft,
  saveSessionDraft,
} from '@/lib/chat-drafts'
import { useChatDesktopAlerts } from '@/lib/hooks/use-chat-desktop-alerts'
import { toggleSessionPermission, useSessionTasksPoller } from '@/lib/hooks/use-chat-session-helpers'
import type { ChatNotificationState } from '@/lib/chat-notifications'
import type { LiveActivitySnapshot } from '@/lib/live-task-activity'

const ROLE_STYLES: Record<string, { bg: string; label: string }> = {
  user: {
    bg: 'bg-primary text-primary-foreground shadow-sm',
    label: '你',
  },
  orchestrator: {
    bg: 'bg-card text-card-foreground border border-border/80 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none',
    label: 'Orchestrator',
  },
}

interface MemberAgent {
  id: string
  name: string
  accentColor?: string
  platform?: string
}

interface SessionMeta {
  phase: string
  phaseStep: string
  projectDir: string
  permissionMode: string
  recoveredTaskCount?: number
  isRunning?: boolean
  pendingPermissions?: PendingPermissionState[]
  createdAt?: string
  updatedAt?: string
}

export function ChatArea({
  sessionId,
  sessionType,
  sessionTitle,
  onLiveActivityChange,
}: {
  sessionId: string | null
  sessionType?: string
  sessionTitle?: string
  onLiveActivityChange?: (snapshot: LiveActivitySnapshot) => void
}) {
  const { messages, streaming, loading, send, stop, steer, dismissSteer, steerNotes, steering, loadMessages, hydrateLiveState, phase, awaitingInput, pendingPermissions, respondPermission, thinking, toolCalls } = useChat(sessionId)
  const [input, setInput] = useState('')
  const [agentNames, setAgentNames] = useState<string[]>([])
  const [agentColorMap, setAgentColorMap] = useState<Record<string, string>>({})
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null)
  const [attachments, setAttachments] = useState<AttachmentPreview[]>([])
  const [showRecovery, setShowRecovery] = useState(false)
  const [recoveredCount, setRecoveredCount] = useState(0)
  const [sessionMeta, setSessionMeta] = useState<SessionMeta | null>(null)
  const [agentIdToName, setAgentIdToName] = useState<Record<string, string>>({})
  const [liveStep, setLiveStep] = useState('')
  const [systemDrawerOpen, setSystemDrawerOpen] = useState(false)
  const [editDirOpen, setEditDirOpen] = useState(false)
  const [messagesReady, setMessagesReady] = useState(false)
  const [waitingSince, setWaitingSince] = useState<string | null>(null)
  const waitingStartedRef = useRef<number | null>(null)
  const [showProductsGuide, setShowProductsGuide] = useState(false)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const nearBottomRef = useRef(true)
  const autoScrollGuardUntilRef = useRef(0)
  const initialScrolledSessionRef = useRef<string | null>(null)
  const autoSentSessionRef = useRef<string | null>(null)

  // 切换会话时加载对应草稿并清空上一会话瞬态回复/附件
  useEffect(() => {
    setInput(loadSessionDraft(sessionId))
    setReplyTo(null)
    setAttachments([])
    setShowScrollBottom(false)
    nearBottomRef.current = true
  }, [sessionId])

  const handleDraftChange = useCallback((next: string) => {
    setInput(next)
    saveSessionDraft(sessionId, next)
  }, [sessionId])

  const applyMembers = useCallback((members: Array<{ agent: MemberAgent }>) => {
    const names = members.map(m => m.agent.name)
    const colorMap: Record<string, string> = {}
    const idToName: Record<string, string> = {}
    members.forEach(m => {
      idToName[m.agent.id] = m.agent.name
      if (m.agent.accentColor) colorMap[m.agent.name] = m.agent.accentColor
    })
    setAgentNames(names)
    setAgentColorMap(colorMap)
    setAgentIdToName(idToName)
  }, [])

  useEffect(() => {
    if (!sessionId) {
      setSessionMeta(null)
      setLiveStep('')
      setMessagesReady(false)
      return
    }

    let cancelled = false
    const controller = new AbortController()

    setSessionMeta(null)
    setLiveStep('')
    setMessagesReady(false)

    const messagesPromise = loadMessages().finally(() => {
      if (!cancelled) setMessagesReady(true)
    })

    Promise.all([
      messagesPromise,
      fetch(`/api/sessions/${sessionId}/members`, { signal: controller.signal })
        .then(r => r.json())
        .then((members: Array<{ agent: MemberAgent }>) => {
          if (cancelled) return
          applyMembers(members)
        })
        .catch(err => {
          if (!cancelled && (err as Error).name !== 'AbortError') console.error(err)
        }),
      fetch(`/api/sessions/${sessionId}`, { signal: controller.signal })
        .then(r => r.ok ? r.json() : null)
        .then((session: SessionMeta | null) => {
          if (cancelled || !session) return
          setSessionMeta(session)
          hydrateLiveState(
            Boolean(session.isRunning),
            Array.isArray(session.pendingPermissions) ? session.pendingPermissions : [],
          )
          if (session.recoveredTaskCount && session.recoveredTaskCount > 0) {
            setRecoveredCount(session.recoveredTaskCount)
            setShowRecovery(true)
          }
        })
        .catch(err => {
          if (!cancelled && (err as Error).name !== 'AbortError') console.error(err)
        }),
    ])

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [sessionId, loadMessages, applyMembers, hydrateLiveState])

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    const refreshMembers = () => {
      fetch(`/api/sessions/${sessionId}/members`)
        .then(r => r.ok ? r.json() : [])
        .then((members: unknown) => {
          if (!cancelled && Array.isArray(members)) {
            applyMembers(members as Array<{ agent: MemberAgent }>)
          }
        })
        .catch(() => {})
    }
    const refreshSessionMeta = () => {
      fetch(`/api/sessions/${sessionId}`, { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then((session: SessionMeta | null) => {
          if (!cancelled && session) setSessionMeta(session)
        })
        .catch(() => {})
    }
    window.addEventListener('agenthub:members-changed', refreshMembers)
    window.addEventListener('agenthub:tasks-changed', refreshSessionMeta)
    return () => {
      cancelled = true
      window.removeEventListener('agenthub:members-changed', refreshMembers)
      window.removeEventListener('agenthub:tasks-changed', refreshSessionMeta)
    }
  }, [sessionId, applyMembers])

  useEffect(() => {
    if (!sessionId) return
    const onQuickSend = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; message?: string }>).detail
      if (!detail || detail.sessionId !== sessionId) return
      const text = detail.message?.trim()
      if (!text || loading) return
      void send(text)
    }
    window.addEventListener('agenthub:quick-send', onQuickSend)
    return () => window.removeEventListener('agenthub:quick-send', onQuickSend)
  }, [sessionId, loading, send])

  const effectivePhase = phase !== 'idle' ? phase : (sessionMeta?.phase || 'idle')
  const tasks = useSessionTasksPoller(sessionId, effectivePhase)

  useEffect(() => {
    if (awaitingInput) setLiveStep(awaitingInput)
  }, [awaitingInput])

  useEffect(() => {
    if (phase === 'idle' || phase === 'execution' || phase === 'done') setLiveStep('')
  }, [phase])

  const headerStep = effectivePhase === 'alignment'
    ? (liveStep || sessionMeta?.phaseStep || '')
    : ''

  const activeTask = tasks.find(t => (t.status === 'in_progress' || t.status === 'reviewing') && !isSystemTask(t.description, t.id))
  const boardSummary = summarizeTaskBoard(tasks)
  const taskCounts: SessionHeaderTaskCounts = {
    total: boardSummary.total,
    done: boardSummary.done,
    running: boardSummary.running,
    pending: boardSummary.pending,
    failed: boardSummary.failed + boardSummary.blocked,
    system: boardSummary.system,
  }
  const currentTask = activeTask
    ? {
        description: activeTask.description,
        agentName: activeTask.assignedAgentId ? agentIdToName[activeTask.assignedAgentId] : undefined,
        startedAt: getTaskStartedAt(activeTask) || undefined,
      }
    : undefined

  useEffect(() => {
    if (boardSummary.done === 0 || typeof window === 'undefined') return
    try {
      if (localStorage.getItem(COMPLETION_GUIDE_KEY) === '1') return
    } catch {
      // localStorage 不可用时仍展示一次
    }
    setShowProductsGuide(true)
  }, [boardSummary.done])

  const dismissProductsGuide = () => {
    setShowProductsGuide(false)
    try { localStorage.setItem(COMPLETION_GUIDE_KEY, '1') } catch { /* ignore */ }
  }
  const runningTool = toolCalls.find(tc => tc.status === 'running')?.toolName ?? null
  const waitingReason = deriveWaitingReason({
    loading,
    pendingPermissionCount: pendingPermissions.length,
    awaitingInput,
    retrying: !!activeTask && loading && getLastTraceEvent(activeTask.trace) === 'retry',
    runningTool,
    thinking: Object.keys(thinking).length > 0,
    streaming: Object.keys(streaming).length > 0,
  }).label
  const isWaiting = !!waitingReason

  useEffect(() => {
    if (!isWaiting) {
      waitingStartedRef.current = null
      setWaitingSince(null)
      return
    }
    if (waitingStartedRef.current === null) {
      const now = Date.now()
      waitingStartedRef.current = now
      setWaitingSince(new Date(now).toISOString())
    }
  }, [isWaiting])

  const systemEvents = useMemo(() => collectSystemEvents(messages, tasks), [messages, tasks])
  const chatItems = useMemo(() => groupMessagesForChat(messages), [messages])
  const executionBroadcast = useMemo(
    () => buildExecutionBroadcast(tasks, effectivePhase, agentIdToName),
    [tasks, effectivePhase, agentIdToName],
  )
  const liveLabelByKey = useMemo(() => {
    const map: Record<string, string> = { ...agentIdToName }
    for (const t of tasks) {
      const role = t.assignedAgentId ? agentIdToName[t.assignedAgentId] : undefined
      if (role) map[t.id] = role
    }
    return map
  }, [agentIdToName, tasks])

  useEffect(() => {
    onLiveActivityChange?.({ toolCalls, thinking, streaming })
  }, [toolCalls, thinking, streaming, onLiveActivityChange])

  // 创建群聊勾选「立即发送需求」后，首次进入空会话自动发出首条需求
  useEffect(() => {
    if (!sessionId || !messagesReady || loading) return
    if (messages.length > 0 || autoSentSessionRef.current === sessionId) return
    const pendingPrompt = consumePendingInitialPrompt(sessionId)
    if (!pendingPrompt) return
    autoSentSessionRef.current = sessionId
    clearSessionDraft(sessionId)
    setInput('')
    void send(pendingPrompt)
  }, [sessionId, messagesReady, messages.length, loading, send])

  const notifyState = useMemo<ChatNotificationState>(() => ({
    phase: effectivePhase,
    phaseStep: headerStep,
    awaitingInput,
    pendingPermissionCount: pendingPermissions.length,
    loading,
    taskDone: taskCounts.done,
    taskTotal: taskCounts.total,
    taskFailed: taskCounts.failed,
    sessionTitle,
  }), [effectivePhase, headerStep, awaitingInput, pendingPermissions.length, loading, taskCounts.done, taskCounts.total, taskCounts.failed, sessionTitle])

  const { desktopNotifyEnabled, toggleDesktopNotify } = useChatDesktopAlerts(sessionId, notifyState)

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    nearBottomRef.current = true
    setShowScrollBottom(false)
    autoScrollGuardUntilRef.current = Date.now() + (behavior === 'smooth' ? 700 : 120)
    bottomRef.current?.scrollIntoView({ behavior })
  }, [])

  // 会话首次加载消息时瞬时定位到底部，避免 smooth 动画中途误触发「回到底部」按钮
  useEffect(() => {
    if (!sessionId || !messagesReady) return
    if (initialScrolledSessionRef.current === sessionId) return
    initialScrolledSessionRef.current = sessionId
    requestAnimationFrame(() => scrollToBottom('auto'))
  }, [sessionId, messagesReady, scrollToBottom])

  useEffect(() => {
    if (nearBottomRef.current && initialScrolledSessionRef.current === sessionId) {
      scrollToBottom('auto')
    }
  }, [sessionId, messages, streaming, scrollToBottom])

  const handleTogglePermissionMode = useCallback(async () => {
    if (!sessionId || loading) return
    const nextMode = await toggleSessionPermission(sessionId, sessionMeta?.permissionMode)
    if (nextMode) {
      setSessionMeta(prev => (prev ? { ...prev, permissionMode: nextMode } : prev))
    }
  }, [sessionId, loading, sessionMeta?.permissionMode])

  const handleQuickAction = useCallback((text: string, opts?: { mentionAll?: boolean }) => {
    if (loading || !text.trim()) return
    send(text, opts?.mentionAll === true ? true : undefined)
  }, [loading, send])

  const latestPlanMessageId = useMemo(() => {
    for (let i = chatItems.length - 1; i >= 0; i--) {
      const it = chatItems[i]
      if (it.type === 'message' && it.message.role === 'agent' && parseArchitectPlanMessage(it.message.rawContent)) {
        return it.message.id
      }
    }
    return null
  }, [chatItems])

  if (!sessionId) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState
          title="选择一个会话开始"
          description="从左侧选择会话，或点击「创建群聊」描述你的需求。"
          className="max-w-sm"
        />
      </div>
    )
  }

  const canSteer = loading && effectivePhase === 'execution'

  const handleSend = () => {
    if (loading) {
      if (!canSteer) {
        toast.info('仅在任务执行阶段运行中支持插话，请等待当前回复完成后发送')
        return
      }
      const steerText = input.trim()
      if (!steerText || steering) return
      void steer(steerText).then(res => {
        if (res.ok) {
          setInput('')
          clearSessionDraft(sessionId)
          toast.success('已加入运行中插话队列，将在下批任务或重试生效')
        } else {
          toast.error(res.error || '发送插话失败')
        }
      })
      return
    }
    if (attachments.some(a => a.uploading)) {
      toast.error('附件仍在上传中，请稍候')
      return
    }
    const mentionAll = input.includes('@所有人')
    let targetAgent: string | undefined
    if (!mentionAll) {
      const match = input.match(/@(\S+)/)
      if (match && agentNames.includes(match[1])) {
        targetAgent = match[1]
      }
    }
    const attachmentIds = attachments.filter(a => !a.uploading).map(a => a.id)
    const trimmed = input.trim()
    if (trimmed.startsWith('/permission')) {
      const mode = trimmed.split(/\s+/)[1]
      if (mode === 'auto' || mode === 'default') {
        setSessionMeta(prev => prev ? { ...prev, permissionMode: mode } : prev)
      }
    }
    send(input, mentionAll, targetAgent, replyTo?.id, undefined, attachmentIds.length > 0 ? attachmentIds : undefined)
    setInput('')
    clearSessionDraft(sessionId)
    setReplyTo(null)
    setAttachments([])
  }

  const handleCopy = (content: string) => {
    navigator.clipboard.writeText(stripProtocolMarkers(content))
      .then(() => toast.success('已复制消息内容'))
      .catch(() => toast.error('复制失败'))
  }

  const handleQuote = (content: string) => {
    handleDraftChange(stripProtocolMarkers(content))
  }

  const handleCopyProjectDir = () => {
    const dir = sessionMeta?.projectDir?.trim()
    if (!dir) {
      toast.info('当前会话未指定项目目录，使用应用工作目录')
      return
    }
    navigator.clipboard.writeText(dir)
      .then(() => toast.success('项目目录已复制'))
      .catch(() => toast.error('复制项目目录失败'))
  }

  const handleRegenerate = (messageId: string) => {
    send('', undefined, undefined, undefined, messageId)
  }

  const handlePin = async (messageId: string, isPinned: boolean) => {
    await fetch(`/api/sessions/${sessionId}/messages/${messageId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isPinned }),
    })
    loadMessages()
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-background">
      <SessionHeader
        sessionType={sessionType}
        phase={effectivePhase}
        phaseStep={headerStep}
        projectDir={sessionMeta?.projectDir}
        permissionMode={sessionMeta?.permissionMode}
        pendingPermissionCount={pendingPermissions.length}
        systemEventCount={systemEvents.length}
        onOpenSystemEvents={() => setSystemDrawerOpen(true)}
        taskCounts={taskCounts}
        currentTask={currentTask}
        loading={loading}
        sessionStartedAt={sessionMeta?.createdAt}
        waitingReason={waitingReason}
        waitingSince={waitingSince}
        onStop={stop}
        onCopyProjectDir={handleCopyProjectDir}
        onEditProjectDir={() => setEditDirOpen(true)}
        onTogglePermissionMode={() => { void handleTogglePermissionMode() }}
        desktopNotifyEnabled={desktopNotifyEnabled}
        onToggleDesktopNotify={() => { void toggleDesktopNotify() }}
      />
      {showProductsGuide && (
        <div className="border-b border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200 flex items-center gap-2">
          <Info className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0">
            任务完成后可在右侧任务卡「查看 Diff」审阅并 Accept/Reject；文件卡片可下载；点「轨迹」可查看执行记录。
          </span>
          <button
            type="button"
            onClick={dismissProductsGuide}
            className="ml-auto shrink-0 font-medium underline underline-offset-2"
          >
            知道了
          </button>
        </div>
      )}
      <div data-testid="chat-scroll-area" className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
        <ScrollArea className="flex-1 min-h-0 overflow-hidden px-5 py-6" onScroll={(e) => {
          if (Date.now() < autoScrollGuardUntilRef.current) return
          const el = e.currentTarget
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 150
          nearBottomRef.current = nearBottom
          setShowScrollBottom(!nearBottom)
        }}>
          <div className="space-y-5 max-w-3xl mx-auto">
          {messagesReady && chatItems.length === 0 && !loading &&
            Object.keys(streaming).length === 0 &&
            Object.keys(thinking).length === 0 &&
            toolCalls.length === 0 && (
              <EmptyState
                title="还没有消息"
                description="在下方描述你的目标，Orchestrator 会先和你对齐需求，再拆解任务。"
              />
            )}
          {chatItems.map(item => {
            if (item.type === 'system') {
              return (
                <SystemEventNotice
                  key={`system-${item.events[0].id}`}
                  events={item.events}
                  onOpen={() => setSystemDrawerOpen(true)}
                />
              )
            }
            const msg = item.message
            const replyText = msg.replyTo ? stripProtocolMarkers(msg.replyTo.rawContent) : ''
            const replyPreview = msg.replyTo
              ? (
                <div className="text-xs text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-800 rounded px-2 py-1 mb-1 border-l-2 border-gray-300 dark:border-gray-600">
                  {replyText.slice(0, 80)}{replyText.length > 80 ? '...' : ''}
                </div>
              )
              : null

            if (msg.role === 'agent' && msg.agentId) {
              const style = getAgentStyle(msg.agentId, agentColorMap[msg.agentId])
              const parsedPlan = parseArchitectPlanMessage(msg.rawContent)
              const parsed = parsedPlan ? null : parseMessage(normalizeAgentSelfIntro(msg.rawContent, msg.agentId))
              const agentName = agentIdToName[msg.agentId] || msg.agentId
              const canApprovePlan =
                !!parsedPlan
                && msg.id === latestPlanMessageId
                && effectivePhase === 'alignment'
                && headerStep === 'architect_plan'
              return (
                <div key={msg.id} className="flex gap-2.5 max-w-[92%] sm:max-w-[86%] group relative">
                  {msg.isPinned && (
                    <Pin className="absolute -top-1 -left-1 w-3 h-3 text-amber-500 fill-amber-500 z-10" />
                  )}
                  <Avatar size="sm">
                    <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
                  </Avatar>
                  <div className={`${parsedPlan ? 'flex-1 min-w-0 space-y-1.5' : `rounded-2xl p-4 ${style.bg} flex-1 min-w-0`}`}>
                    <div className={`flex items-start justify-between gap-2 ${parsedPlan ? 'px-0.5' : 'mb-1.5'}`}>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-xs font-semibold text-foreground/90">{agentName}</span>
                        <time
                          dateTime={msg.createdAt}
                          title={formatMessageFullTime(msg.createdAt)}
                          className="shrink-0 text-xs font-normal text-muted-foreground"
                        >
                          {formatMessageClock(msg.createdAt)}
                        </time>
                      </div>
                      <MessageActionMenu
                        role="agent"
                        isPinned={msg.isPinned}
                        onReply={() => setReplyTo({ id: msg.id, rawContent: msg.rawContent, role: msg.agentId || 'agent' })}
                        onCopy={() => handleCopy(msg.rawContent)}
                        onQuote={() => handleQuote(msg.rawContent)}
                        onRegenerate={!parsedPlan && !isNonRegenerableMessage(msg) ? () => handleRegenerate(msg.id) : undefined}
                        onPin={() => handlePin(msg.id, !msg.isPinned)}
                      />
                    </div>
                    {replyPreview}
                    <MessageAttachmentList attachments={msg.attachments} />
                    <MessageErrorBoundary>
                      {parsedPlan ? (
                        <PlanConfirmCard
                          plan={parsedPlan}
                          canApprove={canApprovePlan}
                          loading={loading}
                          onApprove={() => handleQuickAction('确认执行')}
                          onTeamReview={() => handleQuickAction(TEAM_REVIEW_PROMPT, { mentionAll: true })}
                        />
                      ) : (
                        parsed && <MessageContent parsed={parsed} />
                      )}
                    </MessageErrorBoundary>
                  </div>
                </div>
              )
            }
            const style = ROLE_STYLES[msg.role] || ROLE_STYLES.orchestrator
            const roleName = msg.role === 'orchestrator' ? 'Orchestrator' : (msg.agentId || '智能体')
            const parsed = parseMessage(
              msg.role === 'user' ? msg.rawContent : normalizeAgentSelfIntro(msg.rawContent, roleName),
            )
            const isUser = msg.role === 'user'
            return (
              <div
                key={msg.id}
                className={`${isUser ? 'max-w-[85%] sm:max-w-[60%] ml-auto' : 'max-w-[90%] sm:max-w-[78%]'} rounded-xl p-3 ${style.bg} group relative`}
              >
                {msg.isPinned && (
                  <Pin className="absolute -top-1 -right-1 w-3 h-3 text-amber-500 fill-amber-500 z-10" />
                )}
                <div className="flex items-start justify-between gap-2 mb-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-xs font-semibold opacity-80">{style.label}</span>
                    <time
                      dateTime={msg.createdAt}
                      title={formatMessageFullTime(msg.createdAt)}
                      className="shrink-0 text-xs font-normal opacity-60"
                    >
                      {formatMessageClock(msg.createdAt)}
                    </time>
                  </div>
                  <MessageActionMenu
                    role={msg.role}
                    isPinned={msg.isPinned}
                    onReply={() => setReplyTo({ id: msg.id, rawContent: msg.rawContent, role: msg.role })}
                    onCopy={() => handleCopy(msg.rawContent)}
                    onQuote={() => handleQuote(msg.rawContent)}
                    onRegenerate={msg.role !== 'user' && !isNonRegenerableMessage(msg) ? () => handleRegenerate(msg.id) : undefined}
                    onPin={() => handlePin(msg.id, !msg.isPinned)}
                  />
                </div>
                {replyPreview}
                <MessageAttachmentList attachments={msg.attachments} />
                <MessageErrorBoundary><MessageContent parsed={parsed} markdown={msg.role !== 'user'} /></MessageErrorBoundary>
              </div>
            )
          })}
          {sessionId && (
            <BatchBroadcastCard
              summary={executionBroadcast}
              sessionId={sessionId}
              onOpenDiff={(taskId) => {
                window.dispatchEvent(new CustomEvent('agenthub:inspect-task', {
                  detail: { sessionId, taskId, mode: 'diff' },
                }))
              }}
              onOpenTrace={(taskId) => {
                window.dispatchEvent(new CustomEvent('agenthub:inspect-task', {
                  detail: { sessionId, taskId, mode: 'trace' },
                }))
              }}
              onOpenAcceptAll={() => {
                window.dispatchEvent(new CustomEvent('agenthub:open-accept-all', {
                  detail: { sessionId },
                }))
              }}
              onOpenDag={() => {
                window.dispatchEvent(new CustomEvent('agenthub:open-dag', {
                  detail: { sessionId },
                }))
              }}
            />
          )}
          <LiveActivityStream
            thinking={thinking}
            toolCalls={toolCalls}
            streaming={streaming}
            agentColorMap={agentColorMap}
            labelByKey={liveLabelByKey}
          />
          <div ref={bottomRef} />
        </div>
      </ScrollArea>
        {showScrollBottom && (
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            aria-label="回到底部"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-1.5 rounded-full border border-border bg-card/95 backdrop-blur-sm px-3.5 py-1.5 text-xs font-medium text-foreground shadow-md hover:bg-accent transition-colors"
          >
            <ArrowDown className="h-3.5 w-3.5 text-primary" />
            回到底部
          </button>
        )}
      </div>
      <ContextActionBar
        awaitingInput={awaitingInput}
        phase={effectivePhase}
        phaseStep={headerStep}
        loading={loading}
        hasResumableTasks={taskCounts.pending > 0 || taskCounts.failed > 0}
        onQuickAction={handleQuickAction}
      />
      <PendingPermissionsBar
        pendingPermissions={pendingPermissions}
        onRespond={respondPermission}
      />
      <SteerQueueBar
        notes={steerNotes}
        running={canSteer}
        onDismiss={(noteId) => {
          void dismissSteer(noteId)
        }}
      />
      <ChatComposer
        sessionId={sessionId}
        input={input}
        onInputChange={handleDraftChange}
        attachments={attachments}
        onAttachmentsChange={setAttachments}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        loading={loading}
        canSteer={canSteer}
        steering={steering}
        agentNames={agentNames}
        agentColorMap={agentColorMap}
        onSend={handleSend}
        onStop={stop}
      />
      <SessionProjectDirDialog
        open={editDirOpen}
        sessionId={sessionId}
        currentDir={sessionMeta?.projectDir || ''}
        onOpenChange={setEditDirOpen}
        onSaved={(nextDir) => {
          setSessionMeta(prev => prev ? { ...prev, projectDir: nextDir } : prev)
          window.dispatchEvent(new Event('agenthub:project-dir-changed'))
        }}
      />
      <TaskRecoveryDialog
        open={showRecovery}
        recoveredCount={recoveredCount}
        onOpenChange={setShowRecovery}
        onContinue={() => { setShowRecovery(false); send('继续执行未完成的任务') }}
      />
      <SystemEventDrawer
        open={systemDrawerOpen}
        onOpenChange={setSystemDrawerOpen}
        events={systemEvents}
      />
    </div>
  )
}
