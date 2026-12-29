"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Coins,
  Cpu,
  RefreshCw,
  Stethoscope,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState } from "@/components/empty-state"
import { platformLabel } from "@/lib/adapter/transport"
import type { RunAnalyticsReport } from "@/lib/contracts/run-analytics"

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  const secs = Math.round(ms / 1000)
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  if (mins < 60) return `${mins}m ${rem}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(Math.round(n))
}

function formatShortDir(projectDir: string): string {
  const trimmed = projectDir.trim().replace(/[\\/]+$/, "")
  if (!trimmed) return ""
  return trimmed.split(/[\\/]/).pop() || trimmed
}

function formatRelativeTime(iso: string): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso
  return d.toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export default function AnalyticsPage() {
  const [data, setData] = useState<RunAnalyticsReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/analytics/runs", { signal, cache: "no-store" })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = await res.json() as RunAnalyticsReport
      setData(payload)
    } catch (err) {
      if ((err as Error).name === "AbortError") return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const headerActions = (
    <div className="flex items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        className="h-8 rounded-full px-3 text-xs gap-1.5"
        disabled={loading}
        onClick={() => void load()}
      >
        <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        刷新
      </Button>
      <Link
        href="/analytics/diagnostics"
        className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
      >
        <Stethoscope className="h-3.5 w-3.5" />
        状态机诊断
      </Link>
    </div>
  )

  if (error) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">运行统计</h1>
          </div>
          {headerActions}
        </header>
        <div className="rounded-2xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          加载运行统计失败：{error}
        </div>
      </div>
    )
  }

  if (loading && !data) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">运行统计</h1>
            <p className="mt-1 text-sm text-muted-foreground">正在汇总各会话的任务耗时与消耗…</p>
          </div>
          {headerActions}
        </header>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-2xl" />
          ))}
        </div>
        <Skeleton className="h-48 rounded-2xl" />
      </div>
    )
  }

  if (!data || data.overview.totalAttempts === 0) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">运行统计</h1>
            <p className="mt-1 text-sm text-muted-foreground">汇总任务通过率、耗时与各模型消耗</p>
          </div>
          {headerActions}
        </header>
        <div className="rounded-2xl border border-border/80 bg-card p-8 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
          <EmptyState
            title="暂无运行记录"
            description="在聊天里完成一次代码任务后，这里会自动汇总通过率、耗时与模型消耗。"
            action={
              <div className="flex flex-wrap items-center justify-center gap-3">
                <Link
                  href="/chat"
                  className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
                >
                  前往聊天工作台
                </Link>
                <Link
                  href="/analytics/diagnostics"
                  className="text-xs text-muted-foreground hover:text-foreground underline-offset-4 hover:underline"
                >
                  查看状态机诊断
                </Link>
              </div>
            }
          />
        </div>
      </div>
    )
  }

  const { overview, models, failureReasons, recentSessions } = data
  const passRateText = overview.firstTryPassRate !== null
    ? `${Math.round(overview.firstTryPassRate * 100)}%`
    : "—"
  const hasCached = overview.totalCachedReadTokens > 0
  const reworkTotal = overview.failedAttempts + overview.blockedUpstreamAttempts
  const maxFailureCount = Math.max(1, ...failureReasons.map(r => r.count))

  return (
    <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">运行统计</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            汇总 {overview.activeRunSessions} 个已执行会话（共 {overview.uniqueTasks} 项任务、{overview.totalAttempts} 次运行）
          </p>
        </div>
        {headerActions}
      </header>

      {/* 1. 核心指标 */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <MetricCard
          icon={<CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />}
          label="一次通过率"
          value={passRateText}
          sub={`${overview.firstTryPassTasks}/${overview.uniqueTasks} 项任务一次过`}
        />
        <MetricCard
          icon={<Clock className="h-4 w-4 text-primary" />}
          label="累计耗时"
          value={formatDuration(overview.totalDurationMs)}
          sub={`${overview.totalAttempts} 次执行 · 通过 ${overview.completedAttempts}`}
        />
        <MetricCard
          icon={<Cpu className="h-4 w-4 text-violet-600 dark:text-violet-400" />}
          label={hasCached ? "非缓存 Token" : "累计 Token"}
          value={formatTokens(hasCached ? overview.totalUncachedTokens : overview.totalTokens)}
          sub={
            hasCached
              ? `缓存读 ${formatTokens(overview.totalCachedReadTokens)} · 总 ${formatTokens(overview.totalTokens)}`
              : `入 ${formatTokens(overview.totalInputTokens)} / 出 ${formatTokens(overview.totalOutputTokens)}`
          }
          title={
            hasCached
              ? `非缓存输入 ${overview.totalInputTokens.toLocaleString("en-US")} / 输出 ${overview.totalOutputTokens.toLocaleString("en-US")} / 缓存读 ${overview.totalCachedReadTokens.toLocaleString("en-US")}`
              : undefined
          }
        />
        <MetricCard
          icon={<Coins className="h-4 w-4 text-amber-600 dark:text-amber-400" />}
          label="估算费用"
          value={overview.totalCostUsd > 0 ? `$${overview.totalCostUsd.toFixed(4)}` : "—"}
          sub={reworkTotal > 0 ? `返工或阻塞 ${reworkTotal} 次` : "按已上报用量汇总"}
        />
      </section>

      {/* 2. 模型表现对比 */}
      {models.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold">模型表现</h2>
            <span className="text-xs text-muted-foreground">按运行次数排序</span>
          </div>
          <div className="rounded-2xl border border-border/80 bg-card overflow-x-auto shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/80 bg-muted/40 text-left text-xs text-muted-foreground">
                  <th className="py-2.5 pl-4 pr-3 font-medium">模型</th>
                  <th className="py-2.5 px-3 font-medium">运行</th>
                  <th className="py-2.5 px-3 font-medium">一次通过率</th>
                  <th className="py-2.5 px-3 font-medium">平均耗时</th>
                  <th className="py-2.5 px-3 font-medium">Token 消耗</th>
                  <th className="py-2.5 pl-3 pr-4 font-medium text-right">估算费用</th>
                </tr>
              </thead>
              <tbody>
                {models.map(m => {
                  const pct = m.firstTryPassRate !== null ? Math.round(m.firstTryPassRate * 100) : null
                  return (
                    <tr
                      key={m.modelKey}
                      className="border-b border-border/60 last:border-0 hover:bg-accent/40 transition-colors"
                    >
                      <td className="py-3 pl-4 pr-3">
                        <div className="font-mono text-xs font-medium text-foreground">{m.model}</div>
                        <div className="text-xs text-muted-foreground mt-0.5">{platformLabel(m.platform)}</div>
                      </td>
                      <td className="py-3 px-3 tabular-nums text-xs">
                        <div>{m.attempts} 次</div>
                        <div className="text-muted-foreground">{m.uniqueTasks} 任务</div>
                      </td>
                      <td className="py-3 px-3">
                        {pct !== null ? (
                          <div className="flex items-center gap-2 min-w-[110px]">
                            <div className="h-1.5 w-16 rounded-full bg-muted overflow-hidden shrink-0">
                              <div
                                className={`h-full rounded-full ${
                                  pct >= 80
                                    ? "bg-emerald-500"
                                    : pct >= 50
                                      ? "bg-amber-500"
                                      : "bg-red-500"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="text-xs font-medium tabular-nums">{pct}%</span>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              ({m.firstTryPassTasks}/{m.uniqueTasks})
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="py-3 px-3 tabular-nums text-xs text-muted-foreground">
                        <div>{formatDuration(m.avgDurationMs)}</div>
                        <div>总 {formatDuration(m.totalDurationMs)}</div>
                      </td>
                      <td className="py-3 px-3 tabular-nums text-xs">
                        {m.cachedReadTokens > 0 ? (
                          <>
                            <div className="font-medium">{formatTokens(m.uncachedTokens)} 非缓存</div>
                            <div className="text-muted-foreground">缓存读 {formatTokens(m.cachedReadTokens)}</div>
                          </>
                        ) : m.totalTokens > 0 ? (
                          <div className="font-medium">{formatTokens(m.totalTokens)}</div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="py-3 pl-3 pr-4 text-right tabular-nums text-xs">
                        {m.costUsd > 0 ? `$${m.costUsd.toFixed(4)}` : "—"}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 3. 常见返工原因 */}
      {failureReasons.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              常见返工原因
            </h2>
            <span className="text-xs text-muted-foreground">按出现次数排序</span>
          </div>
          <div className="rounded-2xl border border-border/80 bg-card p-4 space-y-3 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
            {failureReasons.map(r => {
              const widthPct = Math.max(8, Math.round((r.count / maxFailureCount) * 100))
              return (
                <div key={r.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-medium text-foreground">{r.label}</span>
                      {r.sampleFingerprint && (
                        <code
                          className="hidden sm:inline truncate max-w-[280px] rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                          title={r.sampleFingerprint}
                        >
                          {r.sampleFingerprint}
                        </code>
                      )}
                    </div>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{r.count} 次</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-muted/70 overflow-hidden">
                    <div className="h-full rounded-full bg-amber-500/80" style={{ width: `${widthPct}%` }} />
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* 4. 近期运行会话 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold flex items-center gap-1.5">
            <Activity className="h-4 w-4 text-primary" />
            近期运行（{recentSessions.length}）
          </h2>
          <span className="text-xs text-muted-foreground">按最近运行时间倒序</span>
        </div>
        <div className="rounded-2xl border border-border/80 bg-card divide-y divide-border/60 overflow-hidden shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
          {recentSessions.map(s => {
            const shortDir = formatShortDir(s.projectDir)
            return (
              <div
                key={s.sessionId}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-accent/40 transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    {s.exists ? (
                      <Link
                        href={`/chat?session=${encodeURIComponent(s.sessionId)}`}
                        className="text-sm font-medium text-foreground hover:text-primary hover:underline truncate max-w-[360px]"
                      >
                        {s.title}
                      </Link>
                    ) : (
                      <span className="text-sm font-medium text-muted-foreground truncate max-w-[360px]">
                        {s.title}
                      </span>
                    )}
                    {s.resumable ? (
                      <Badge variant="secondary" className="text-xs bg-amber-500/15 text-amber-800 dark:text-amber-300">
                        可续跑
                      </Badge>
                    ) : s.failedAttempts === 0 ? (
                      <Badge variant="secondary" className="text-xs bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
                        一次全过
                      </Badge>
                    ) : (
                      <Badge variant="secondary" className="text-xs">
                        返工 {s.failedAttempts} 次
                      </Badge>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
                    {shortDir && <span title={s.projectDir}>{shortDir}</span>}
                    <span>{s.firstTryPassTasks}/{s.uniqueTasks} 项一次过</span>
                    <span>·</span>
                    <span>{formatDuration(s.totalDurationMs)}</span>
                    {(s.uncachedTokens > 0 || s.totalTokens > 0) && (
                      <>
                        <span>·</span>
                        <span>
                          {s.cachedReadTokens > 0
                            ? `${formatTokens(s.uncachedTokens)} 非缓存`
                            : `${formatTokens(s.totalTokens)} tok`}
                        </span>
                      </>
                    )}
                    <span>·</span>
                    <span>{formatRelativeTime(s.lastFinishedAt)}</span>
                  </div>
                </div>

                {s.exists && (
                  <div className="flex items-center gap-2 shrink-0 text-xs">
                    <Link
                      href={`/chat?session=${encodeURIComponent(s.sessionId)}`}
                      className="inline-flex items-center gap-0.5 text-primary hover:underline"
                    >
                      打开会话
                      <ArrowUpRight className="h-3 w-3" />
                    </Link>
                    <Link
                      href={`/analytics/sessions/${encodeURIComponent(s.sessionId)}`}
                      className="text-muted-foreground hover:text-foreground hover:underline"
                    >
                      诊断
                    </Link>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}

function MetricCard({
  icon,
  label,
  value,
  sub,
  title,
}: {
  icon: React.ReactNode
  label: string
  value: string
  sub?: string
  title?: string
}) {
  return (
    <div
      title={title}
      className="rounded-2xl border border-border/80 bg-card px-4 py-3.5 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none"
    >
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <div className="mt-1.5 text-2xl font-semibold tabular-nums tracking-tight">{value}</div>
      {sub && <div className="mt-1 text-xs text-muted-foreground/85 truncate">{sub}</div>}
    </div>
  )
}
