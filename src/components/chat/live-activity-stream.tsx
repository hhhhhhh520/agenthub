'use client'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { getAgentStyle } from '@/lib/agent-colors'
import { formatToolCallSummary } from '@/lib/live-task-activity'

export interface LiveToolCallItem {
  id: string
  agentId?: string
  toolName: string
  status: 'running' | 'done' | string
  toolInput?: Record<string, unknown>
  toolResult?: string
}

export function LiveActivityStream({
  thinking,
  toolCalls,
  streaming,
  agentColorMap,
  labelByKey,
}: {
  thinking: Record<string, string>
  toolCalls: LiveToolCallItem[]
  streaming: Record<string, string>
  agentColorMap: Record<string, string>
  labelByKey?: Readonly<Record<string, string>>
}) {
  const resolveLabel = (key: string) => labelByKey?.[key] || key

  return (
    <>
      {Object.entries(thinking).map(([agentId, text]) => {
        if (!text) return null
        const label = resolveLabel(agentId)
        const style = getAgentStyle(label, agentColorMap[label] || agentColorMap[agentId])
        return (
          <div key={`thinking-${agentId}`} className="flex gap-2.5 max-w-[92%] sm:max-w-[86%]">
            <Avatar size="sm">
              <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
            </Avatar>
            <div className="rounded-2xl p-3 bg-muted/50 border border-border/80">
              <div className="text-xs font-medium mb-1 text-muted-foreground">💭 {label} 思考中…</div>
              <div className="text-sm text-muted-foreground italic whitespace-pre-wrap">{text}</div>
            </div>
          </div>
        )
      })}
      {toolCalls.map(tc => {
        const ownerLabel = tc.agentId ? resolveLabel(tc.agentId) : ''
        const summary = formatToolCallSummary(tc.toolName, tc.toolInput, 72)
        return (
          <div key={tc.id} className="flex gap-2 max-w-[92%] sm:max-w-[86%] ml-8">
            <div className={`rounded-xl px-3 py-2 text-xs font-mono border ${
              tc.status === 'running'
                ? 'bg-primary/8 border-primary/30 text-foreground'
                : 'bg-card border-border/80 text-card-foreground'
            }`}>
              <div className="flex items-center gap-1.5 mb-1">
                {tc.status === 'running' ? (
                  <span className="h-2 w-2 rounded-full bg-primary animate-pulse shrink-0" />
                ) : (
                  <span className="text-emerald-600 dark:text-emerald-400 shrink-0">✓</span>
                )}
                {ownerLabel && <span className="font-sans text-muted-foreground">[{ownerLabel}]</span>}
                <span className="font-semibold break-all">{summary}</span>
              </div>
              {tc.toolResult && (
                <div className="mt-1 pt-1 border-t border-border/60">
                  <pre className="text-xs overflow-x-auto max-w-md max-h-32 overflow-y-auto text-muted-foreground">{tc.toolResult}</pre>
                </div>
              )}
            </div>
          </div>
        )
      })}
      {Object.entries(streaming).map(([agentId, text]) => {
        const label = resolveLabel(agentId)
        const style = getAgentStyle(label, agentColorMap[label] || agentColorMap[agentId])
        return (
          <div key={agentId} className="flex gap-2.5 max-w-[92%] sm:max-w-[86%]">
            <Avatar size="sm">
              <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
            </Avatar>
            <div className={`rounded-2xl p-3.5 ${style.bg}`}>
              <div className="text-xs font-medium mb-1 text-muted-foreground">{label}</div>
              <div className="text-sm whitespace-pre-wrap">{text}<span className="animate-pulse">|</span></div>
            </div>
          </div>
        )
      })}
    </>
  )
}
