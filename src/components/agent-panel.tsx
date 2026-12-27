'use client'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Activity, BookOpen, GitBranch, List, Maximize2, Network, PanelRightClose } from 'lucide-react'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'
import { getAgentStyle } from '@/lib/agent-colors'
import { createTaskPoller } from '@/lib/task-poller'
import { assertOkResponse } from '@/lib/http-error'
import { CreateAgentDialog } from '@/components/create-agent-dialog'
import { ProviderImportDialog } from '@/components/provider-import-dialog'
import { TaskCard } from '@/components/task-card'
import { TaskTraceDialog, type TraceEntry } from '@/components/task-trace-dialog'
import { TaskDiffDialog } from '@/components/task-diff-dialog'
import { TaskDagDialog, TaskDagGraph } from '@/components/task-dag-graph'
import { AcceptAllDialog } from '@/components/accept-all-dialog'
import { SessionRunsDrawer, type SessionRunsPayload } from '@/components/session-runs-drawer'
import { ProjectMemoryDrawer, type SessionMemoryPayload } from '@/components/project-memory-drawer'
import { parseReviewState } from '@/lib/u14/review'
import { EmptyState } from '@/components/empty-state'
import {
  isSystemTask,
  splitTaskBoard,
  summarizeTaskBoard,
  summarizeTasks,
  systemTaskTitle,
  taskDisplayTitle,
  type TaskBoardCounts,
} from '@/lib/task-board'
import { toast } from 'sonner'

interface Agent {
  id: string
  name: string
  expertise: string
  systemPrompt?: string
  platform: string
  model?: string
  baseUrl?: string
  apiKey?: string
  accentColor: string
  capabilities: string
  parsedCapabilities: string[]
  isPreset: boolean
}

interface Task {
  id: string
  description: string
  status: string
  assignedAgentId?: string
  dependencies: string
  declaredFiles?: string
  trace?: string
}

const parseCaps = (caps: string): string[] => {
  try { return JSON.parse(caps) } catch { return [] }
}

export function AgentPanel({
  sessionId,
  width,
  onCollapse,
  onPrivateChat,
}: {
  sessionId: string | null
  width?: number
  onCollapse?: () => void
  onPrivateChat?: (agentId: string, agentName: string) => void
}) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [tasksLoading, setTasksLoading] = useState(true)
  const [expandedTasks, setExpandedTasks] = useState<Set<string>>(new Set())
  const [traceTask, setTraceTask] = useState<Task | null>(null)
  const [diffTask, setDiffTask] = useState<Task | null>(null)
  const [acceptAllOpen, setAcceptAllOpen] = useState(false)
  const [taskViewMode, setTaskViewMode] = useState<'list' | 'dag'>('list')
  const [dagDialogOpen, setDagDialogOpen] = useState(false)
  const [runsDrawerOpen, setRunsDrawerOpen] = useState(false)
  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false)
  const [runsBadge, setRunsBadge] = useState<{ attempts: number; resumable: boolean; budgetExceeded: boolean }>({
    attempts: 0,
    resumable: false,
    budgetExceeded: false,
  })
  const [memoryCount, setMemoryCount] = useState(0)
  const [memoryRefreshTick, setMemoryRefreshTick] = useState(0)
  const [tab, setTab] = useState<'agents' | 'tasks'>('tasks')
  const [showCreate, setShowCreate] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [editingAgent, setEditingAgent] = useState<Agent | null>(null)
  const [redoTask, setRedoTask] = useState<Task | null>(null)
  const [redoDescription, setRedoDescription] = useState('')
  const [redoLoading, setRedoLoading] = useState(false)
  const [redoPollFast, setRedoPollFast] = useState(false)
  const sessionIdRef = useRef<string | null>(sessionId)
  const agentsAbortRef = useRef<AbortController | null>(null)
  const redoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    sessionIdRef.current = sessionId
    setRedoPollFast(false)
    setAcceptAllOpen(false)
    setDagDialogOpen(false)
    setRunsDrawerOpen(false)
    setMemoryDrawerOpen(false)
    setRunsBadge({ attempts: 0, resumable: false, budgetExceeded: false })
    setMemoryCount(0)
    if (redoTimerRef.current) {
      clearTimeout(redoTimerRef.current)
      redoTimerRef.current = null
    }
    return () => {
      if (redoTimerRef.current) {
        clearTimeout(redoTimerRef.current)
        redoTimerRef.current = null
      }
    }
  }, [sessionId])

  const loadAgents = useCallback(async () => {
    agentsAbortRef.current?.abort()
    if (!sessionId) { setAgentsLoading(false); return }
    const controller = new AbortController()
    agentsAbortRef.current = controller
    const targetSessionId = sessionId
    setAgentsLoading(true)
    try {
      const res = await fetch(`/api/sessions/${targetSessionId}/agents`, { signal: controller.signal })
      if (!res.ok) throw new Error(`${res.status}`)
      const sessionAgents = await res.json()
      if (controller.signal.aborted || sessionIdRef.current !== targetSessionId) return
      if (Array.isArray(sessionAgents) && sessionAgents.length > 0) {
        setAgents(sessionAgents.map((a: Agent) => ({ ...a, parsedCapabilities: parseCaps(a.capabilities) })))
      } else {
        // Session has no agent members — fall back to global agent list
        const globalRes = await fetch('/api/agents', { signal: controller.signal })
        if (!globalRes.ok) throw new Error(`${globalRes.status}`)
        const globalAgents = await globalRes.json()
        if (controller.signal.aborted || sessionIdRef.current !== targetSessionId) return
        setAgents(globalAgents.map((a: Agent) => ({ ...a, parsedCapabilities: parseCaps(a.capabilities) })))
      }
    } catch (err) {
      if (controller.signal.aborted || sessionIdRef.current !== targetSessionId) return
      console.error('Failed to load agents:', err)
      toast.error('加载智能体列表失败')
    } finally {
      if (agentsAbortRef.current === controller) {
        setAgentsLoading(false)
      }
    }
  }, [sessionId])

  useEffect(() => {
    loadAgents()
    return () => { agentsAbortRef.current?.abort() }
  }, [loadAgents])

  useEffect(() => {
    if (!sessionId) { setTasksLoading(false); return }
    const poller = createTaskPoller({
      fetchTasks: (signal) =>
        fetch(`/api/sessions/${sessionId}/tasks`, { signal }).then((r) => {
          if (!r.ok) throw new Error(`${r.status}`)
          return r.json()
        }),
      setTasks: (updater) => setTasks((prev) => updater(prev) as Task[]),
      setLoading: (loading) => setTasksLoading(loading),
      redoFast: redoPollFast,
    })
    return () => poller.stop()
  }, [sessionId, redoPollFast])

  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    const targetId = sessionId
    fetch(`/api/sessions/${targetId}/runs`, { signal: controller.signal, cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((payload: SessionRunsPayload | null) => {
        if (controller.signal.aborted || sessionIdRef.current !== targetId || !payload) return
        setRunsBadge({
          attempts: payload.summary?.totalAttempts ?? 0,
          resumable: Boolean(payload.resumable),
          budgetExceeded: payload.budget ? !payload.budget.ok : false,
        })
      })
      .catch(() => {})
    return () => controller.abort()
  }, [sessionId, tasks.length, runsDrawerOpen])

  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    const targetId = sessionId
    fetch(`/api/sessions/${targetId}/memory`, { signal: controller.signal, cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((payload: SessionMemoryPayload | null) => {
        if (controller.signal.aborted || sessionIdRef.current !== targetId || !payload) return
        const count = (payload.memoryContent?.trim() ? 1 : 0)
          + (payload.skills?.length ?? 0)
          + (payload.lessons?.length ?? 0)
        setMemoryCount(count)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [sessionId, memoryRefreshTick, memoryDrawerOpen])

  // Memoize parsed traces to avoid JSON.parse on every render
  const parsedTraces = useMemo(() => {
    const map = new Map<string, TraceEntry[]>()
    for (const task of tasks) {
      try {
        const parsed: unknown = JSON.parse(task.trace || '[]')
        map.set(task.id, Array.isArray(parsed) ? parsed as TraceEntry[] : [])
      } catch {
        map.set(task.id, [])
      }
    }
    return map
  }, [tasks])

  const reviewStatuses = useMemo(() => {
    const map = new Map<string, string>()
    for (const task of tasks) {
      map.set(task.id, parseReviewState(task.trace, { hasWorkspace: !!task.trace?.includes('review') })?.status || '')
    }
    return map
  }, [tasks])

  const pendingAcceptCount = useMemo(
    () => tasks.filter(t => t.status === 'completed' && reviewStatuses.get(t.id) === 'pending').length,
    [tasks, reviewStatuses],
  )

  const { batches, systemTasks } = useMemo(() => splitTaskBoard(tasks), [tasks])
  const boardSummary = useMemo(() => summarizeTaskBoard(tasks), [tasks])
  const agentNameById = useMemo(
    () => new Map(agents.map(agent => [agent.id, agent.name])),
    [agents],
  )

  const taskById = useMemo(
    () => new Map(tasks.map(t => [t.id, t])),
    [tasks],
  )
  const handleDagOpenDiff = useCallback((taskId: string) => {
    const t = taskById.get(taskId)
    if (t) setDiffTask(t)
  }, [taskById])
  const handleDagOpenTrace = useCallback((taskId: string) => {
    const t = taskById.get(taskId)
    if (t) setTraceTask(t)
  }, [taskById])
  const handleDagRedo = useCallback((taskId: string) => {
    const t = taskById.get(taskId)
    if (t) {
      setRedoTask(t)
      setRedoDescription(t.description)
    }
  }, [taskById])

  const toggleTask = (id: string) => {
    setExpandedTasks(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const traceTaskTitle = traceTask
    ? (isSystemTask(traceTask.description, traceTask.id)
        ? systemTaskTitle(traceTask.description)
        : taskDisplayTitle(traceTask.description))
    : ''

  return (
    <div
      style={width ? { width: `${width}px` } : undefined}
      className={`${width ? 'shrink-0' : 'w-80 shrink-0'} bg-sidebar/80 flex flex-col min-h-0 overflow-hidden`}
    >
      <div className="flex items-center border-b border-border bg-card/70">
        <button
          className={`flex-1 p-2.5 text-sm font-medium transition-colors ${tab === 'agents' ? 'border-b-2 border-primary text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
          onClick={() => setTab('agents')}
        >
          智能体 ({agents.length})
        </button>
        <button
          className={`flex-1 p-2.5 text-sm font-medium transition-colors ${tab === 'tasks' ? 'border-b-2 border-primary text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
          onClick={() => setTab('tasks')}
        >
          任务 ({tasks.length})
        </button>
        {onCollapse && (
          <button
            type="button"
            onClick={onCollapse}
            title="收起右侧任务面板"
            aria-label="收起右侧任务面板"
            className="px-2 py-2 text-muted-foreground hover:text-foreground transition-colors shrink-0"
          >
            <PanelRightClose className="h-4 w-4" />
          </button>
        )}
      </div>
      <ScrollArea className="flex-1 min-h-0 overflow-hidden">
        <div className="p-3 space-y-2">
          {tab === 'agents' && (
            <>
              <div className="flex gap-1">
                <Button variant="outline" size="sm" className="flex-1" onClick={() => setShowCreate(true)}>
                  + 创建智能体
                </Button>
                <Button variant="outline" size="sm" className="flex-1" onClick={() => setShowImport(true)}>
                  导入服务商
                </Button>
              </div>
              {agentsLoading ? (
                <div className="space-y-2">
                  {Array.from({ length: 3 }).map((_, i) => (
                    <div key={i} className="p-2 bg-white dark:bg-gray-800 rounded border dark:border-gray-700 space-y-2">
                      <div className="flex items-center gap-2">
                        <Skeleton className="h-8 w-8 rounded-full" />
                        <Skeleton className="h-4 w-20" />
                      </div>
                      <Skeleton className="h-3 w-32" />
                    </div>
                  ))}
                </div>
              ) : agents.length === 0 ? (
                <EmptyState
                  compact
                  title="还没有智能体"
                  description="创建或导入一个智能体，然后开始对话。"
                />
              ) : agents.map(agent => {
                const style = getAgentStyle(agent.name, agent.accentColor)
                const caps = agent.parsedCapabilities || []
                return (
                  <div key={agent.id} className="group p-2 bg-white dark:bg-gray-800 rounded border dark:border-gray-700 text-sm">
                    <div className="flex items-center gap-2">
                      <Avatar size="sm">
                        <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
                      </Avatar>
                      <span className="font-medium flex-1">{agent.name}</span>
                      <button
                        onClick={() => setEditingAgent(agent)}
                        className="text-xs text-gray-400 hover:text-gray-600 opacity-0 group-hover:opacity-100"
                        title="编辑"
                      >
                        编辑
                      </button>
                      {onPrivateChat && (
                        <button
                          onClick={() => onPrivateChat(agent.id, agent.name)}
                          className="text-xs text-blue-500 hover:underline"
                          title={`和 ${agent.name} 私聊`}
                        >
                          私聊
                        </button>
                      )}
                    </div>
                    <div className="text-xs text-gray-500 mt-1 ml-9">{agent.expertise}</div>
                    {caps.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1 ml-9">
                        {caps.slice(0, 3).map(cap => (
                          <Badge key={cap} variant="secondary" className="text-xs">{cap}</Badge>
                        ))}
                        {caps.length > 3 && <span className="text-xs text-gray-400">+{caps.length - 3}</span>}
                      </div>
                    )}
                  </div>
                )
              })}
            </>
          )}
          {tab === 'tasks' && (
            <>
              {sessionId && (
                <div className="flex gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 h-8 text-xs gap-1 justify-center"
                    onClick={() => setRunsDrawerOpen(true)}
                  >
                    <Activity className={`h-3.5 w-3.5 ${runsBadge.budgetExceeded ? 'text-red-500' : runsBadge.resumable ? 'text-amber-500' : 'text-blue-500'}`} />
                    <span>运行账本</span>
                    {runsBadge.resumable ? (
                      <Badge variant="secondary" className="text-xs px-1 py-0 bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                        可续跑
                      </Badge>
                    ) : runsBadge.budgetExceeded ? (
                      <Badge variant="secondary" className="text-xs px-1 py-0 bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300">
                        超预算
                      </Badge>
                    ) : runsBadge.attempts > 0 ? (
                      <span className="text-xs text-muted-foreground">({runsBadge.attempts})</span>
                    ) : null}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 h-8 text-xs gap-1 justify-center"
                    onClick={() => setMemoryDrawerOpen(true)}
                  >
                    <BookOpen className="h-3.5 w-3.5 text-violet-500" />
                    <span>项目记忆</span>
                    {memoryCount > 0 && (
                      <span className="text-xs text-muted-foreground">({memoryCount})</span>
                    )}
                  </Button>
                </div>
              )}
              {tasksLoading ? (
                <div className="space-y-2">
                  {Array.from({ length: 3 }).map((_, i) => (
                    <div key={i} className="p-2 bg-white dark:bg-gray-800 rounded border dark:border-gray-700 space-y-1">
                      <div className="flex items-center gap-2">
                        <Skeleton className="h-4 w-4" />
                        <Skeleton className="h-4 flex-1" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : tasks.length === 0 ? (
                <EmptyState
                  compact
                  title="暂无任务"
                  description="发出第一条需求后，这里会显示拆解结果与执行进度。"
                />
              ) : (
                <>
                  <TaskProgress summary={boardSummary} />
                  <div className="flex items-center gap-1">
                    <div className="flex flex-1 rounded-md border bg-white dark:bg-gray-800 dark:border-gray-700 p-0.5">
                      <button
                        type="button"
                        onClick={() => setTaskViewMode('list')}
                        className={`flex-1 inline-flex items-center justify-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                          taskViewMode === 'list'
                            ? 'bg-gray-100 text-gray-900 dark:bg-gray-700 dark:text-gray-100'
                            : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
                        }`}
                      >
                        <List className="h-3.5 w-3.5" />
                        列表
                      </button>
                      <button
                        type="button"
                        onClick={() => setTaskViewMode('dag')}
                        className={`flex-1 inline-flex items-center justify-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                          taskViewMode === 'dag'
                            ? 'bg-gray-100 text-gray-900 dark:bg-gray-700 dark:text-gray-100'
                            : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
                        }`}
                      >
                        <Network className="h-3.5 w-3.5" />
                        流程图
                      </button>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 w-7 p-0 shrink-0"
                      onClick={() => setDagDialogOpen(true)}
                      title="在大窗口查看任务依赖全景图"
                      aria-label="放大查看任务依赖流程图"
                    >
                      <Maximize2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  {sessionId && pendingAcceptCount > 0 && (
                    <Button
                      variant="default"
                      size="sm"
                      className="w-full h-8 text-xs gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"
                      onClick={() => setAcceptAllOpen(true)}
                    >
                      <GitBranch className="h-3.5 w-3.5" />
                      一键合入全部 ({pendingAcceptCount})
                    </Button>
                  )}

                  {taskViewMode === 'dag' ? (
                    <TaskDagGraph
                      tasks={tasks}
                      agentNameById={agentNameById}
                      reviewStatusById={reviewStatuses}
                      orientation="vertical"
                      onOpenDiff={handleDagOpenDiff}
                      onOpenTrace={handleDagOpenTrace}
                      onRedo={handleDagRedo}
                    />
                  ) : (
                  <>
                {batches.map(({ batch, tasks: batchTasks }) => {
                  const batchSummary = summarizeTasks(batchTasks)
                  return (
                    <div key={batch} className="space-y-1.5">
                      <div className="flex items-center justify-between px-1 pt-1">
                        <span className="text-xs font-medium text-gray-500">第 {batch + 1} 批</span>
                        <span className="text-xs text-gray-400">
                          {batchSummary.done}/{batchSummary.total}
                          {batchSummary.running > 0 && <span className="text-blue-500"> · 执行 {batchSummary.running}</span>}
                          {batchSummary.failed > 0 && <span className="text-red-500"> · 失败 {batchSummary.failed}</span>}
                          {batchSummary.blocked > 0 && <span className="text-amber-600"> · 阻塞 {batchSummary.blocked}</span>}
                        </span>
                      </div>
                      {batchTasks.map(task => (
                        <TaskCard
                          key={task.id}
                          task={task}
                          agentName={task.assignedAgentId ? agentNameById.get(task.assignedAgentId) : undefined}
                          traceCount={(parsedTraces.get(task.id) || []).length}
                          expanded={expandedTasks.has(task.id)}
                          onToggle={() => toggleTask(task.id)}
                          onOpenTrace={() => setTraceTask(task)}
                          reviewStatus={reviewStatuses.get(task.id)}
                          onOpenDiff={() => setDiffTask(task)}
                          onRedo={() => {
                            setRedoTask(task)
                            setRedoDescription(task.description)
                          }}
                        />
                      ))}
                    </div>
                  )
                })}

                {systemTasks.length > 0 && (
                  <div className="pt-2 space-y-1.5">
                    <div className="flex items-center justify-between px-1">
                      <span className="text-xs font-medium text-gray-500">系统校验</span>
                      <span className="text-xs text-gray-400">
                        {systemTasks.filter(task => task.status === 'completed').length}/{systemTasks.length}
                      </span>
                    </div>
                    {systemTasks.map(task => (
                      <TaskCard
                        key={task.id}
                        task={task}
                        agentName={task.assignedAgentId ? agentNameById.get(task.assignedAgentId) : undefined}
                        traceCount={(parsedTraces.get(task.id) || []).length}
                        expanded={expandedTasks.has(task.id)}
                        onToggle={() => toggleTask(task.id)}
                        onOpenTrace={() => setTraceTask(task)}
                        reviewStatus={reviewStatuses.get(task.id)}
                        onRedo={() => {
                          setRedoTask(task)
                          setRedoDescription(task.description)
                        }}
                      />
                    ))}
                  </div>
                )}
                  </>
                  )}
              </>
            )}
            </>
          )}
        </div>
      </ScrollArea>
      <CreateAgentDialog
        open={showCreate}
        onOpenChange={setShowCreate}
        onCreated={async (agentId) => {
          // Add the new agent to the current session
          if (sessionId && agentId) {
            await fetch(`/api/sessions/${sessionId}/members`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ agentId }),
            })
          }
          loadAgents()
          if (sessionId) window.dispatchEvent(new Event('agenthub:members-changed'))
        }}
      />
      {editingAgent && (
        <CreateAgentDialog
          open={!!editingAgent}
          onOpenChange={(open) => { if (!open) setEditingAgent(null) }}
          editAgent={editingAgent}
          onCreated={() => {
            setEditingAgent(null)
            loadAgents()
            if (sessionId) window.dispatchEvent(new Event('agenthub:members-changed'))
          }}
        />
      )}
      <ProviderImportDialog
        open={showImport}
        onOpenChange={setShowImport}
        onImport={async (config) => {
          // Server resolves real apiKey from config.toml — browser never sends apiKey
          const res = await fetch('/api/providers/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(config),
          })
          await assertOkResponse(res, '导入服务商失败')
          const data = await res.json()
          // Add the imported agent to current session
          if (sessionId && data.agent?.id) {
            const memberRes = await fetch(`/api/sessions/${sessionId}/members`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ agentId: data.agent.id }),
            })
            await assertOkResponse(memberRes, '加入当前会话失败')
          }
          loadAgents()
          if (sessionId) window.dispatchEvent(new Event('agenthub:members-changed'))
        }}
      />
      {redoTask && sessionId && (
        <Dialog open={!!redoTask} onOpenChange={(open) => { if (!open) setRedoTask(null) }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>重做任务</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-gray-500">可以修改任务描述后重新执行，也可以不改直接提交。</p>
            <Textarea
              value={redoDescription}
              onChange={(e) => setRedoDescription(e.target.value)}
              rows={3}
              className="mt-3"
            />
            <DialogFooter>
              <Button variant="outline" onClick={() => setRedoTask(null)}>取消</Button>
              <Button
                disabled={redoLoading}
                onClick={async () => {
                  setRedoLoading(true)
                  const taskToRedo = redoTask
                  const desc = redoDescription
                  setRedoTask(null) // Close dialog immediately
                  setRedoPollFast(true) // Speed up polling
                  try {
                    const redoRes = await fetch(`/api/sessions/${sessionId}/tasks/${taskToRedo.id}/redo`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ description: desc }),
                    })
                    if (!redoRes.ok) {
                      // 429 会话正忙：redo 未执行，降回慢速轮询并提示（否则 checkDone 会空转 30 次再报超时）。
                      const busy = await redoRes.json().catch(() => null) as { error?: string } | null
                      setRedoPollFast(false)
                      toast.error(busy?.error || '重做请求失败')
                      return
                    }
                  } catch (e) {
                    console.error('Redo request failed:', e)
                    toast.error('重做请求失败')
                  } finally {
                    setRedoLoading(false)
                  }
                  // Check task status until terminal, then restore slow polling
                  const redoSessionId = sessionId
                  let checkRetries = 0
                  const checkDone = async () => {
                    if (sessionIdRef.current !== redoSessionId) return
                    checkRetries++
                    if (checkRetries > 30) {
                      setRedoPollFast(false)
                      toast.error('任务状态检查超时，请手动刷新')
                      return
                    }
                    try {
                      const res = await fetch(`/api/sessions/${redoSessionId}/tasks`)
                      const tasks = await res.json()
                      if (sessionIdRef.current !== redoSessionId) return
                      const t = tasks.find((t: Task) => t.id === taskToRedo.id)
                      if (t && (t.status === 'completed' || t.status === 'failed' || t.status === 'blocked')) {
                        setRedoPollFast(false)
                      } else {
                        redoTimerRef.current = setTimeout(checkDone, 1000)
                      }
                    } catch {
                      if (sessionIdRef.current === redoSessionId) {
                        redoTimerRef.current = setTimeout(checkDone, 1000)
                      }
                    }
                  }
                  if (redoTimerRef.current) clearTimeout(redoTimerRef.current)
                  redoTimerRef.current = setTimeout(checkDone, 1000)
                }}
              >
                确认重做
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <TaskTraceDialog
        open={!!traceTask}
        onOpenChange={(open) => { if (!open) setTraceTask(null) }}
        taskId={traceTask?.id}
        title={traceTaskTitle}
        entries={traceTask ? (parsedTraces.get(traceTask.id) || []) : []}
        raw={traceTask?.trace || ''}
      />
      <TaskDiffDialog
        open={!!diffTask}
        onOpenChange={(open) => { if (!open) setDiffTask(null) }}
        sessionId={sessionId || ''}
        taskId={diffTask?.id || null}
        onReviewed={() => setRedoPollFast(v => !v)}
      />
      <AcceptAllDialog
        open={acceptAllOpen}
        onOpenChange={setAcceptAllOpen}
        sessionId={sessionId || ''}
        onAccepted={() => setRedoPollFast(v => !v)}
      />
      <TaskDagDialog
        open={dagDialogOpen}
        onOpenChange={setDagDialogOpen}
        tasks={tasks}
        agentNameById={agentNameById}
        reviewStatusById={reviewStatuses}
        onOpenDiff={handleDagOpenDiff}
        onOpenTrace={handleDagOpenTrace}
        onRedo={handleDagRedo}
      />
      <SessionRunsDrawer
        open={runsDrawerOpen}
        onOpenChange={setRunsDrawerOpen}
        sessionId={sessionId}
        onResume={() => {
          if (!sessionId) return
          window.dispatchEvent(new CustomEvent('agenthub:quick-send', {
            detail: { sessionId, message: '继续执行' },
          }))
        }}
      />
      <ProjectMemoryDrawer
        open={memoryDrawerOpen}
        onOpenChange={setMemoryDrawerOpen}
        sessionId={sessionId}
        onChanged={() => setMemoryRefreshTick(t => t + 1)}
      />
    </div>
  )
}

function TaskProgress({ summary }: { summary: TaskBoardCounts }) {
  const percent = summary.total > 0 ? Math.round((summary.done / summary.total) * 100) : 0
  const barTone = summary.total > 0 && summary.done === summary.total
    ? 'bg-emerald-500'
    : summary.failed + summary.blocked > 0
      ? 'bg-amber-500'
      : 'bg-blue-500'

  return (
    <div className="rounded-md border bg-white p-2 dark:bg-gray-800 dark:border-gray-700">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium">任务进度</span>
        <span className="text-gray-500">{summary.done}/{summary.total}</span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700">
        <div className={`h-full rounded-full ${barTone}`} style={{ width: `${percent}%` }} />
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-500">
        {summary.running > 0 && <span className="text-blue-500">执行中 {summary.running}</span>}
        {summary.pending > 0 && <span>待执行 {summary.pending}</span>}
        {summary.failed > 0 && <span className="text-red-500">失败 {summary.failed}</span>}
        {summary.blocked > 0 && <span className="text-amber-600">阻塞 {summary.blocked}</span>}
        {summary.system > 0 && <span>系统校验 {summary.system}</span>}
        {summary.total === 0 && <span>暂无用户任务</span>}
      </div>
    </div>
  )
}
