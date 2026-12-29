"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { ArrowLeft } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { STATE_LABELS, VIOLATION_LABELS } from "@/lib/process-labels"
import type { ProcessModel } from "@/lib/orchestrator/process-mining"
import { DfgGraph } from "../dfg-graph"

interface ConformanceViolation {
  index: number
  kind: string
  from: string
  action: string
  to: string
  detail: string
  sessionId?: string | null
}
interface Conformance {
  total: number
  conforming: number
  escalateCount: number
  correctionCount: number
  casRejectCount: number
  ratio: number
  violations: ConformanceViolation[]
}
interface TraceVariant {
  id: string
  stateSeq: string[]
  count: number
  sessionIds: string[]
  correctionCount: number
  escalateCount: number
}
interface ProcessDiagnosticsData {
  totalSessions: number
  tracedSessions: number
  sessions: Array<{ id: string; title: string }>
  conformance: Conformance
  process: ProcessModel
  variants: TraceVariant[]
}

function stateLabel(s: string) {
  return STATE_LABELS[s] ?? s
}

export default function StateMachineDiagnosticsPage() {
  const [data, setData] = useState<ProcessDiagnosticsData | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch("/api/analytics/process", { cache: "no-store" })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ProcessDiagnosticsData) => setData(d))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [])

  const backLink = (
    <Link
      href="/analytics"
      className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
    >
      <ArrowLeft className="h-3.5 w-3.5" />
      返回运行统计
    </Link>
  )

  if (error) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-4">
        <div className="flex items-center gap-3">{backLink}<h1 className="text-xl font-semibold tracking-tight">状态机诊断</h1></div>
        <p className="text-sm text-destructive">加载失败：{error}</p>
      </div>
    )
  }
  if (!data) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-4">
        <div className="flex items-center gap-3">{backLink}<h1 className="text-xl font-semibold tracking-tight">状态机诊断</h1></div>
        <p className="text-sm text-muted-foreground">加载中...</p>
      </div>
    )
  }
  if (data.tracedSessions === 0) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-4">
        <div className="flex items-center gap-3">{backLink}<h1 className="text-xl font-semibold tracking-tight">状态机诊断</h1></div>
        <p className="text-sm text-muted-foreground">暂无状态流转记录。运行协作会话后，这里可用于排查阶段切换与拦截情况。</p>
      </div>
    )
  }

  const { conformance, process, variants } = data
  const ratioPct = (conformance.ratio * 100).toFixed(1)

  return (
    <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-8">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          {backLink}
          <h1 className="text-xl font-semibold tracking-tight">状态机诊断</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          开发者排查视图 · 基于 {data.tracedSessions}/{data.totalSessions} 个会话的内部阶段切换日志
        </p>
      </header>

      {/* 1. 状态转移合规统计 */}
      <section className="space-y-4">
        <h2 className="text-base font-semibold">状态转移合规率</h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <Stat label="合规率" value={`${ratioPct}%`} hint={`${conformance.conforming}/${conformance.total}`} />
          <Stat label="越界拦截" value={String(conformance.escalateCount)} hint="非法跳步已阻止" />
          <Stat label="规则纠正" value={String(conformance.correctionCount)} hint="自动修正动作" />
          <Stat label="并发跳过" value={String(conformance.casRejectCount ?? 0)} hint="并发冲突防覆盖" />
          <Stat label="总切换次数" value={String(conformance.total)} />
        </div>
        {conformance.violations.length > 0 && (
          <div className="rounded-2xl border border-border/80 bg-card overflow-hidden shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/80 bg-muted/40 text-left text-xs text-muted-foreground">
                  <th className="py-2.5 pl-4 pr-3 font-medium">#</th>
                  <th className="py-2.5 pr-3 font-medium">类型</th>
                  <th className="py-2.5 pr-3 font-medium">阶段变更</th>
                  <th className="py-2.5 pr-3 font-medium">会话</th>
                  <th className="py-2.5 pr-4 font-medium">说明</th>
                </tr>
              </thead>
              <tbody>
                {conformance.violations.map(v => {
                  const vc = VIOLATION_LABELS[v.kind] ?? { text: v.kind, color: "bg-muted text-muted-foreground" }
                  return (
                    <tr key={v.index} className="border-b border-border/60 last:border-0 hover:bg-accent/40 transition-colors">
                      <td className="py-2.5 pl-4 pr-3 text-muted-foreground tabular-nums">{v.index}</td>
                      <td className="py-2.5 pr-3"><Badge className={vc.color}>{vc.text}</Badge></td>
                      <td className="py-2.5 pr-3 font-mono text-xs">{stateLabel(v.from)} + {v.action} → {stateLabel(v.to)}</td>
                      <td className="py-2.5 pr-3">
                        {v.sessionId ? (
                          <Link href={`/analytics/sessions/${v.sessionId}`} className="font-mono text-xs text-primary hover:underline">
                            {v.sessionId.slice(0, 8)}…
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-4 text-muted-foreground">{v.detail}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 2. 阶段流转图 */}
      <section className="space-y-4">
        <h2 className="text-base font-semibold">阶段流转图</h2>
        <div className="rounded-2xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
          <DfgGraph edges={process.edges} stateSignals={process.stateSignals} />
        </div>
        {process.edges.length > 0 && (
          <div className="rounded-2xl border border-border/80 bg-card overflow-hidden shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/80 bg-muted/40 text-left text-xs text-muted-foreground">
                  <th className="py-2.5 pl-4 pr-3 font-medium">#</th>
                  <th className="py-2.5 pr-3 font-medium">起点</th>
                  <th className="py-2.5 pr-3 font-medium">方向</th>
                  <th className="py-2.5 pr-3 font-medium">终点</th>
                  <th className="py-2.5 pr-4 font-medium">次数</th>
                </tr>
              </thead>
              <tbody>
                {process.edges.map((e, i) => (
                  <tr key={`${e.from}>${e.to}`} className="border-b border-border/60 last:border-0 hover:bg-accent/40 transition-colors">
                    <td className="py-2.5 pl-4 pr-3 text-muted-foreground tabular-nums">{i + 1}</td>
                    <td className="py-2.5 pr-3">{stateLabel(e.from)}</td>
                    <td className="py-2.5 pr-3 font-mono text-muted-foreground">→</td>
                    <td className="py-2.5 pr-3">{stateLabel(e.to)}</td>
                    <td className="py-2.5 pr-4"><Badge variant="secondary">{e.count}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 3. 常见流转路径 */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold">常见流转路径（{variants.length}）</h2>
        <div className="space-y-2.5">
          {variants.map(v => (
            <div key={v.id} className="rounded-2xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{v.id}</Badge>
                <span className="text-sm font-medium">{v.stateSeq.length === 0 ? "（无阶段推进）" : v.stateSeq.map(stateLabel).join(" → ")}</span>
                <span className="text-sm text-muted-foreground tabular-nums">× {v.count}</span>
                {v.correctionCount > 0 && <Badge className="bg-primary/12 text-primary">纠正 {v.correctionCount}</Badge>}
                {v.escalateCount > 0 && <Badge className="bg-amber-500/15 text-amber-800 dark:text-amber-300">拦截 {v.escalateCount}</Badge>}
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">
                关联会话：
                {v.sessionIds.length > 0
                  ? v.sessionIds.map((sid, si) => (
                      <span key={sid}>
                        {si > 0 && "、"}
                        <Link href={`/analytics/sessions/${sid}`} className="font-mono text-primary hover:underline">
                          {sid.slice(0, 8)}…
                        </Link>
                      </span>
                    ))
                  : "—"}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* 4. 会话列表 */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold">会话明细（{data.sessions.length}）</h2>
        {data.sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">暂无会话记录</p>
        ) : (
          <div className="max-h-72 space-y-1 overflow-y-auto rounded-2xl border border-border/80 bg-card p-2 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
            {data.sessions.map(s => (
              <Link
                key={s.id}
                href={`/analytics/sessions/${s.id}`}
                className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm hover:bg-accent/60 transition-colors"
              >
                <span className="truncate">{s.title || "（无标题）"}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{s.id.slice(0, 8)}…</span>
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-2xl border border-border/80 bg-card px-4 py-3.5 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted-foreground mt-0.5">{label}</div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground/80">{hint}</div>}
    </div>
  )
}
