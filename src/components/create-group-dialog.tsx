'use client'
import { useState, useEffect, useCallback } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { getAgentStyle } from '@/lib/agent-colors'
import { resolveSessionPermissionMode } from '@/lib/permission-mode'
import { GROUP_FLOW_GUIDE_KEY } from '@/lib/onboarding'
import { saveSessionDraft, setPendingInitialPrompt } from '@/lib/chat-drafts'
import { FolderOpen, Shield, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'

interface Agent {
  id: string
  name: string
  expertise: string
  accentColor: string
  capabilities: string
  platform: string
}

interface RecentDir {
  id: string
  path: string
  lastUsed: string
  useCount: number
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (sessionId: string) => void
  initialTask?: string
}

const PLATFORM_LABELS: Record<string, string> = {
  opencode: 'OpenCode',
  'claude-code': 'Claude Code',
  codex: 'Codex',
}

export function CreateGroupDialog({ open, onOpenChange, onCreated, initialTask }: Props) {
  const [step, setStep] = useState<'describe' | 'select' | 'creating'>('describe')
  const [taskDesc, setTaskDesc] = useState('')
  const [projectDir, setProjectDir] = useState('')
  const [showFlowGuide, setShowFlowGuide] = useState(false)
  const [permissionMode, setPermissionMode] = useState<'default' | 'auto'>('default')
  const [autoSendPrompt, setAutoSendPrompt] = useState(true)
  const [recentDirs, setRecentDirs] = useState<RecentDir[]>([])
  const [allAgents, setAllAgents] = useState<Agent[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [recommendedIds, setRecommendedIds] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [llmUnavailable, setLlmUnavailable] = useState(false)

  const selectedAgents = allAgents.filter(agent => selectedIds.has(agent.id))
  const effectivePermissionMode = resolveSessionPermissionMode(
    permissionMode,
    selectedAgents.map(agent => agent.platform),
  )

  const fetchRecentDirs = useCallback(async () => {
    try {
      const res = await fetch('/api/recent-dirs')
      const data = await res.json()
      if (res.ok && Array.isArray(data)) setRecentDirs(data)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    if (open) void fetchRecentDirs()
  }, [open, fetchRecentDirs])

  useEffect(() => {
    if (open) {
      setTaskDesc(initialTask || '')
      setAutoSendPrompt(true)
      try {
        setShowFlowGuide(localStorage.getItem(GROUP_FLOW_GUIDE_KEY) !== '1')
      } catch {
        setShowFlowGuide(true)
      }
    }
  }, [open, initialTask])

  useEffect(() => {
    if (!open) {
      setStep('describe')
      setTaskDesc('')
      setProjectDir('')
      setPermissionMode('default')
      setAutoSendPrompt(true)
      setSelectedIds(new Set())
      setRecommendedIds(new Set())
      setError('')
      setLlmUnavailable(false)
    }
  }, [open])

  const handleNext = async () => {
    if (!taskDesc.trim()) return
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/api/sessions/recommend-agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskDescription: taskDesc }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '推荐失败')
      setAllAgents(data.allAgents || [])
      setLlmUnavailable(data.llmUnavailable || false)
      const recIds = new Set<string>(data.recommendedIds || [])
      setRecommendedIds(recIds)
      setSelectedIds(new Set(recIds))
      setStep('select')
    } catch (e) {
      setError(e instanceof Error ? e.message : '推荐智能体失败')
    } finally {
      setLoading(false)
    }
  }

  const toggleAgent = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAll = () => {
    if (selectedIds.size === allAgents.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(allAgents.map(a => a.id)))
    }
  }

  const dismissFlowGuide = () => {
    setShowFlowGuide(false)
    try { localStorage.setItem(GROUP_FLOW_GUIDE_KEY, '1') } catch { /* ignore */ }
  }

  const handleCreate = async () => {
    if (selectedIds.size === 0) return
    setStep('creating')
    setLoading(true)
    setError('')
    try {
      const trimmedDesc = taskDesc.trim()
      const firstLine = trimmedDesc.split(/\r?\n/)[0]?.trim() || trimmedDesc
      const title = firstLine
        ? (firstLine.length > 24 ? firstLine.slice(0, 24) + '...' : firstLine)
        : '新建群聊'
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          type: 'group',
          agentIds: Array.from(selectedIds),
          projectDir: projectDir.trim(),
          useDefaultWorkspace: !projectDir.trim(),
          permissionMode: effectivePermissionMode,
        }),
      })
      const session = await res.json()
      if (!res.ok) throw new Error(session.error || '创建失败')
      try { localStorage.setItem(GROUP_FLOW_GUIDE_KEY, '1') } catch { /* ignore */ }
      if (trimmedDesc) {
        if (autoSendPrompt) {
          setPendingInitialPrompt(session.id, trimmedDesc)
        } else {
          saveSessionDraft(session.id, trimmedDesc)
        }
      }
      onCreated(session.id)
      toast.success(trimmedDesc && autoSendPrompt ? '群聊已创建，正在发送首条需求' : '群聊创建成功')
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
      setStep('select')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {step === 'describe' ? '创建群聊' : step === 'select' ? '选择智能体' : '创建中...'}
          </DialogTitle>
        </DialogHeader>

        {step === 'describe' && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">描述你的需求，系统会推荐合适的智能体组合。</p>
            {showFlowGuide && (
              <div className="rounded-xl border border-border bg-secondary/40 p-3">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-medium">对齐三拍</p>
                  <button
                    type="button"
                    onClick={dismissFlowGuide}
                    className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
                  >
                    知道了
                  </button>
                </div>
                <ol className="mt-2 list-decimal space-y-1 pl-4 text-xs text-muted-foreground">
                  <li>产品经理确认需求</li>
                  <li>架构师拆解任务</li>
                  <li>智能体提问澄清</li>
                </ol>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  需要你确认：产品经理的确认、架构师计划、智能体提问；默认权限模式下写文件/执行命令也会先询问。
                </p>
              </div>
            )}
            <textarea
              className="w-full h-28 p-3 border border-border bg-background text-foreground placeholder:text-muted-foreground rounded-xl resize-none text-sm outline-none focus:ring-2 focus:ring-primary/20"
              placeholder="例如：做一个 TODO 应用，支持增删改查和分类..."
              value={taskDesc}
              onChange={e => setTaskDesc(e.target.value)}
              autoFocus
            />

            <div className="space-y-2">
              <label className="text-sm font-medium flex items-center gap-2">
                <FolderOpen className="w-4 h-4 text-muted-foreground" />
                项目目录
              </label>
              <input
                type="text"
                className="w-full px-3 py-2 border border-border bg-background text-foreground placeholder:text-muted-foreground rounded-xl text-sm outline-none focus:ring-2 focus:ring-primary/20"
                placeholder="例如：D:\projects\todo-app"
                value={projectDir}
                onChange={e => setProjectDir(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                留空将自动创建独立项目工作目录（不会污染 AgentHub 源码）；也可直接填写已有项目路径，之后可在聊天顶栏修改。
              </p>
              {recentDirs.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {recentDirs.slice(0, 5).map(dir => (
                    <button
                      key={dir.id}
                      type="button"
                      className={`text-xs px-2.5 py-1 rounded-lg border transition-colors truncate max-w-[200px] ${
                        projectDir.trim() === dir.path
                          ? 'border-primary/50 bg-primary/10 text-primary'
                          : 'border-border bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground'
                      }`}
                      onClick={() => setProjectDir(dir.path)}
                      title={dir.path}
                    >
                      {dir.path}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium flex items-center gap-2">
                <Shield className="w-4 h-4 text-muted-foreground" />
                权限模式
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={`flex-1 p-2.5 text-sm rounded-xl border transition-colors ${
                    permissionMode === 'default'
                      ? 'bg-primary/10 border-primary/50 text-primary'
                      : 'bg-card border-border hover:bg-accent/60'
                  }`}
                  onClick={() => setPermissionMode('default')}
                >
                  <div className="flex items-center justify-center gap-1 font-medium">
                    <Shield className="w-4 h-4" />
                    默认模式
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">需要确认每次操作</div>
                </button>
                <button
                  type="button"
                  className={`flex-1 p-2.5 text-sm rounded-xl border transition-colors ${
                    permissionMode === 'auto'
                      ? 'bg-primary/10 border-primary/50 text-primary'
                      : 'bg-card border-border hover:bg-accent/60'
                  }`}
                  onClick={() => setPermissionMode('auto')}
                >
                  <div className="flex items-center justify-center gap-1 font-medium">
                    <ShieldCheck className="w-4 h-4" />
                    自动模式
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">自动处理，减少打扰</div>
                </button>
              </div>
              <p className="text-xs text-muted-foreground">
                {permissionMode === 'auto'
                  ? '自动模式：智能体的写文件/执行命令会自动执行，不再逐次确认。'
                  : '默认模式：智能体写文件/执行命令前需要逐次确认（Claude Code / OpenCode / Codex 均支持）。'}
              </p>
            </div>

            {error && <p className="text-sm text-destructive">{error}</p>}
            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                onClick={async () => {
                  setLoading(true)
                  try {
                    const res = await fetch('/api/agents')
                    const agents = await res.json()
                    setAllAgents(Array.isArray(agents) ? agents : [])
                    setSelectedIds(new Set())
                    setRecommendedIds(new Set())
                    setStep('select')
                  } finally {
                    setLoading(false)
                  }
                }}
              >
                手动选择智能体 →
              </button>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
                <Button onClick={handleNext} disabled={!taskDesc.trim() || loading}>
                  {loading ? '分析中...' : '下一步'}
                </Button>
              </div>
            </div>
          </div>
        )}

        {step === 'select' && (
          <div className="space-y-4">
            {llmUnavailable && (
              <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-900/60 p-2.5 rounded-xl">
                暂未启用自动推荐模型，已默认选中全部智能体，你可以按需勾选。
              </p>
            )}
            <div className="flex items-center justify-between">
              <p className="text-sm text-muted-foreground">
                已选 {selectedIds.size}/{allAgents.length} 个智能体
              </p>
              <Button variant="ghost" size="sm" onClick={toggleAll}>
                {selectedIds.size === allAgents.length ? '取消全选' : '全选'}
              </Button>
            </div>

            <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
              {allAgents.map(agent => {
                const style = getAgentStyle(agent.name, agent.accentColor)
                const isSelected = selectedIds.has(agent.id)
                const isRecommended = recommendedIds.has(agent.id)
                const platformLabel = PLATFORM_LABELS[agent.platform] || agent.platform
                return (
                  <div
                    key={agent.id}
                    className={`flex items-center gap-3 p-2.5 rounded-xl border cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-primary/10 border-primary/40'
                        : 'bg-card border-border hover:bg-accent/60'
                    }`}
                    onClick={() => toggleAgent(agent.id)}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={(e) => { e.stopPropagation(); toggleAgent(agent.id) }}
                      onClick={(e) => e.stopPropagation()}
                      className="accent-primary"
                    />
                    <Avatar size="sm">
                      <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
                    </Avatar>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm">{agent.name}</span>
                        {isRecommended && (
                          <Badge variant="secondary" className="text-xs bg-primary/15 text-primary border-0">推荐</Badge>
                        )}
                        {platformLabel && (
                          <Badge variant="outline" className="text-xs text-muted-foreground border-border">
                            {platformLabel}
                          </Badge>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">{agent.expertise}</div>
                    </div>
                  </div>
                )
              })}
            </div>

            {taskDesc.trim() && (
              <label className="flex items-center gap-2 rounded-xl border border-border bg-secondary/40 px-3 py-2 text-xs text-foreground cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoSendPrompt}
                  onChange={e => setAutoSendPrompt(e.target.checked)}
                  className="accent-primary"
                />
                <span>创建后立即发送上述需求（取消勾选则保留在输入框草稿中）</span>
              </label>
            )}

            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button variant="outline" onClick={() => setStep('describe')}>上一步</Button>
              <Button onClick={handleCreate} disabled={selectedIds.size === 0 || loading}>
                {loading
                  ? '创建中...'
                  : `创建群聊 (${selectedIds.size} 人 · ${effectivePermissionMode === 'auto' ? '自动模式' : '默认模式'})`}
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === 'creating' && (
          <div className="text-center py-8 text-muted-foreground">正在创建群聊...</div>
        )}
      </DialogContent>
    </Dialog>
  )
}
