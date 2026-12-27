'use client'
import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { PanelRightOpen } from 'lucide-react'
import { SessionSidebar } from '@/components/session-sidebar'
import { ChatArea } from '@/components/chat-area'
import { AgentPanel } from '@/components/agent-panel'
import { CreateGroupDialog } from '@/components/create-group-dialog'
import { useSessions } from '@/lib/hooks/use-sessions'
import type { LiveActivitySnapshot } from '@/lib/live-task-activity'

const PANEL_WIDTH_KEY = 'agenthub:right-panel-width'
const DEFAULT_PANEL_WIDTH = 320
const MIN_PANEL_WIDTH = 260
const MAX_PANEL_WIDTH = 520

function ChatContent() {
  const { sessions, activeId, setActiveId, create, remove, removeMany, rename, archiveMany, refresh, isLoading } = useSessions()
  const [showCreateGroup, setShowCreateGroup] = useState(false)
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [liveActivity, setLiveActivity] = useState<LiveActivitySnapshot | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setLiveActivity(null)
  }, [activeId])

  useEffect(() => {
    try {
      const saved = Number(window.localStorage.getItem(PANEL_WIDTH_KEY))
      if (Number.isFinite(saved) && saved >= MIN_PANEL_WIDTH && saved <= MAX_PANEL_WIDTH) {
        setPanelWidth(saved)
      }
    } catch {
      // ignore storage errors
    }
  }, [])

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
      <SessionSidebar
        sessions={sessions}
        activeId={activeId}
        isLoading={isLoading}
        onSelect={setActiveId}
        onCreateGroup={() => setShowCreateGroup(true)}
        onQuickStart={async () => {
          const session = await create('与 Orchestrator 对话', 'orchestrator')
          await refresh()
          setActiveId(session.id)
        }}
        onDelete={remove}
        onDeleteMany={removeMany}
        onArchiveMany={archiveMany}
        onRename={rename}
      />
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
          sessionType={sessions.find(s => s.id === activeId)?.type}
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
