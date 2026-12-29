"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { ArrowLeft, ArrowUpRight } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { STATE_LABELS, VIOLATION_LABELS } from "@/lib/process-labels"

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
interface TimelineEntry {
  ts?: string
  decisionPoint?: string
  llmProposal?: { action?: string; target?: string | null; targets?: string[] | null; reason?: string }
  corrections?: Array<{ from?: string; to?: string; reason?: string }>
  actualTransition?: { from?: string; to?: string; action?: string; applied?: boolean; escalated?: boolean; casRejected?: boolean }
}

function safeText(v: unknown): string {
  return typeof v === "string" ? v : ""
}
interface SessionProcessData {
  sessionId: string
  entries: TimelineEntry[]
  conformance: Conformance
}

function stateLabel(s?: string) {
  if (typeof s !== "string") return "?"
  return STATE_LABELS[s] ?? s
}

function violationBadge(kind: string) {
  const vc = VIOLATION_LABELS[kind] ?? { text: kind, color: "bg-muted text-muted-foreground" }
  return <Badge className={vc.color}>{vc.text}</Badge>
}

function outcomeBadge(e: TimelineEntry, violation?: ConformanceViolation) {
  if (e.actualTransition?.casRejected === true) {
    return <Badge className="bg-muted text-muted-foreground">并发冲突跳过</Badge>
  }
  if (violation) return violationBadge(violation.kind)
  if (e.actualTransition?.escalated === true) {
    return <Badge className="bg-amber-500/15 text-amber-800 dark:text-amber-300">越界已拦截</Badge>
  }
  if (e.actualTransition?.applied === true) {
    return <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">已切换</Badge>
  }
  return <Badge className="bg-muted text-muted-foreground">未生效</Badge>
}

export default function SessionTracePage({ params }: { params: Promise<{ id: string }> }) {
  const [id, setId] = useState<string | null>(null)
  const [data, setData] = useState<SessionProcessData | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    params.then(p => setId(p.id))
  }, [params])

  useEffect(() => {
    if (!id) return
    fetch(`/api/sessions/${id}/process`, { cache: "no-store" })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: SessionProcessData) => setData(d))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [id])

  if (error) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full">
        <h1 className="text-2xl font-semibold tracking-tight">会话阶段诊断</h1>
        <p className="mt-4 text-sm text-destructive">加载失败：{error}</p>
      </div>
    )
  }
  if (!data) {
    return (
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full">
        <h1 className="text-2xl font-semibold tracking-tight">会话阶段诊断</h1>
        <p className="mt-4 text-sm text-muted-foreground">加载中...</p>
      </div>
    )
  }

  const { entries, conformance } = data
  const violationByIndex = new Map(conformance.violations.map(v => [v.index, v]))
  const ratioPct = (conformance.ratio * 100).toFixed(1)

  return (
    <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href="/analytics/diagnostics"
            className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            状态机诊断
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">会话阶段诊断</h1>
          <code className="text-xs text-muted-foreground">{data.sessionId.slice(0, 8)}…</code>
        </div>
        <Link
          href={`/chat?session=${encodeURIComponent(data.sessionId)}`}
          className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-card px-3 py-1.5 text-xs font-medium text-primary hover:bg-accent transition-colors"
        >
          打开会话
          <ArrowUpRight className="h-3.5 w-3.5" />
        </Link>
      </header>

      <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <Stat label="合规率" value={`${ratioPct}%`} hint={`${conformance.conforming}/${conformance.total}`} />
        <Stat label="越界拦截" value={String(conformance.escalateCount)} />
        <Stat label="规则纠正" value={String(conformance.correctionCount)} />
        <Stat label="并发跳过" value={String(conformance.casRejectCount)} />
        <Stat label="切换总数" value={String(conformance.total)} />
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">流转记录（{entries.length} 条）</h2>
        {entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">该会话暂无阶段切换记录。</p>
        ) : (
          <ol className="space-y-3">
            {entries.map((e, i) => {
              if (!e || typeof e !== "object") {
                return (
                  <li key={i} className="rounded-2xl border border-dashed border-border bg-card p-3.5">
                    <span className="font-mono text-xs text-muted-foreground">#{i + 1}</span>
                    <Badge className="ml-2 bg-muted text-muted-foreground">异常记录</Badge>
                  </li>
                )
              }
              const violation = violationByIndex.get(i)
              const at = e.actualTransition
              const corrections = Array.isArray(e.corrections) ? e.corrections : []
              const dp = safeText(e.decisionPoint)
              const proposal = e.llmProposal && typeof e.llmProposal === "object" ? e.llmProposal : {}
              const targets = Array.isArray(proposal.targets) ? proposal.targets.filter(t => typeof t === "string") : []
              return (
                <li key={i} className="rounded-2xl border border-border/80 bg-card p-4 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">#{i + 1}</span>
                    {safeText(e.ts) && <span className="font-mono text-xs text-muted-foreground">{safeText(e.ts)}</span>}
                    {dp && (
                      <Badge className={dp === "handleOrchestratorDecision" || dp === "explicit-intent-direct" ? "bg-primary/12 text-primary" : dp === "decision-fallback" ? "bg-amber-500/15 text-amber-800 dark:text-amber-300" : "bg-muted text-muted-foreground"}>
                        {dp === "handleOrchestratorDecision" ? "模型决策" : dp === "explicit-intent-direct" ? "快捷直通" : dp === "transitionPhase" ? "系统推进" : dp === "decision-fallback" ? "异常回退" : dp}
                      </Badge>
                    )}
                    {outcomeBadge(e, violation)}
                  </div>
                  <div className="mt-2 text-sm">
                    <span className="text-muted-foreground">意图：</span>
                    <span className="font-mono">{safeText(proposal.action) || "?"}</span>
                    {safeText(proposal.target) && <span className="text-muted-foreground"> → {safeText(proposal.target)}</span>}
                    {targets.length > 0 && <span className="text-muted-foreground"> → {targets.join("、")}</span>}
                    {safeText(proposal.reason) && <span className="ml-2 text-muted-foreground">（{safeText(proposal.reason)}）</span>}
                  </div>
                  {corrections.length > 0 && (
                    <div className="mt-1 text-sm">
                      <span className="text-primary">规则修正：</span>
                      {corrections.map((c, ci) => {
                        const cr = c && typeof c === "object" ? c : {}
                        return (
                          <span key={ci} className="ml-2 text-primary">
                            {stateLabel(cr.from)} → {stateLabel(cr.to)}
                            {safeText(cr.reason) ? `（${safeText(cr.reason)}）` : ""}
                          </span>
                        )
                      })}
                    </div>
                  )}
                  <div className="mt-1 text-sm">
                    <span className="text-muted-foreground">结果：</span>
                    <span className="font-mono">
                      {stateLabel(at?.from)} {at?.applied ? "→" : "⇢"} {stateLabel(at?.to)}
                    </span>
                    {at?.applied === false && !at?.escalated && at?.casRejected !== true && (
                      <span className="ml-2 text-xs text-muted-foreground">（未写入状态）</span>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>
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
