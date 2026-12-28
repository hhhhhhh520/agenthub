'use client'

import { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Loader2,
  Network,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { BatchMilestone, ExecutionBroadcastSummary } from '@/lib/batch-progress-summary'

interface BatchBroadcastCardProps {
  summary: ExecutionBroadcastSummary
  sessionId: string
  onOpenDiff: (taskId: string) => void
  onOpenTrace: (taskId: string) => void
  onOpenAcceptAll: () => void
  onOpenDag: () => void
}

function statusPill(status: string, reviewStatus: string) {
  if (status === 'completed' && reviewStatus === 'accepted') {
    return {
      label: '已合入',
      cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    }
  }
  if (status === 'completed') {
    return {
      label: reviewStatus === 'pending' ? '待合入' : '已完成',
      cls: 'bg-teal-500/12 text-teal-700 dark:text-teal-300',
    }
  }
  if (status === 'in_progress' || status === 'reviewing') {
    return {
      label: status === 'reviewing' ? '验收中' : '执行中',
      cls: 'bg-primary/12 text-primary',
    }
  }
  if (status === 'failed') {
    return {
      label: '失败',
      cls: 'bg-red-500/12 text-red-700 dark:text-red-300',
    }
  }
  if (status === 'blocked') {
    return {
      label: '阻塞',
      cls: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
    }
  }
  return {
    label: '待执行',
    cls: 'bg-muted text-muted-foreground',
  }
}

function milestoneIcon(state: BatchMilestone['state']) {
  if (state === 'completed') {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
  }
  if (state === 'running') {
    return <Loader2 className="h-3.5 w-3.5 shrink-0 text-primary animate-spin" />
  }
  if (state === 'attention') {
    return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
  }
  return <span className="h-2 w-2 rounded-full bg-muted-foreground/40 shrink-0" />
}

export function BatchBroadcastCard({
  summary,
  sessionId,
  onOpenDiff,
  onOpenTrace,
  onOpenAcceptAll,
  onOpenDag,
}: BatchBroadcastCardProps) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [showAllBatches, setShowAllBatches] = useState(false)

  if (!summary.shouldShow) return null

  const percent = summary.totalUserTasks > 0
    ? Math.round((summary.doneUserTasks / summary.totalUserTasks) * 100)
    : 0

  const toggleKey = (key: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const milestones = summary.activeMilestones
  const collapsedBatchCount = !showAllBatches && milestones.length > 5 ? milestones.length - 4 : 0
  const visibleMilestones = collapsedBatchCount > 0 ? milestones.slice(-4) : milestones

  const headerTitle = summary.allCompleted
    ? '执行完成播报'
    : summary.failedCount + summary.blockedCount > 0
      ? '执行进展 · 存在需处理任务'
      : summary.runningCount > 0
        ? '执行进展播报'
        : '批次进展播报'

  const accentBar = summary.allCompleted
    ? 'bg-emerald-500'
    : summary.failedCount + summary.blockedCount > 0
      ? 'bg-amber-500'
      : 'bg-primary'

  return (
    <div
      data-testid="batch-broadcast-card"
      data-session-id={sessionId}
      className="rounded-2xl border border-border/80 bg-card text-card-foreground shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none overflow-hidden"
    >
      {/* Header */}
      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/25">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`h-2 w-2 rounded-full shrink-0 ${accentBar} ${summary.runningCount > 0 ? 'animate-pulse' : ''}`} />
          <span className="text-xs font-semibold text-foreground">{headerTitle}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {summary.doneUserTasks}/{summary.totalUserTasks} 项业务任务
            {summary.systemStatus === 'passed' && ' · 系统校验通过'}
            {summary.systemStatus === 'running' && ' · 系统校验中'}
            {summary.systemStatus === 'failed' && ' · 系统校验未通过'}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {summary.acceptedCount > 0 && (
            <Badge variant="secondary" className="text-xs bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
              已合入 {summary.acceptedCount}
            </Badge>
          )}
          {summary.pendingAcceptCount > 0 && (
            <Badge variant="secondary" className="text-xs bg-primary/12 text-primary">
              待合入 {summary.pendingAcceptCount}
            </Badge>
          )}
          <button
            type="button"
            onClick={onOpenDag}
            className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-background px-2.5 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            title="打开全景任务依赖流程图"
          >
            <Network className="h-3 w-3" />
            流程图
          </button>
        </div>
      </div>

      {/* Progress hairline */}
      <div className="h-1 w-full bg-muted/60">
        <div className={`h-full transition-all duration-300 ${accentBar}`} style={{ width: `${percent}%` }} />
      </div>

      {/* Milestones */}
      <div className="px-3 py-2.5 space-y-1.5">
        {collapsedBatchCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAllBatches(true)}
            className="w-full rounded-lg px-2.5 py-1 text-left text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
          >
            展开更早的 {collapsedBatchCount} 个已完成批次…
          </button>
        )}

        {visibleMilestones.length === 0 ? (
          <div className="px-2 py-1 text-xs text-muted-foreground">
            任务已排入调度队列，正在准备第 1 批工作区…
          </div>
        ) : (
          visibleMilestones.map(m => {
            const isOpen = expandedKeys.has(m.key)
            return (
              <div key={m.key} className="rounded-xl border border-border/60 bg-background/60 overflow-hidden">
                <button
                  type="button"
                  onClick={() => toggleKey(m.key)}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs hover:bg-accent/50 transition-colors text-left"
                >
                  {isOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  {milestoneIcon(m.state)}
                  <span className="font-medium text-foreground shrink-0">{m.label}</span>
                  <span className="text-muted-foreground tabular-nums shrink-0">
                    {m.done}/{m.total}
                  </span>
                  {m.agentNames.length > 0 && (
                    <span className="truncate text-muted-foreground">
                      · {m.agentNames.join(' / ')}
                    </span>
                  )}
                  <span className="ml-auto shrink-0 text-muted-foreground">
                    {m.state === 'completed'
                      ? (m.acceptedCount === m.total && !m.isSystem
                          ? '已合入'
                          : m.pendingAcceptCount > 0
                            ? `${m.pendingAcceptCount} 待合入`
                            : '已通过')
                      : m.state === 'running'
                        ? `执行中 ${m.running}`
                        : `异常 ${m.failed + m.blocked}`}
                  </span>
                </button>

                {isOpen && (
                  <div className="border-t border-border/60 divide-y divide-border/50 bg-card/60">
                    {m.tasks.map(t => {
                      const pill = statusPill(t.status, t.reviewStatus)
                      const canDiff = !t.isSystem && (t.reviewStatus === 'pending' || t.reviewStatus === 'accepted')
                      return (
                        <div key={t.id} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                          <span className="min-w-0 flex-1 truncate text-foreground/90" title={t.title}>
                            {t.title}
                          </span>
                          {t.agentName && (
                            <span className="shrink-0 text-muted-foreground hidden sm:inline">{t.agentName}</span>
                          )}
                          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${pill.cls}`}>
                            {pill.label}
                          </span>
                          {canDiff && (
                            <button
                              type="button"
                              onClick={() => onOpenDiff(t.id)}
                              className="shrink-0 text-primary hover:underline"
                            >
                              Diff
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenTrace(t.id)}
                            className="shrink-0 text-muted-foreground hover:text-foreground hover:underline"
                          >
                            轨迹
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Footer quick action bar */}
      {(summary.upcomingBatchCount > 0 || (summary.pendingAcceptCount > 0 && summary.runningCount === 0)) && (
        <div className="px-4 py-2 border-t border-border/70 bg-muted/20 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">
            {summary.upcomingBatchCount > 0
              ? `后续还有 ${summary.upcomingBatchCount} 批等待上游完成`
              : '所有待审交付已准备就绪，可直接拓扑合入'}
          </span>
          {summary.pendingAcceptCount > 0 && summary.runningCount === 0 && (
            <Button
              type="button"
              size="sm"
              className="h-7 rounded-full text-xs gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={onOpenAcceptAll}
            >
              <GitBranch className="h-3.5 w-3.5" />
              一键合入全部 ({summary.pendingAcceptCount})
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
