'use client'

import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Columns2, FileCode2, Rows2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { ReviewEvent } from '@/lib/u14/review'
import type { SessionReviewReadiness } from '@/lib/review-readiness'
import type { DiffReviewReport, IndependentReviewResult } from '@/lib/contracts/diff-review-audit'
import { parseUnifiedDiff, type DiffLine, type ParsedFileDiff } from '@/lib/diff-parser'
import { TaskDiffReviewPanel } from '@/components/task-diff-review-panel'

interface DiffResponse {
  files: string[]
  diff: string
  review: ReviewEvent
  status: string
  readiness?: SessionReviewReadiness
  staticReview?: DiffReviewReport
  aiReview?: IndependentReviewResult | null
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待合入',
  accepted: '已合入',
  rejected: '已拒绝',
  rolled_back: '已回滚',
  not_applicable: '无需合入',
  invalidated: '已失效',
}

const FILE_STATUS_BADGE: Record<ParsedFileDiff['status'], { letter: string; cls: string }> = {
  added: { letter: 'A', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300' },
  modified: { letter: 'M', cls: 'bg-blue-100 text-blue-700 dark:bg-blue-950/70 dark:text-blue-300' },
  deleted: { letter: 'D', cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300' },
  renamed: { letter: 'R', cls: 'bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300' },
}

function lineTone(kind: DiffLine['kind']): string {
  if (kind === 'add') return 'bg-emerald-50/90 text-emerald-950 dark:bg-emerald-950/40 dark:text-emerald-200'
  if (kind === 'del') return 'bg-rose-50/90 text-rose-950 dark:bg-rose-950/40 dark:text-rose-200'
  if (kind === 'hunk') return 'bg-accent/60 text-accent-foreground font-medium'
  if (kind === 'meta') return 'bg-secondary/50 text-muted-foreground italic'
  return 'text-foreground'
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
  const [viewMode, setViewMode] = useState<'unified' | 'split'>('unified')
  const [declaredInput, setDeclaredInput] = useState('')
  const [confirmEarlyAccept, setConfirmEarlyAccept] = useState(false)
  const [runningAiReview, setRunningAiReview] = useState(false)

  useEffect(() => {
    if (!open || !taskId) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setSelected(null)
    setConfirmEarlyAccept(false)
    fetch(`/api/sessions/${sessionId}/tasks/${taskId}/diff`)
      .then(async res => {
        const json = await res.json()
        if (!res.ok) throw new Error(json.error || '无法读取 diff')
        if (!cancelled) {
          const parsed = json as DiffResponse
          setData(parsed)
          setDeclaredInput((parsed.files || []).join('\n'))
        }
      })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [open, sessionId, taskId])

  const parsedFiles = useMemo(
    () => (data ? parseUnifiedDiff(data.diff, data.files) : []),
    [data],
  )

  const activeFile = useMemo(() => {
    if (parsedFiles.length === 0) return null
    if (selected) {
      const hit = parsedFiles.find(f => f.path === selected)
      if (hit) return hit
    }
    return parsedFiles[0]
  }, [parsedFiles, selected])

  const totals = useMemo(
    () => parsedFiles.reduce(
      (acc, f) => ({ add: acc.add + f.additions, del: acc.del + f.deletions }),
      { add: 0, del: 0 },
    ),
    [parsedFiles],
  )

  const redoWithDeclaredFiles = async () => {
    if (!taskId) return
    const files = declaredInput
      .split(/[\n,]/)
      .map(s => s.trim())
      .filter(Boolean)
    if (files.length === 0) {
      toast.error('请至少填写一个相对文件路径')
      return
    }
    setLoading(true)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/tasks/${taskId}/redo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ declaredFiles: files }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || json.message || '补声明重做失败')
      toast.success('已补充声明文件并触发重做')
      onOpenChange(false)
      onReviewed()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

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

  const runAiReview = async () => {
    if (!taskId || runningAiReview) return
    setRunningAiReview(true)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/tasks/${taskId}/review`, {
        method: 'POST',
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.message || json.error || '独立 AI 复核失败')
      setData(prev => prev ? {
        ...prev,
        staticReview: json.staticReview ?? prev.staticReview,
        aiReview: json.aiReview ?? prev.aiReview,
      } : prev)
      toast.success('已完成独立只读 AI 复核')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRunningAiReview(false)
    }
  }

  const status = data?.review?.status
  const blocked = data?.review?.acceptBlockedReason === 'no_declared_files'
  const needsEarlyAcceptConfirm = status === 'pending' && !blocked && Boolean(data?.readiness && !data.readiness.isReadyToAccept)

  return (
    <Dialog open={open} onOpenChange={onOpenChange} panelClassName="max-w-5xl">
      <DialogContent>
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <DialogTitle>任务改动审查</DialogTitle>
              <DialogDescription>
                {data
                  ? `${STATUS_LABEL[status || ''] || status} · ${parsedFiles.length} 个文件 · +${totals.add} / -${totals.del}`
                  : '读取任务 diff...'}
              </DialogDescription>
            </div>
            {parsedFiles.length > 0 && (
              <div className="inline-flex rounded-lg border border-border bg-secondary/50 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setViewMode('unified')}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                    viewMode === 'unified'
                      ? 'bg-card text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Rows2 className="h-3.5 w-3.5" />
                  合并视图
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('split')}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                    viewMode === 'split'
                      ? 'bg-card text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  左右分栏
                </button>
              </div>
            )}
          </div>
        </DialogHeader>

        {error && <div className="text-sm text-destructive">{error}</div>}
        {loading && !data && <div className="text-sm text-muted-foreground">加载中...</div>}
        {blocked && (
          <div className="mb-3 space-y-2 rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/80 p-3 text-xs text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
            <div>该任务未声明任何文件，无法合入。请核对或补充允许写入的相对路径后重做（每行一个路径）：</div>
            <Textarea
              value={declaredInput}
              onChange={(e) => setDeclaredInput(e.target.value)}
              rows={3}
              placeholder="例如：src/index.ts"
              className="bg-card font-mono text-xs text-foreground"
            />
          </div>
        )}

        {data && (
          <TaskDiffReviewPanel
            staticReview={data.staticReview}
            aiReview={data.aiReview}
            runningAiReview={runningAiReview}
            canRunAiReview={status === 'pending' && parsedFiles.length > 0 && !blocked}
            onRunAiReview={runAiReview}
          />
        )}

        {data && parsedFiles.length > 0 && activeFile && (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3" data-testid="wide-diff-viewer">
            {/* File Tree */}
            <div className="md:col-span-3 rounded-xl border border-border bg-secondary/25 p-2 space-y-1 max-h-[58vh] overflow-y-auto">
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground flex items-center justify-between">
                <span>变更文件</span>
                <span className="font-mono">{parsedFiles.length}</span>
              </div>
              {parsedFiles.map(file => {
                const isSelected = activeFile.path === file.path
                const badge = FILE_STATUS_BADGE[file.status]
                const shortName = file.path.split('/').pop() || file.path
                return (
                  <button
                    key={file.path}
                    type="button"
                    title={file.path}
                    onClick={() => setSelected(file.path)}
                    className={`w-full rounded-lg px-2 py-1.5 text-left text-xs transition-colors flex items-center justify-between gap-1.5 ${
                      isSelected
                        ? 'bg-accent text-accent-foreground font-medium'
                        : 'hover:bg-secondary text-foreground'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      <span className={`px-1 py-0.2 rounded font-mono text-xs shrink-0 ${badge.cls}`}>{badge.letter}</span>
                      <span className="truncate font-mono">{shortName}</span>
                    </span>
                    <span className="font-mono shrink-0 text-xs">
                      {file.additions > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>}
                      {file.deletions > 0 && <span className="ml-1 text-rose-600 dark:text-rose-400">-{file.deletions}</span>}
                    </span>
                  </button>
                )
              })}
            </div>

            {/* Highlighted Diff Content */}
            <div className="md:col-span-9 rounded-xl border border-border bg-card overflow-hidden flex flex-col">
              <div className="px-3 py-2 border-b border-border bg-secondary/35 flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-mono font-medium truncate">
                  <FileCode2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  {activeFile.path}
                </span>
                <div className="flex items-center gap-1.5 shrink-0 font-mono">
                  <Badge variant="secondary" className="text-xs text-emerald-700 dark:text-emerald-300">+{activeFile.additions}</Badge>
                  <Badge variant="secondary" className="text-xs text-rose-700 dark:text-rose-300">-{activeFile.deletions}</Badge>
                </div>
              </div>

              <div className="max-h-[54vh] overflow-auto font-mono text-xs leading-6">
                {activeFile.lines.length === 0 ? (
                  <div className="p-4 text-muted-foreground">该文件无文本行差异（空文件或二进制改动）。</div>
                ) : viewMode === 'unified' ? (
                  <div className="min-w-fit">
                    {activeFile.lines.map((line, idx) => (
                      <div key={idx} className={`flex px-2 ${lineTone(line.kind)}`}>
                        <span className="w-10 shrink-0 select-none text-right pr-2 text-muted-foreground/70">
                          {line.oldLine ?? ''}
                        </span>
                        <span className="w-10 shrink-0 select-none text-right pr-2 text-muted-foreground/70">
                          {line.newLine ?? ''}
                        </span>
                        <span className="w-4 shrink-0 select-none font-bold">
                          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                        </span>
                        <span className="whitespace-pre">{line.text}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 divide-x divide-border min-w-[640px]">
                    <div>
                      {activeFile.splitRows.map((row, idx) => (
                        <div
                          key={`l-${idx}`}
                          className={`flex px-2 min-h-[1.5rem] ${row.left ? lineTone(row.left.kind) : 'bg-secondary/25'}`}
                        >
                          <span className="w-9 shrink-0 select-none text-right pr-2 text-muted-foreground/70">
                            {row.left?.oldLine ?? ''}
                          </span>
                          <span className="whitespace-pre overflow-x-hidden text-ellipsis">
                            {row.left?.text ?? ''}
                          </span>
                        </div>
                      ))}
                    </div>
                    <div>
                      {activeFile.splitRows.map((row, idx) => (
                        <div
                          key={`r-${idx}`}
                          className={`flex px-2 min-h-[1.5rem] ${row.right ? lineTone(row.right.kind) : 'bg-secondary/25'}`}
                        >
                          <span className="w-9 shrink-0 select-none text-right pr-2 text-muted-foreground/70">
                            {row.right?.newLine ?? ''}
                          </span>
                          <span className="whitespace-pre overflow-x-hidden text-ellipsis">
                            {row.right?.text ?? ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {needsEarlyAcceptConfirm && data?.readiness?.warningMessage && (
          <div
            data-testid="early-accept-warning"
            className="mt-3 rounded-xl border border-amber-300/80 dark:border-amber-800/70 bg-amber-50/85 dark:bg-amber-950/45 p-3 text-xs text-amber-900 dark:text-amber-200 space-y-2"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <span>{data.readiness.warningMessage}</span>
            </div>
            <label className="flex items-center gap-2 cursor-pointer select-none font-medium">
              <input
                type="checkbox"
                checked={confirmEarlyAccept}
                onChange={e => setConfirmEarlyAccept(e.target.checked)}
                className="accent-primary"
              />
              <span>我了解风险，仍要提前合入该任务</span>
            </label>
          </div>
        )}

        <DialogFooter>
          {status === 'pending' && blocked && (
            <Button disabled={loading} onClick={redoWithDeclaredFiles}>补声明并重做</Button>
          )}
          {status === 'pending' && !blocked && (
            <>
              <Button variant="outline" disabled={loading} onClick={() => act('reject')}>拒绝</Button>
              <Button
                disabled={loading || (needsEarlyAcceptConfirm && !confirmEarlyAccept)}
                onClick={() => act('accept')}
              >
                接受并合入
              </Button>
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
