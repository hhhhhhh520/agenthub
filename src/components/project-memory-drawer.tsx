'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  BookOpen,
  FolderOpen,
  History,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { EmptyState } from '@/components/empty-state'

export interface SessionMemoryPayload {
  sessionId: string
  projectDir: string
  hasProjectDir: boolean
  maxMemoryBytes: number
  memoryContent: string
  skills: Array<{
    name: string
    relativePath: string
    content: string
  }>
  lessons: Array<{
    lessonId: string
    sessionId: string
    taskId: string
    failureFingerprint: string
    summary: string
    files: string[]
    createdAt: string
  }>
}

function formatClock(iso: string): string {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso || '—'
  return d.toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function ProjectMemoryDrawer({
  open,
  onOpenChange,
  sessionId,
  onChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string | null
  onChanged?: () => void
}) {
  const [data, setData] = useState<SessionMemoryPayload | null>(null)
  const [draft, setDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadMemory = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) {
      setData(null)
      setDraft('')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/memory`, { signal, cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = await res.json() as SessionMemoryPayload
      setData(payload)
      setDraft(payload.memoryContent || '')
    } catch (err) {
      if ((err as Error).name === 'AbortError') return
      setError(err instanceof Error ? err.message : '加载项目记忆失败')
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (!open || !sessionId) return
    const controller = new AbortController()
    void loadMemory(controller.signal)
    return () => controller.abort()
  }, [open, sessionId, loadMemory])

  const handleSave = async () => {
    if (!sessionId || !data?.hasProjectDir) return
    setSaving(true)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryContent: draft }),
      })
      const body = await res.json().catch(() => null) as { ok?: boolean; memoryContent?: string; error?: string } | null
      if (!res.ok) {
        toast.error(body?.error || `保存失败 (${res.status})`)
        return
      }
      const nextContent = body?.memoryContent ?? draft.trim()
      setDraft(nextContent)
      setData(prev => prev ? { ...prev, memoryContent: nextContent } : prev)
      toast.success(nextContent ? '已保存到 .agenthub/MEMORY.md' : '已清空项目记忆')
      onChanged?.()
    } catch {
      toast.error('保存项目记忆失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteLesson = async (lessonId: string) => {
    if (!sessionId) return
    setDeletingId(lessonId)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/memory?lessonId=${encodeURIComponent(lessonId)}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null
        toast.error(body?.error || `删除失败 (${res.status})`)
        return
      }
      setData(prev => prev ? { ...prev, lessons: prev.lessons.filter(l => l.lessonId !== lessonId) } : prev)
      toast.success('已删除该条排坑经验')
      onChanged?.()
    } catch {
      toast.error('删除排坑经验失败')
    } finally {
      setDeletingId(null)
    }
  }

  const isDirty = data !== null && draft.trim() !== (data.memoryContent || '').trim()
  const lessonsDesc = [...(data?.lessons || [])].reverse()

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-xl p-0 gap-0">
        <SheetHeader className="border-b pr-10">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-violet-500" />
              项目记忆与技能
            </SheetTitle>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={loading || !sessionId}
              onClick={() => void loadMemory()}
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </Button>
          </div>
          <SheetDescription>
            管理项目内 <code>.agenthub/MEMORY.md</code>、仓库技能与跨会话自动沉淀的排坑经验，架构师规划与任务执行会自动按相关性注入。
          </SheetDescription>
        </SheetHeader>

        <ScrollArea className="flex-1 min-h-0">
          <div className="p-4 space-y-5">
            {loading && !data ? (
              <div className="space-y-3">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-36 w-full" />
                <Skeleton className="h-24 w-full" />
              </div>
            ) : error ? (
              <div className="rounded-lg border border-red-200 bg-red-50/60 p-3 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
                加载项目记忆失败：{error}
              </div>
            ) : !data || !data.hasProjectDir ? (
              <EmptyState
                compact
                title="当前会话未绑定项目目录"
                description="请先在会话中设置项目目录，再配置 .agenthub/MEMORY.md、技能和跨会话排坑经验。"
              />
            ) : (
              <>
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground bg-muted/60 rounded px-2.5 py-1.5">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  <span className="font-mono truncate" title={data.projectDir}>{data.projectDir}</span>
                </div>

                {/* Section 1: .agenthub/MEMORY.md editor */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-medium">项目约定（.agenthub/MEMORY.md）</div>
                    <span className="text-xs text-muted-foreground">
                      {draft.length} 字 · 上限 {Math.round(data.maxMemoryBytes / 1024)}KB
                    </span>
                  </div>
                  <Textarea
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    rows={7}
                    placeholder={'示例：\n- 固定定位悬浮条必须保留基态 transform: translateX(-50%)\n- 前端 index.html 必须包含内联 SVG favicon\n- 后端接口禁止在无 LLM Key 时返回 503'}
                    className="font-mono text-xs"
                  />
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-muted-foreground">
                      留空并保存会移除 MEMORY.md，不会残留空文件。
                    </span>
                    <Button
                      size="sm"
                      className="h-7 text-xs gap-1"
                      disabled={saving || !isDirty}
                      onClick={() => void handleSave()}
                    >
                      <Save className="h-3.5 w-3.5" />
                      {saving ? '保存中...' : '保存记忆'}
                    </Button>
                  </div>
                </div>

                {/* Section 2: .agenthub/skills/*.md */}
                <div className="space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                    仓库技能（.agenthub/skills/*.md · {data.skills.length} 项）
                  </div>
                  {data.skills.length === 0 ? (
                    <div className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                      尚未发现仓库技能文件。在项目目录创建 <code>.agenthub/skills/&lt;名称&gt;.md</code> 即可随仓库共享并自动注入。
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {data.skills.map(skill => (
                        <details key={skill.relativePath} className="rounded-lg border bg-card p-2.5 text-xs">
                          <summary className="cursor-pointer font-medium flex items-center justify-between gap-2 select-none">
                            <span>{skill.name}</span>
                            <Badge variant="outline" className="font-mono text-xs">{skill.relativePath}</Badge>
                          </summary>
                          <pre className="mt-2 max-h-48 overflow-auto rounded bg-muted p-2 whitespace-pre-wrap break-words text-xs">
                            {skill.content}
                          </pre>
                        </details>
                      ))}
                    </div>
                  )}
                </div>

                {/* Section 3: Auto-captured cross-session lessons */}
                <div className="space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <History className="h-3.5 w-3.5 text-blue-500" />
                    跨会话自动排坑经验（{lessonsDesc.length} 条 · 外置存储不污染仓库）
                  </div>
                  {lessonsDesc.length === 0 ? (
                    <div className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                      暂无自动沉淀的排坑经验。当任务在 Proof 失败后经纠偏修复通过，系统会自动提取教训供后续会话避坑。
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {lessonsDesc.map(lesson => (
                        <div key={lesson.lessonId} className="rounded-lg border bg-card p-3 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded text-amber-700 dark:text-amber-300">
                              {lesson.failureFingerprint}
                            </span>
                            <div className="flex items-center gap-2">
                              <span className="text-xs text-muted-foreground">{formatClock(lesson.createdAt)}</span>
                              <button
                                type="button"
                                disabled={deletingId === lesson.lessonId}
                                onClick={() => void handleDeleteLesson(lesson.lessonId)}
                                className="text-muted-foreground hover:text-red-500 transition-colors"
                                title="删除此条经验"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                          <div className="text-xs leading-relaxed">{lesson.summary}</div>
                          {lesson.files.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {lesson.files.slice(0, 5).map(f => (
                                <Badge key={f} variant="secondary" className="font-mono text-xs">
                                  {f}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  )
}
