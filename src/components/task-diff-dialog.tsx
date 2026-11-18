'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { ReviewEvent } from '@/lib/u14/review'

interface DiffResponse {
  files: string[]
  diff: string
  review: ReviewEvent
  status: string
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待合入',
  accepted: '已合入',
  rejected: '已拒绝',
  rolled_back: '已回滚',
  not_applicable: '无需合入',
}

export function TaskDiffDialog({
  open,
  onOpenChange,
  sessionId,
  taskId,
  onReviewed,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  taskId: string | null
  onReviewed: () => void
}) {
  const [data, setData] = useState<DiffResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !taskId) return
    let cancelled = false
    setLoading(true)
    setError(null)
    fetch(`/api/sessions/${sessionId}/tasks/${taskId}/diff`)
      .then(async res => {
        const json = await res.json()
        if (!res.ok) throw new Error(json.error || '无法读取 diff')
        if (!cancelled) setData(json as DiffResponse)
      })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [open, sessionId, taskId])

  const act = async (action: 'accept' | 'reject' | 'rollback') => {
    if (!taskId) return
    if (action === 'reject' && !window.confirm('拒绝该任务？下游任务会失效。')) return
    if (action === 'rollback' && !window.confirm('回滚已合入的改动？若下游也已合入，将级联回滚。')) return
    setLoading(true)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/tasks/${taskId}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cascade: true }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || json.message || '操作失败')
      if (json.recoveryPending) {
        toast.warning('操作已应用，但恢复收尾未完成；重启服务后会自动重试')
      } else {
        toast.success(action === 'accept' ? '已合入项目目录' : action === 'reject' ? '已拒绝' : '已回滚')
      }
      onOpenChange(false)
      onReviewed()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const status = data?.review?.status
  const blocked = data?.review?.acceptBlockedReason === 'no_declared_files'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>任务改动审查</DialogTitle>
          <DialogDescription>
            {data ? `${STATUS_LABEL[status || ''] || status} · ${data.files.length} 个文件` : '读取任务 diff...'}
          </DialogDescription>
        </DialogHeader>

        {error && <div className="text-sm text-red-500">{error}</div>}
        {loading && !data && <div className="text-sm text-muted-foreground">加载中...</div>}
        {blocked && (
          <div className="rounded bg-amber-50 p-2 text-xs text-amber-700 dark:bg-amber-950 dark:text-amber-300">
            该任务未声明任何文件，无法合入。请补充任务声明后重做。
          </div>
        )}

        {data && data.files.length > 0 && (
          <div className="flex gap-2">
            <div className="w-48 shrink-0 space-y-1">
              {data.files.map(file => (
                <button
                  key={file}
                  type="button"
                  onClick={() => setSelected(file)}
                  className={`block w-full truncate rounded px-2 py-1 text-left text-xs ${selected === file ? 'bg-accent' : 'hover:bg-muted'}`}
                >
                  {file}
                </button>
              ))}
            </div>
            <pre className="max-h-[50vh] flex-1 overflow-auto rounded bg-muted/40 p-2 font-mono text-xs leading-relaxed">
              {selected ? `--- ${selected}\n${data.diff}` : '选择左侧文件查看 diff'}
            </pre>
          </div>
        )}

        <DialogFooter>
          {status === 'pending' && !blocked && (
            <>
              <Button variant="outline" disabled={loading} onClick={() => act('reject')}>拒绝</Button>
              <Button disabled={loading} onClick={() => act('accept')}>接受并合入</Button>
            </>
          )}
          {status === 'accepted' && (
            <Button variant="destructive" disabled={loading} onClick={() => act('rollback')}>回滚</Button>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
