'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Coins,
  Cpu,
  Play,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { EmptyState } from '@/components/empty-state'

export interface SessionRunsPayload {
  sessionId: string
  phase: string
  resumable: boolean
  queueState: {
    runId: string
    status: string
    heartbeatAt: string
    startedAt: string
    updatedAt: string
    activeBatchTaskIds: string[]
    completedCount: number
    totalCount: number
    lastError?: string
  } | null
  summary: {
    totalRuns: number
    totalAttempts: number
    completedAttempts: number
    failedAttempts: number
    blockedUpstreamAttempts: number
    uniqueTasks: number
    firstTryPassTasks: number
    totalDurationMs: number
    totalInputTokens: number
    totalOutputTokens: number
    totalCachedReadTokens?: number
    totalUncachedTokens?: number
    totalTokens: number
    totalCostUsd: number
    byModel: Record<string, {
      attempts: number
      durationMs: number
      inputTokens?: number
      outputTokens?: number
      cachedReadTokens?: number
      uncachedTokens?: number
      totalTokens: number
      costUsd: number
    }>
  }
  budget: {
    ok: boolean
    limits: { maxTokens?: number; maxCostUsd?: number; maxAttempts?: number }
    totals: { attempts: number; totalTokens: number; totalCostUsd: number }
    exceededReasons: string[]
  }
  attempts: Array<{
    attemptId: string
    runId: string
    taskId: string
    taskDescription: string
    agentName: string
    platform?: string
    model?: string
    attemptNumber: number
    startedAt: string
    finishedAt: string
    durationMs: number
    outcome: string
    resultChannel?: 'mcp' | 'text'
    proofOk?: boolean
    failureFingerprint?: string
    usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; totalTokens?: number; costUsd?: number }
    error?: string
  }>
}

const QUEUE_STATUS_META: Record<string, { label: string; cls: string }> = {
  running: { label: '运行中', cls: 'bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300' },
  paused_deadline: { label: '超时暂停 · 可续跑', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300' },
  interrupted: { label: '异常中断 · 可续跑', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300' },
  budget_exceeded: { label: '预算熔断', cls: 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300' },
  completed: { label: '已完成', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300' },
  failed: { label: '未全通过', cls: 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300' },
  cancelled: { label: '已停止', cls: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300' },
}

const OUTCOME_META: Record<string, { label: string; tone: string }> = {
  completed: { label: 'Proof 通过', tone: 'text-emerald-600 dark:text-emerald-400' },
  proof_failed: { label: 'Proof 失败', tone: 'text-red-600 dark:text-red-400' },
  runtime_failed: { label: '运行异常', tone: 'text-red-600 dark:text-red-400' },
  blocked_upstream: { label: '上游阻塞回退', tone: 'text-amber-600 dark:text-amber-400' },
  sensitive_violation: { label: '敏感越界', tone: 'text-red-600 dark:text-red-400' },
  cancelled: { label: '已取消', tone: 'text-gray-500' },
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const secs = Math.round(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  if (mins < 60) return `${mins}m ${rem}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

function resolveUncachedTokens(usage?: {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  totalTokens?: number
}): number {
  if (!usage) return 0
  if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
  }
  return Math.max(0, (usage.totalTokens ?? 0) - (usage.cachedReadTokens ?? 0))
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
    second: '2-digit',
  })
}

export function SessionRunsDrawer({
  open,
  onOpenChange,
  sessionId,
  onResume,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string | null
  onResume?: () => void
}) {
  const [data, setData] = useState<SessionRunsPayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadRuns = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) {
      setData(null)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/sessions/${sessionId}/runs`, { signal, cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = await res.json() as SessionRunsPayload
      setData(payload)
    } catch (err) {
      if ((err as Error).name === 'AbortError') return
      setError(err instanceof Error ? err.message : '加载运行账本失败')
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (!open || !sessionId) return
    const controller = new AbortController()
    void loadRuns(controller.signal)
    return () => controller.abort()
  }, [open, sessionId, loadRuns])

  const queueMeta = data?.queueState
    ? (QUEUE_STATUS_META[data.queueState.status] ?? { label: data.queueState.status, cls: 'bg-muted text-muted-foreground' })
    : null
  const modelEntries = Object.entries(data?.summary.byModel || {})
  const attemptsDesc = [...(data?.attempts || [])].reverse()
  const firstTryRate = data && data.summary.uniqueTasks > 0
    ? Math.round((data.summary.firstTryPassTasks / data.summary.uniqueTasks) * 100)
    : null
  const summaryCachedTokens = data?.summary.totalCachedReadTokens ?? 0
  const summaryUncachedTokens = data
    ? (data.summary.totalUncachedTokens
      ?? (data.summary.totalInputTokens > 0 || data.summary.totalOutputTokens > 0
        ? data.summary.totalInputTokens + data.summary.totalOutputTokens
        : Math.max(0, data.summary.totalTokens - summaryCachedTokens)))
    : 0

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full sm:max-w-xl p-0 gap-0">
        <SheetHeader className="border-b pr-10">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-blue-500" />
              运行账本与遥测
            </SheetTitle>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={loading || !sessionId}
              onClick={() => void loadRuns()}
            >
              <RefreshCw className={`h-3.5 w-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </Button>
          </div>
          <SheetDescription>
            不可变任务尝试记录、耗时与 Token/预算聚合，以及持久运行队列断点状态。
          </SheetDescription>
        </SheetHeader>

        <ScrollArea className="flex-1 min-h-0">
          <div className="p-4 space-y-4">
            {loading && !data ? (
              <div className="space-y-3">
                <Skeleton className="h-16 w-full" />
                <div className="grid grid-cols-2 gap-2">
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                </div>
                <Skeleton className="h-24 w-full" />
              </div>
            ) : error ? (
              <div className="rounded-lg border border-red-200 bg-red-50/60 p-3 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-300">
                加载运行账本失败：{error}
              </div>
            ) : !data ? (
              <EmptyState compact title="未选择会话" description="选择一个会话即可查看其执行账本与断点状态。" />
            ) : (
              <>
                {data.queueState && queueMeta && (
                  <div className="rounded-lg border bg-card p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${queueMeta.cls}`}>
                          {queueMeta.label}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          进度 {data.queueState.completedCount}/{data.queueState.totalCount}
                        </span>
                      </div>
                      {data.resumable && onResume && (
                        <Button
                          size="sm"
                          className="h-7 text-xs gap-1"
                          onClick={() => {
                            onOpenChange(false)
                            onResume()
                          }}
                        >
                          <Play className="h-3 w-3" />
                          断点继续执行
                        </Button>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
                      <span>最近心跳：{formatClock(data.queueState.heartbeatAt)}</span>
                      <span>更新：{formatClock(data.queueState.updatedAt)}</span>
                    </div>
                    {data.queueState.lastError && (
                      <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 rounded px-2 py-1">
                        {data.queueState.lastError}
                      </div>
                    )}
                  </div>
                )}

                {!data.budget.ok && (
                  <div className="rounded-lg border border-red-200 bg-red-50/70 dark:border-red-900/60 dark:bg-red-950/30 p-3 space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-300">
                      <ShieldAlert className="h-4 w-4 shrink-0" />
                      会话预算已触发熔断
                    </div>
                    {data.budget.exceededReasons.map((r, i) => (
                      <div key={i} className="text-xs text-red-600 dark:text-red-400">{r}</div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="rounded-lg border bg-card p-2.5">
                    <div className="text-xs text-muted-foreground flex items-center gap-1">
                      <Activity className="h-3 w-3" /> 尝试次数
                    </div>
                    <div className="text-base font-semibold mt-0.5">{data.summary.totalAttempts}</div>
                    <div className="text-xs text-muted-foreground">
                      {firstTryRate !== null ? `首过率 ${firstTryRate}%` : '暂无记录'}
                    </div>
                  </div>
                  <div className="rounded-lg border bg-card p-2.5">
                    <div className="text-xs text-muted-foreground flex items-center gap-1">
                      <Clock className="h-3 w-3" /> 累计耗时
                    </div>
                    <div className="text-base font-semibold mt-0.5">{formatDuration(data.summary.totalDurationMs)}</div>
                    <div className="text-xs text-muted-foreground">
                      {data.summary.totalRuns} 轮运行
                    </div>
                  </div>
                  <div
                    className="rounded-lg border bg-card p-2.5"
                    data-testid="runs-token-card"
                    title={
                      summaryCachedTokens > 0
                        ? `非缓存输入 ${data.summary.totalInputTokens.toLocaleString('en-US')} / 输出 ${data.summary.totalOutputTokens.toLocaleString('en-US')} / Prompt 缓存读取 ${summaryCachedTokens.toLocaleString('en-US')} / 总计 ${data.summary.totalTokens.toLocaleString('en-US')}`
                        : undefined
                    }
                  >
                    <div className="text-xs text-muted-foreground flex items-center gap-1">
                      <Cpu className="h-3 w-3" /> {summaryCachedTokens > 0 ? '非缓存 Token' : '累计 Token'}
                    </div>
                    <div className="text-base font-semibold mt-0.5">
                      {formatTokens(summaryCachedTokens > 0 ? summaryUncachedTokens : data.summary.totalTokens)}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      入 {formatTokens(data.summary.totalInputTokens)} / 出 {formatTokens(data.summary.totalOutputTokens)}
                    </div>
                    {summaryCachedTokens > 0 && (
                      <div className="text-xs text-muted-foreground mt-0.5">
                        缓存读 {formatTokens(summaryCachedTokens)} · 总 {formatTokens(data.summary.totalTokens)}
                      </div>
                    )}
                  </div>
                  <div className="rounded-lg border bg-card p-2.5">
                    <div className="text-xs text-muted-foreground flex items-center gap-1">
                      <Coins className="h-3 w-3" /> 估算成本
                    </div>
                    <div className="text-base font-semibold mt-0.5">
                      {data.summary.totalCostUsd > 0 ? `$${data.summary.totalCostUsd.toFixed(4)}` : '—'}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {data.budget.limits.maxCostUsd ? `上限 $${data.budget.limits.maxCostUsd}` : '未设上限'}
                    </div>
                  </div>
                </div>

                {modelEntries.length > 0 && (
                  <div className="rounded-lg border bg-card p-3 space-y-2">
                    <div className="text-xs font-medium">分模型消耗分布</div>
                    <div className="space-y-1.5">
                      {modelEntries.map(([modelKey, stat]) => {
                        const modelCached = stat.cachedReadTokens ?? 0
                        const modelUncached = stat.uncachedTokens ?? Math.max(0, stat.totalTokens - modelCached)
                        return (
                          <div key={modelKey} className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-mono text-xs truncate" title={modelKey}>{modelKey}</span>
                            <span className="text-muted-foreground shrink-0">
                              {stat.attempts} 次 · {formatDuration(stat.durationMs)}
                              {modelCached > 0
                                ? ` · ${formatTokens(modelUncached)} 非缓存（缓存读 ${formatTokens(modelCached)}）`
                                : stat.totalTokens > 0
                                  ? ` · ${formatTokens(stat.totalTokens)} tok`
                                  : ''}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <div className="text-xs font-medium text-muted-foreground">
                    尝试时间线（{attemptsDesc.length} 条，最新在前）
                  </div>
                  {attemptsDesc.length === 0 ? (
                    <EmptyState
                      compact
                      title="暂无尝试记录"
                      description="任务进入 U14 执行与 Proof 验收后，每次尝试的耗时、模型、通道与结果会自动追加到这里。"
                    />
                  ) : (
                    attemptsDesc.map(item => {
                      const meta = OUTCOME_META[item.outcome] ?? { label: item.outcome, tone: 'text-muted-foreground' }
                      return (
                        <div key={item.attemptId} className="rounded-lg border bg-card p-3 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {item.outcome === 'completed' ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                              ) : item.outcome === 'blocked_upstream' ? (
                                <AlertTriangle className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                              ) : (
                                <XCircle className="h-3.5 w-3.5 text-red-500 shrink-0" />
                              )}
                              <span className={`font-medium ${meta.tone}`}>{meta.label}</span>
                              <Badge variant="outline" className="text-xs px-1.5 py-0">
                                #{item.attemptNumber}
                              </Badge>
                              {item.resultChannel && (
                                <Badge variant="secondary" className="text-xs px-1.5 py-0">
                                  {item.resultChannel === 'mcp' ? 'MCP通道' : '文本解析'}
                                </Badge>
                              )}
                            </div>
                            <span className="text-muted-foreground">{formatDuration(item.durationMs)}</span>
                          </div>
                          <div className="text-xs font-medium line-clamp-2">{item.taskDescription}</div>
                          <div className="text-xs text-muted-foreground flex flex-wrap gap-x-2.5 gap-y-0.5">
                            <span>{item.agentName}</span>
                            {item.model && <span className="font-mono">{item.model}</span>}
                            {item.usage?.cachedReadTokens ? (
                              <span
                                title={`输入 ${(item.usage.inputTokens ?? 0).toLocaleString('en-US')} / 输出 ${(item.usage.outputTokens ?? 0).toLocaleString('en-US')} / 缓存读 ${item.usage.cachedReadTokens.toLocaleString('en-US')} / 总计 ${(item.usage.totalTokens ?? 0).toLocaleString('en-US')}`}
                              >
                                {formatTokens(resolveUncachedTokens(item.usage))} 非缓存（缓存读 {formatTokens(item.usage.cachedReadTokens)}）
                              </span>
                            ) : item.usage?.totalTokens ? (
                              <span>{formatTokens(item.usage.totalTokens)} tok</span>
                            ) : null}
                            <span>{formatClock(item.finishedAt)}</span>
                          </div>
                          {item.failureFingerprint && (
                            <div className="text-xs font-mono text-amber-700 dark:text-amber-300 bg-muted px-2 py-0.5 rounded inline-block">
                              指纹：{item.failureFingerprint}
                            </div>
                          )}
                          {item.error && (
                            <div className="text-xs text-red-600 dark:text-red-400 whitespace-pre-wrap break-words bg-red-50/50 dark:bg-red-950/20 rounded p-2">
                              {item.error}
                            </div>
                          )}
                        </div>
                      )
                    })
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
