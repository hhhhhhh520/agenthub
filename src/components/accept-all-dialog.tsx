'use client'

import { useEffect, useState } from 'react'
import { CheckCircle2, Copy, ExternalLink, GitBranch, GitPullRequest, AlertTriangle, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { AcceptAllPlanResult } from '@/lib/contracts/accept-all-plan'
import type { SessionReviewReadiness } from '@/lib/review-readiness'

interface ProjectGitState {
  isGitRepo: boolean
  hasHeadCommit: boolean
  currentBranch: string | null
  isClean: boolean
  dirtyCount: number
  hasRemoteOrigin: boolean
  hasGhCli: boolean
  suggestedBranchName: string
}

interface AcceptAllPreviewPayload {
  sessionId: string
  sessionTitle: string
  projectDir: string
  plan: AcceptAllPlanResult
  git: ProjectGitState
  prSummaryPreview: string
  operationPending: boolean
  readiness?: SessionReviewReadiness
}

interface AcceptAllResponsePayload {
  ok: boolean
  partial: boolean
  acceptedIds: string[]
  remainingIds: string[]
  skippedTasks: AcceptAllPlanResult['skippedTasks']
  recoveryPending: boolean
  branchMode: 'current' | 'new_branch'
  branchName?: string
  baseBranch?: string | null
  commitSha?: string | null
  committedFiles: string[]
  prUrl?: string | null
  prError?: string | null
  prSummaryMarkdown: string
  failedTask?: { taskId: string; code: string; message: string }
  error?: string
  message?: string
}

export function AcceptAllDialog({
  open,
  onOpenChange,
  sessionId,
  onAccepted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  onAccepted: () => void
}) {
  const [preview, setPreview] = useState<AcceptAllPreviewPayload | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [branchMode, setBranchMode] = useState<'current' | 'new_branch'>('current')
  const [branchName, setBranchName] = useState('')
  const [commitMessage, setCommitMessage] = useState('')
  const [createPr, setCreatePr] = useState(false)
  const [prTitle, setPrTitle] = useState('')
  const [showSummary, setShowSummary] = useState(false)
  const [confirmEarlyAccept, setConfirmEarlyAccept] = useState(false)
  const [result, setResult] = useState<AcceptAllResponsePayload | null>(null)

  useEffect(() => {
    if (!open || !sessionId) return
    let cancelled = false
    setLoadingPreview(true)
    setError(null)
    setResult(null)
    setShowSummary(false)
    setConfirmEarlyAccept(false)
    setCreatePr(false)

    fetch(`/api/sessions/${sessionId}/tasks/accept-all`, { cache: 'no-store' })
      .then(async res => {
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json.message || json.error || '无法读取批量合入预览')
        if (cancelled) return
        const data = json as AcceptAllPreviewPayload
        setPreview(data)
        const canUseNewBranch = data.git.isGitRepo && data.git.hasHeadCommit && data.git.isClean
        setBranchMode(canUseNewBranch ? 'new_branch' : 'current')
        setBranchName(data.git.suggestedBranchName)
        setCommitMessage(`feat(agenthub): accept ${data.plan.orderedTaskIds.length} task(s) from "${data.sessionTitle || sessionId.slice(0, 8)}"`)
        setPrTitle(`feat: ${data.sessionTitle || `AgentHub ${sessionId.slice(0, 8)}`}`)
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false)
      })
    return () => { cancelled = true }
  }, [open, sessionId])

  const canNewBranch = Boolean(preview?.git.isGitRepo && preview?.git.hasHeadCommit && preview?.git.isClean)
  const canCreatePr = Boolean(canNewBranch && branchMode === 'new_branch' && preview?.git.hasRemoteOrigin && preview?.git.hasGhCli)
  const orderedCount = preview?.plan.orderedTaskIds.length ?? 0
  const needsEarlyAcceptConfirm = Boolean(orderedCount > 0 && preview?.readiness && !preview.readiness.isReadyToAccept)

  const copySummary = (text: string) => {
    navigator.clipboard.writeText(text)
      .then(() => toast.success('验收摘要已复制'))
      .catch(() => toast.error('复制失败'))
  }

  const handleSubmit = async () => {
    if (!sessionId || orderedCount === 0) return
    if (branchMode === 'new_branch' && !branchName.trim()) {
      toast.error('请填写目标 Git 分支名')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/tasks/accept-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branchMode,
          ...(needsEarlyAcceptConfirm && confirmEarlyAccept ? { allowEarlyAccept: true } : {}),
          ...(branchMode === 'new_branch'
            ? {
                branchName: branchName.trim(),
                commitMessage: commitMessage.trim() || undefined,
                createPr: canCreatePr && createPr,
                prTitle: prTitle.trim() || undefined,
              }
            : {}),
        }),
      })
      const json = await res.json().catch(() => ({})) as AcceptAllResponsePayload
      if (!res.ok && !json.partial) {
        throw new Error(json.message || json.error || `批量合入失败 (${res.status})`)
      }
      setResult(json)
      onAccepted()
      if (json.ok) {
        if (json.prUrl) {
          toast.success(`已合入 ${json.acceptedIds.length} 个任务并创建 PR`)
        } else if (json.branchName) {
          toast.success(`已合入 ${json.acceptedIds.length} 个任务到分支 ${json.branchName}`)
        } else {
          toast.success(`已合入 ${json.acceptedIds.length} 个任务`)
        }
      } else if (json.partial) {
        toast.warning(`已合入 ${json.acceptedIds.length} 个任务，第 ${json.acceptedIds.length + 1} 个任务发生冲突`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      toast.error(msg)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <GitBranch className="h-4 w-4 text-emerald-600" />
              一键合入全部改动
            </span>
          </DialogTitle>
          <DialogDescription>
            按依赖顺序检查冲突并合入改动，支持新建独立 Git 分支提交。
          </DialogDescription>
        </DialogHeader>

        {loadingPreview && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground justify-center">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在检查任务顺序与 Git 状态...
          </div>
        )}

        {error && !loadingPreview && (
          <div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
            {error}
          </div>
        )}

        {result && (
          <div className="space-y-3 rounded-md border bg-muted/30 p-3 text-xs">
            <div className="flex items-center gap-2 font-medium text-sm">
              {result.ok ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              )}
              <span>
                {result.ok
                  ? `已成功合入 ${result.acceptedIds.length} 个任务`
                  : `部分合入：已完成 ${result.acceptedIds.length} 个，剩余 ${result.remainingIds.length} 个`}
              </span>
            </div>
            {result.branchName && (
              <div className="space-y-1 text-muted-foreground">
                <div>交付分支：<code className="font-mono text-foreground">{result.branchName}</code></div>
                {result.commitSha && (
                  <div>
                    提交记录：<code className="font-mono text-foreground">{result.commitSha.slice(0, 10)}</code>
                    （{result.committedFiles.length} 个文件）
                  </div>
                )}
              </div>
            )}
            {result.failedTask && (
              <div className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                中断任务 <code>{result.failedTask.taskId.slice(0, 8)}</code>（{result.failedTask.code}）：{result.failedTask.message}
              </div>
            )}
            {result.prUrl && (
              <a
                href={result.prUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-medium text-blue-600 hover:underline dark:text-blue-400"
              >
                <GitPullRequest className="h-3.5 w-3.5" />
                打开 GitHub PR
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
            {result.prError && (
              <div className="rounded border border-amber-200 bg-amber-50 p-2 text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                {result.prError}
              </div>
            )}
            <div className="flex items-center gap-2 pt-1">
              <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={() => copySummary(result.prSummaryMarkdown)}>
                <Copy className="h-3.5 w-3.5" />
                复制 PR 验收摘要
              </Button>
            </div>
          </div>
        )}

        {!loadingPreview && preview && !result && (
          <div className="space-y-4">
            {preview.operationPending && (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                检测到未恢复完成的审查操作日志，请先重启服务完成自动恢复后再合入。
              </div>
            )}

            {needsEarlyAcceptConfirm && preview.readiness?.warningMessage && (
              <div
                data-testid="early-accept-all-warning"
                className="rounded-xl border border-amber-300/80 dark:border-amber-800/70 bg-amber-50/85 dark:bg-amber-950/45 p-3 text-xs text-amber-900 dark:text-amber-200 space-y-2"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <span>{preview.readiness.warningMessage}</span>
                </div>
                <label className="flex items-center gap-2 cursor-pointer select-none font-medium">
                  <input
                    type="checkbox"
                    checked={confirmEarlyAccept}
                    onChange={e => setConfirmEarlyAccept(e.target.checked)}
                    className="accent-primary"
                  />
                  <span>我了解风险，仍要提前批量合入</span>
                </label>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-medium">
                <span>合入顺序（{orderedCount} 个任务）</span>
                {preview.plan.alreadyAcceptedIds.length > 0 && (
                  <span className="text-muted-foreground">此前已合入 {preview.plan.alreadyAcceptedIds.length} 个</span>
                )}
              </div>
              {orderedCount === 0 ? (
                <div className="rounded border p-3 text-xs text-muted-foreground">
                  当前没有可自动合入的待审任务。
                </div>
              ) : (
                <ol className="max-h-40 overflow-y-auto space-y-1 rounded-md border bg-muted/20 p-2 text-xs">
                  {preview.plan.orderedTasks.map((task, idx) => (
                    <li key={task.id} className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-muted/50">
                      <span className="truncate">
                        <span className="font-mono text-muted-foreground mr-1.5">{idx + 1}.</span>
                        {task.description.split(/\r?\n/)[0]}
                      </span>
                      <Badge variant="secondary" className="text-xs shrink-0">
                        {task.files.length} 文件
                      </Badge>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            {preview.plan.skippedTasks.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs font-medium text-amber-700 dark:text-amber-300">
                  跳过 {preview.plan.skippedTasks.length} 个不可自动合入任务
                </div>
                <div className="max-h-24 overflow-y-auto space-y-1 rounded-md border border-amber-200 bg-amber-50/70 p-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
                  {preview.plan.skippedTasks.map(item => (
                    <div key={item.id} className="truncate">
                      <code className="font-mono mr-1">{item.id.slice(0, 8)}</code>
                      {item.reason}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-md border p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-medium">交付方式</span>
                {preview.git.isGitRepo ? (
                  <span className="text-muted-foreground">
                    当前分支：<code className="font-mono">{preview.git.currentBranch || 'HEAD(detached)'}</code>
                    {preview.git.isClean ? ' · 工作区干净' : ` · ${preview.git.dirtyCount} 处未提交改动`}
                  </span>
                ) : (
                  <span className="text-muted-foreground">非 Git 目录</span>
                )}
              </div>

              <label className="flex items-start gap-2 cursor-pointer rounded p-1.5 hover:bg-muted/40">
                <input
                  type="radio"
                  name="acceptAllBranchMode"
                  className="mt-0.5"
                  checked={branchMode === 'new_branch'}
                  disabled={!canNewBranch}
                  onChange={() => setBranchMode('new_branch')}
                />
                <div className="space-y-0.5">
                  <div className={`font-medium ${!canNewBranch ? 'text-muted-foreground' : ''}`}>
                    新建独立 Git 分支并自动提交（推荐，不污染当前分支）
                  </div>
                  {!canNewBranch && (
                    <div className="text-muted-foreground">
                      {!preview.git.isGitRepo || !preview.git.hasHeadCommit
                        ? '需要有效 Git 仓库且至少有一次初始提交'
                        : `当前工作区有 ${preview.git.dirtyCount} 处未提交改动，请先提交/暂存后再用分支模式`}
                    </div>
                  )}
                </div>
              </label>

              <label className="flex items-start gap-2 cursor-pointer rounded p-1.5 hover:bg-muted/40">
                <input
                  type="radio"
                  name="acceptAllBranchMode"
                  className="mt-0.5"
                  checked={branchMode === 'current'}
                  onChange={() => setBranchMode('current')}
                />
                <div className="space-y-0.5">
                  <div className="font-medium">直接合入当前项目目录</div>
                  <div className="text-muted-foreground">按顺序直接写入工作目录，不新建分支也不自动提交</div>
                </div>
              </label>

              {branchMode === 'new_branch' && canNewBranch && (
                <div className="space-y-2 border-t pt-2.5 mt-2">
                  <div className="space-y-1">
                    <label className="text-xs text-muted-foreground">目标分支名</label>
                    <Input
                      value={branchName}
                      onChange={e => setBranchName(e.target.value)}
                      placeholder="agenthub/feature-xxxx"
                      className="h-8 text-xs font-mono"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs text-muted-foreground">提交说明</label>
                    <Input
                      value={commitMessage}
                      onChange={e => setCommitMessage(e.target.value)}
                      className="h-8 text-xs"
                    />
                  </div>
                  <label className="flex items-center gap-2 pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={createPr}
                      disabled={!canCreatePr}
                      onChange={e => setCreatePr(e.target.checked)}
                    />
                    <span className={!canCreatePr ? 'text-muted-foreground' : ''}>
                      推送分支并自动创建 GitHub PR（附带验收摘要）
                    </span>
                  </label>
                  {!canCreatePr && (
                    <div className="text-muted-foreground pl-5">
                      {!preview.git.hasRemoteOrigin
                        ? '未检测到 origin 远端，仅本地建分支提交；可复制下方验收摘要'
                        : '未检测到 gh CLI，仅本地建分支提交；可复制下方验收摘要'}
                    </div>
                  )}
                  {canCreatePr && createPr && (
                    <div className="space-y-1 pl-5">
                      <label className="text-xs text-muted-foreground">PR 标题</label>
                      <Input
                        value={prTitle}
                        onChange={e => setPrTitle(e.target.value)}
                        className="h-8 text-xs"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <button
                  type="button"
                  onClick={() => setShowSummary(v => !v)}
                  className="text-blue-600 hover:underline dark:text-blue-400"
                >
                  {showSummary ? '收起验收摘要预览' : '查看验收摘要预览'}
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs gap-1"
                  onClick={() => copySummary(preview.prSummaryPreview)}
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制摘要
                </Button>
              </div>
              {showSummary && (
                <pre className="max-h-40 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap">
                  {preview.prSummaryPreview}
                </pre>
              )}
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {result ? '关闭' : '取消'}
          </Button>
          {!result && (
            <Button
              disabled={
                loadingPreview
                || submitting
                || orderedCount === 0
                || Boolean(preview?.operationPending)
                || (needsEarlyAcceptConfirm && !confirmEarlyAccept)
              }
              onClick={handleSubmit}
            >
              {submitting ? '正在按序合入...' : branchMode === 'new_branch' ? `建分支并合入 (${orderedCount})` : `确认合入全部 (${orderedCount})`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
