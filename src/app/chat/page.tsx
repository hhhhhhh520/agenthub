'use client'
import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useTheme } from 'next-themes'
import { Bot, Home, Moon, PanelLeftOpen, PanelRightOpen, Sun } from 'lucide-react'
import { SessionSidebar } from '@/components/session-sidebar'
import { ChatArea } from '@/components/chat-area'
import { AgentPanel } from '@/components/agent-panel'
import { CreateGroupDialog } from '@/components/create-group-dialog'
import { useSessions } from '@/lib/hooks/use-sessions'
import { useMounted } from '@/lib/hooks/use-mounted'
import type { LiveActivitySnapshot } from '@/lib/live-task-activity'

const PANEL_WIDTH_KEY = 'agenthub:right-panel-width'
const LEFT_COLLAPSED_KEY = 'agenthub:left-sidebar-collapsed'
const DEFAULT_PANEL_WIDTH = 320
const MIN_PANEL_WIDTH = 260
const MAX_PANEL_WIDTH = 520

function ChatContent() {
  const { sessions, activeId, setActiveId, create, remove, removeMany, rename, archiveMany, refresh, isLoading } = useSessions()
  const { theme, resolvedTheme, setTheme } = useTheme()
  const mounted = useMounted()
  const [showCreateGroup, setShowCreateGroup] = useState(false)
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [liveActivity, setLiveActivity] = useState<LiveActivitySnapshot | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const activeSession = sessions.find(s => s.id === activeId)
  const isDark = (resolvedTheme || theme) === 'dark'

  useEffect(() => {
    setLiveActivity(null)
  }, [activeId])

  useEffect(() => {
    try {
      const saved = Number(window.localStorage.getItem(PANEL_WIDTH_KEY))
      if (Number.isFinite(saved) && saved >= MIN_PANEL_WIDTH && saved <= MAX_PANEL_WIDTH) {
        setPanelWidth(saved)
      }
      if (window.localStorage.getItem(LEFT_COLLAPSED_KEY) === '1') {
        setLeftCollapsed(true)
      }
    } catch {
      // ignore storage errors
    }
  }, [])

  const toggleLeftCollapsed = useCallback((next: boolean) => {
    setLeftCollapsed(next)
    try {
      window.localStorage.setItem(LEFT_COLLAPSED_KEY, next ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }, [])

  // Ctrl+K / Cmd+K 快速展开并聚焦会话搜索框
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (leftCollapsed) {
          toggleLeftCollapsed(false)
          setTimeout(() => window.dispatchEvent(new Event('agenthub:focus-session-search')), 30)
        } else {
          window.dispatchEvent(new Event('agenthub:focus-session-search'))
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [leftCollapsed, toggleLeftCollapsed])

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setResizing(true)
  }, [])

  useEffect(() => {
    if (!resizing) return
    const onMove = (e: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect) return
      const next = Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(rect.right - e.clientX)))
      setPanelWidth(next)
    }
    const onUp = () => {
      setResizing(false)
      try {
        window.localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth))
      } catch {
        // ignore storage errors
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [resizing, panelWidth])

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      {leftCollapsed && (
        <div className="border-r border-border bg-sidebar/85 flex flex-col items-center gap-1.5 py-2.5 px-1.5 shrink-0">
          <button
            type="button"
            onClick={() => toggleLeftCollapsed(false)}
            title="展开左侧会话栏 (Ctrl+K)"
            aria-label="展开左侧会话栏"
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
          <Link
            href="/"
            title="返回工作区首页"
            aria-label="返回工作区首页"
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <Home className="h-4 w-4" />
          </Link>
          <Link
            href="/agents"
            title="智能体配置"
            aria-label="智能体配置"
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <Bot className="h-4 w-4" />
          </Link>
          {mounted && (
            <button
              type="button"
              onClick={() => setTheme(isDark ? 'light' : 'dark')}
              title={isDark ? '切换到浅色模式' : '切换到暗色模式'}
              aria-label={isDark ? '切换到浅色模式' : '切换到暗色模式'}
              className="mt-auto p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          )}
        </div>
      )}
      <div className={leftCollapsed ? 'hidden' : 'flex min-h-0 shrink-0'}>
        <SessionSidebar
          sessions={sessions}
          activeId={activeId}
          isLoading={isLoading}
          onSelect={setActiveId}
          onCreateGroup={() => setShowCreateGroup(true)}
          onQuickStart={async () => {
            const session = await create('与 Orchestrator 对话', 'group', undefined, undefined, { useDefaultWorkspace: true })
            if (session?.id) {
              await refresh()
              setActiveId(session.id)
            }
          }}
          onDelete={remove}
          onDeleteMany={removeMany}
          onArchiveMany={archiveMany}
          onRename={rename}
          onCollapse={() => toggleLeftCollapsed(true)}
        />
      </div>
      <CreateGroupDialog
        open={showCreateGroup}
        onOpenChange={setShowCreateGroup}
        onCreated={async (sessionId) => {
          await refresh()
          setActiveId(sessionId)
        }}
      />
      <div ref={containerRef} className="flex-1 flex min-w-0 overflow-hidden">
        <ChatArea
          sessionId={activeId}
          sessionType={activeSession?.type}
          sessionTitle={activeSession?.title}
          onLiveActivityChange={setLiveActivity}
        />
        {panelCollapsed && (
          <div className="border-l border-border bg-sidebar/80 flex flex-col items-center py-2.5 px-1 shrink-0">
            <button
              type="button"
              onClick={() => setPanelCollapsed(false)}
              title="展开右侧智能体与任务面板"
              aria-label="展开右侧任务面板"
              className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors"
            >
              <PanelRightOpen className="h-4 w-4" />
            </button>
          </div>
        )}
        <div className={panelCollapsed ? 'hidden' : 'flex min-h-0 shrink-0'}>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整右侧任务面板宽度"
            onMouseDown={startResize}
            title="左右拖动调整右侧任务面板宽度"
            className={`w-1.5 shrink-0 cursor-col-resize border-l border-border transition-colors ${
              resizing ? 'bg-primary/45' : 'bg-transparent hover:bg-primary/25'
            }`}
          />
          <AgentPanel
            sessionId={activeId}
            width={panelWidth}
            liveActivity={liveActivity}
            onCollapse={() => setPanelCollapsed(true)}
            onPrivateChat={async (agentId, agentName) => {
              // 从来源会话继承 projectDir（否则私聊 agent 的 workDir 回落 process.cwd()，"失忆"用户工作目录）
              await create(`私聊: ${agentName}`, 'private', [agentId], sessions.find(s => s.id === activeId)?.projectDir || undefined)
            }}
          />
        </div>
      </div>
    </div>
  )
}

export default function ChatPage() {
  return (
    <Suspense>
      <ChatContent />
    </Suspense>
  )
}
