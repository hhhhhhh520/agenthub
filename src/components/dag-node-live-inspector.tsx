'use client'

import { useState } from 'react'
import { Check, ChevronDown, ChevronRight, Loader2, Terminal } from 'lucide-react'
import { formatToolCallSummary, type TaskLiveActivity } from '@/lib/live-task-activity'
import type { DagNode } from '@/lib/task-dag-layout'

interface DagNodeLiveInspectorProps {
  node: DagNode
  liveActivity?: TaskLiveActivity
  latestTraceHint?: string
}

export function DagNodeLiveInspector({
  node,
  liveActivity,
  latestTraceHint,
}: DagNodeLiveInspectorProps) {
  const [expandedToolId, setExpandedToolId] = useState<string | null>(null)
  const isRunning = node.status === 'in_progress' || node.status === 'reviewing'

  if (!isRunning && !liveActivity) {
    if (!latestTraceHint) return null
    return (
      <div className="rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5 text-xs text-muted-foreground">
        最近轨迹：{latestTraceHint}
      </div>
    )
  }

  const runningTool = liveActivity?.runningTool ?? null
  const recentTools = liveActivity?.recentTools ?? []
  const thinkingTail = liveActivity?.thinkingTail ?? ''
  const streamingTail = liveActivity?.streamingTail ?? ''

  return (
    <div
      data-testid="dag-live-inspector"
      className="rounded-xl border border-primary/25 bg-primary/5 p-2.5 space-y-2 text-xs"
    >
      <div className="flex items-center gap-1.5 font-medium text-foreground">
        {isRunning ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 text-primary animate-spin" />
        ) : (
          <Terminal className="h-3.5 w-3.5 shrink-0 text-primary" />
        )}
        <span className="truncate">
          {runningTool
            ? `正在调用：${formatToolCallSummary(runningTool.toolName, runningTool.toolInput, 48)}`
            : node.status === 'reviewing'
              ? '代码已提交，正在运行 Proof 交付验收…'
              : '实时执行中，等待下一次工具调用…'}
        </span>
      </div>

      {recentTools.length > 0 && (
        <div className="space-y-1">
          {recentTools.slice(0, 5).map(tc => {
            const isExpanded = expandedToolId === tc.id
            const hasDetail = Boolean(tc.toolResult || (tc.toolInput && Object.keys(tc.toolInput).length > 0))
            return (
              <div key={tc.id} className="rounded-lg border border-border/60 bg-card/90 overflow-hidden">
                <button
                  type="button"
                  disabled={!hasDetail}
                  onClick={() => hasDetail && setExpandedToolId(isExpanded ? null : tc.id)}
                  className="w-full flex items-center gap-1.5 px-2 py-1 text-left font-mono text-xs hover:bg-accent/50 disabled:hover:bg-transparent transition-colors"
                >
                  {tc.status === 'running' ? (
                    <Loader2 className="h-3 w-3 shrink-0 text-primary animate-spin" />
                  ) : (
                    <Check className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-foreground">
                    {formatToolCallSummary(tc.toolName, tc.toolInput, 46)}
                  </span>
                  {hasDetail && (
                    isExpanded
                      ? <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                      : <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                  )}
                </button>
                {isExpanded && (
                  <div className="border-t border-border/60 px-2 py-1.5 bg-muted/30 space-y-1">
                    {tc.toolInput && Object.keys(tc.toolInput).length > 0 && (
                      <pre className="text-xs font-mono overflow-x-auto max-h-24 overflow-y-auto text-muted-foreground whitespace-pre-wrap break-all">
                        {JSON.stringify(tc.toolInput, null, 2)}
                      </pre>
                    )}
                    {tc.toolResult && (
                      <pre className="text-xs font-mono overflow-x-auto max-h-28 overflow-y-auto text-foreground/80 border-t border-border/50 pt-1 whitespace-pre-wrap break-all">
                        {tc.toolResult}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {thinkingTail && (
        <div className="rounded-lg border border-border/60 bg-card/70 px-2 py-1.5 text-xs italic text-muted-foreground line-clamp-2">
          💭 {thinkingTail}
        </div>
      )}

      {!thinkingTail && streamingTail && (
        <div className="rounded-lg border border-border/60 bg-card/70 px-2 py-1.5 font-mono text-xs text-muted-foreground line-clamp-2">
          {streamingTail}
        </div>
      )}

      {recentTools.length === 0 && !thinkingTail && !streamingTail && latestTraceHint && (
        <div className="text-xs text-muted-foreground">最近轨迹：{latestTraceHint}</div>
      )}
    </div>
  )
}
