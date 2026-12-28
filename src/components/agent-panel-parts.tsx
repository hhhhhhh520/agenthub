'use client'

import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import type { TaskBoardCounts } from '@/lib/task-board'
import type { TraceEntry } from '@/components/task-trace-dialog'

export function TaskProgressCard({ summary }: { summary: TaskBoardCounts }) {
  const percent = summary.total > 0 ? Math.round((summary.done / summary.total) * 100) : 0
  const barTone = summary.total > 0 && summary.done === summary.total
    ? 'bg-emerald-500'
    : summary.failed + summary.blocked > 0
      ? 'bg-amber-500'
      : 'bg-primary'

  return (
    <div className="rounded-xl border border-border/80 bg-card p-2.5 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-foreground">任务进度</span>
        <span className="text-muted-foreground tabular-nums">{summary.done}/{summary.total}</span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full transition-all duration-300 ${barTone}`} style={{ width: `${percent}%` }} />
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        {summary.running > 0 && <span className="text-primary font-medium">执行中 {summary.running}</span>}
        {summary.pending > 0 && <span>待执行 {summary.pending}</span>}
        {summary.failed > 0 && <span className="text-red-600 dark:text-red-400">失败 {summary.failed}</span>}
        {summary.blocked > 0 && <span className="text-amber-600 dark:text-amber-400">阻塞 {summary.blocked}</span>}
        {summary.system > 0 && <span>系统校验 {summary.system}</span>}
        {summary.total === 0 && <span>暂无用户任务</span>}
      </div>
    </div>
  )
}

export function RedoTaskDialog({
  open,
  description,
  loading,
  onDescriptionChange,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  description: string
  loading: boolean
  onDescriptionChange: (value: string) => void
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>重做任务</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">可以修改任务描述后重新执行，也可以不改直接提交。</p>
        <Textarea
          value={description}
          onChange={(e) => onDescriptionChange(e.target.value)}
          rows={3}
          className="mt-3"
        />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button disabled={loading} onClick={onConfirm}>
            确认重做
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const TRACE_EVENT_NAMES: Record<string, string> = {
  start: '开始执行',
  retry: '自动重试',
  success: '执行完成',
  error: '执行错误',
  proof: 'Proof 交付验收',
  verification: '系统验证',
  correction: '纠偏重试',
  blocked: '上游阻塞',
  review: '审阅更新',
}

export function summarizeLatestTraceEntry(entries: readonly TraceEntry[]): string {
  if (entries.length === 0) return ''
  const last = entries[entries.length - 1]
  const eventKey = last.event ?? ''
  const label = (eventKey && TRACE_EVENT_NAMES[eventKey]) || eventKey || '事件'
  const msg = last.message?.trim()
  if (msg) {
    const clean = msg.replace(/\s+/g, ' ')
    return `${label} · ${clean.length > 72 ? `${clean.slice(0, 71)}…` : clean}`
  }
  return label
}

export async function runRedoTaskRequest(params: {
  sessionId: string
  taskId: string
  description: string
  sessionIdRef: { current: string | null }
  redoTimerRef: { current: ReturnType<typeof setTimeout> | null }
  setRedoLoading: (v: boolean) => void
  setRedoPollFast: (v: boolean) => void
}): Promise<void> {
  const { sessionId, taskId, description, sessionIdRef, redoTimerRef, setRedoLoading, setRedoPollFast } = params
  setRedoLoading(true)
  setRedoPollFast(true)
  try {
    const redoRes = await fetch(`/api/sessions/${sessionId}/tasks/${taskId}/redo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description }),
    })
    if (!redoRes.ok) {
      const errData = await redoRes.json().catch(() => null) as { message?: string; error?: string } | null
      setRedoPollFast(false)
      toast.error(errData?.message || errData?.error || '重做请求失败')
      return
    }
  } catch (e) {
    console.error('Redo request failed:', e)
    toast.error('重做请求失败')
  } finally {
    setRedoLoading(false)
  }

  let checkRetries = 0
  const checkDone = async () => {
    if (sessionIdRef.current !== sessionId) return
    checkRetries++
    if (checkRetries > 30) {
      setRedoPollFast(false)
      toast.error('任务状态检查超时，请手动刷新')
      return
    }
    try {
      const res = await fetch(`/api/sessions/${sessionId}/tasks`)
      const nextTasks = await res.json() as Array<{ id: string; status: string }>
      if (sessionIdRef.current !== sessionId) return
      const t = Array.isArray(nextTasks) ? nextTasks.find(item => item.id === taskId) : undefined
      if (t && (t.status === 'completed' || t.status === 'failed' || t.status === 'blocked')) {
        setRedoPollFast(false)
      } else {
        redoTimerRef.current = setTimeout(checkDone, 1000)
      }
    } catch {
      if (sessionIdRef.current === sessionId) {
        redoTimerRef.current = setTimeout(checkDone, 1000)
      }
    }
  }
  if (redoTimerRef.current) clearTimeout(redoTimerRef.current)
  redoTimerRef.current = setTimeout(checkDone, 1000)
}
