'use client'

import { useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, ShieldAlert, Sparkles } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type {
  DiffReviewReport,
  IndependentReviewResult,
} from '@/lib/contracts/diff-review-audit'

const VERDICT_META: Record<DiffReviewReport['verdict'], { label: string; cls: string }> = {
  pass: { label: '静态审阅通过', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300' },
  warn: { label: '有质量提醒', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300' },
  block: { label: '发现高风险项', cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300' },
}

const AI_VERDICT_META: Record<IndependentReviewResult['verdict'], { label: string; cls: string }> = {
  approve: { label: '独立 AI 建议合入', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300' },
  comment: { label: '独立 AI 有备注', cls: 'bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300' },
  request_changes: { label: '独立 AI 建议先改', cls: 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300' },
}

export function TaskDiffReviewPanel({
  staticReview,
  aiReview,
  runningAiReview,
  canRunAiReview,
  onRunAiReview,
}: {
  staticReview?: DiffReviewReport
  aiReview?: IndependentReviewResult | null
  runningAiReview: boolean
  canRunAiReview: boolean
  onRunAiReview: () => void
}) {
  const [expanded, setExpanded] = useState(
    Boolean(staticReview && staticReview.findings.length > 0) || Boolean(aiReview && aiReview.findings.length > 0),
  )

  if (!staticReview && !aiReview) return null

  const staticMeta = staticReview ? VERDICT_META[staticReview.verdict] : null
  const aiMeta = aiReview ? AI_VERDICT_META[aiReview.verdict] : null
  const totalFindings = (staticReview?.findings.length ?? 0) + (aiReview?.findings.length ?? 0)

  return (
    <div
      data-testid="diff-review-panel"
      className="mb-3 rounded-xl border border-border bg-secondary/25 px-3 py-2 text-xs space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded(prev => !prev)}
          className="inline-flex items-center gap-1.5 text-left font-medium text-foreground hover:text-primary transition-colors"
        >
          {expanded ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />}
          {staticReview?.verdict === 'block' ? (
            <ShieldAlert className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
          ) : staticReview?.verdict === 'warn' ? (
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          )}
          <span>合入前独立审阅</span>
          {staticMeta && <Badge className={`text-xs font-normal ${staticMeta.cls}`}>{staticMeta.label}</Badge>}
          {aiMeta && <Badge className={`text-xs font-normal ${aiMeta.cls}`}>{aiMeta.label}</Badge>}
          {totalFindings > 0 && (
            <span className="text-muted-foreground">（{totalFindings} 条意见）</span>
          )}
        </button>

        {canRunAiReview && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={runningAiReview}
            onClick={onRunAiReview}
            className="h-7 px-2.5 text-xs gap-1"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {runningAiReview ? '只读复核中...' : aiReview ? '重新独立 AI 复核' : '独立 AI 复核（只读）'}
          </Button>
        )}
      </div>

      {expanded && (
        <div className="space-y-2 pt-1 border-t border-border/70">
          {staticReview && (
            <div className="space-y-1">
              <div className="text-muted-foreground">{staticReview.summary}</div>
              {staticReview.findings.map((f, idx) => (
                <div
                  key={`s-${idx}`}
                  className="rounded-lg border border-border/80 bg-card px-2.5 py-1.5 space-y-0.5"
                >
                  <div className="flex items-center gap-1.5 font-mono">
                    <span className={
                      f.severity === 'error'
                        ? 'text-rose-600 dark:text-rose-400 font-semibold'
                        : f.severity === 'warn'
                          ? 'text-amber-700 dark:text-amber-300 font-semibold'
                          : 'text-muted-foreground'
                    }>
                      [{f.severity.toUpperCase()}]
                    </span>
                    <span className="truncate">{f.file}{f.line ? `:${f.line}` : ''}</span>
                  </div>
                  <div className="text-foreground">{f.message}</div>
                  {f.suggestion && <div className="text-muted-foreground">建议：{f.suggestion}</div>}
                </div>
              ))}
            </div>
          )}

          {aiReview && (
            <div className="space-y-1">
              <div className="font-medium text-foreground">
                {aiReview.reviewerAgent || '独立只读审阅官'}：{aiReview.summary}
              </div>
              {aiReview.findings.map((f, idx) => (
                <div
                  key={`ai-${idx}`}
                  className="rounded-lg border border-border/80 bg-card px-2.5 py-1.5 space-y-0.5"
                >
                  <div className="flex items-center gap-1.5">
                    <span className={
                      f.severity === 'error'
                        ? 'text-rose-600 dark:text-rose-400 font-semibold'
                        : f.severity === 'warn'
                          ? 'text-amber-700 dark:text-amber-300 font-semibold'
                          : 'text-muted-foreground'
                    }>
                      [{f.severity.toUpperCase()}]
                    </span>
                    <span className="font-medium text-foreground">{f.title}</span>
                    <span className="font-mono text-muted-foreground truncate">{f.file}</span>
                  </div>
                  <div className="text-foreground">{f.detail}</div>
                  {f.suggestion && <div className="text-muted-foreground">建议：{f.suggestion}</div>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
