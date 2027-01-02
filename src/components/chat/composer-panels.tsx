'use client'
import { Shield } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { formatToolCallSummary } from '@/lib/live-task-activity'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export interface SlashCommandItem {
  name: string
  description: string
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  { name: '/permission auto', description: '切换到自动模式，减少打扰' },
  { name: '/permission default', description: '切换到默认模式，需要确认' },
]

export function filterSlashCommands(input: string): SlashCommandItem[] {
  const q = input.trim().toLowerCase()
  return SLASH_COMMANDS.filter(cmd => cmd.name.toLowerCase().startsWith(q))
}

export interface MentionOption {
  name: string
  isAll?: boolean
}

export function buildMentionOptions(agentNames: string[], query: string): MentionOption[] {
  const q = query.trim().toLowerCase()
  const options: MentionOption[] = []
  if (!q || '所有人'.includes(q) || 'all'.includes(q)) {
    options.push({ name: '所有人', isAll: true })
  }
  for (const name of agentNames) {
    if (name.toLowerCase().includes(q)) {
      options.push({ name })
    }
  }
  return options
}

export interface PendingPermissionItem {
  requestId: string
  toolName: string
  toolInput?: Record<string, unknown>
}

export function PendingPermissionsBar({
  pendingPermissions,
  onRespond,
}: {
  pendingPermissions: PendingPermissionItem[]
  onRespond: (requestId: string, decision: 'allow' | 'deny') => void
}) {
  if (pendingPermissions.length === 0) return null
  return (
    <>
      {pendingPermissions.map(p => {
        const formatted = formatToolCallSummary(p.toolName, p.toolInput, 80)
        const argPreview = formatted.startsWith(`${p.toolName} · `)
          ? formatted.slice(p.toolName.length + 3)
          : ''
        return (
          <div
            key={p.requestId}
            className="border-t border-amber-200/80 dark:border-amber-900/60 px-4 py-2 text-sm bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2"
          >
            <span className="flex items-center gap-1.5 min-w-0">
              <Shield className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="truncate">
                智能体请求使用 <strong>{p.toolName}</strong>
                {argPreview && (
                  <code className="ml-1.5 text-xs bg-amber-100/90 dark:bg-amber-900/50 px-1.5 py-0.5 rounded">
                    {argPreview}
                  </code>
                )}
              </span>
            </span>
            <div className="flex gap-2 shrink-0">
              <Button size="xs" variant="destructive" onClick={() => onRespond(p.requestId, 'deny')}>拒绝</Button>
              <Button size="xs" onClick={() => onRespond(p.requestId, 'allow')}>允许一次</Button>
            </div>
          </div>
        )
      })}
    </>
  )
}

export function SlashCommandMenu({
  input,
  activeIndex = 0,
  onSelect,
}: {
  input: string
  activeIndex?: number
  onSelect: (command: string) => void
}) {
  const matched = filterSlashCommands(input)
  if (matched.length === 0) return null
  return (
    <div
      role="listbox"
      aria-label="快捷命令"
      className="mb-2 bg-card border border-border rounded-xl shadow-lg max-h-48 overflow-y-auto p-1"
    >
      {matched.map((cmd, idx) => (
        <button
          key={cmd.name}
          type="button"
          role="option"
          aria-selected={idx === activeIndex}
          className={`w-full px-3 py-2 text-left rounded-lg flex items-center gap-2 transition-colors ${
            idx === activeIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'
          }`}
          onMouseDown={(e) => { e.preventDefault(); onSelect(cmd.name) }}
        >
          <span className="font-mono text-sm text-primary">{cmd.name}</span>
          <span className="text-xs text-muted-foreground">{cmd.description}</span>
        </button>
      ))}
    </div>
  )
}

export function MentionPickerMenu({
  agentNames,
  mentionQuery,
  agentColorMap,
  activeIndex = 0,
  onSelect,
}: {
  agentNames: string[]
  mentionQuery: string
  agentColorMap: Record<string, string>
  activeIndex?: number
  onSelect: (name: string) => void
}) {
  const options = buildMentionOptions(agentNames, mentionQuery)
  return (
    <div
      role="listbox"
      aria-label="提及智能体"
      className="mb-2 bg-card border border-border rounded-xl shadow-lg max-h-48 overflow-y-auto p-1"
    >
      {options.map((opt, idx) => (
        <button
          key={opt.name}
          type="button"
          role="option"
          aria-selected={idx === activeIndex}
          className={`w-full px-3 py-2 text-left rounded-lg flex items-center gap-2 transition-colors ${
            idx === activeIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'
          }`}
          onMouseDown={(e) => { e.preventDefault(); onSelect(opt.name) }}
        >
          {opt.isAll ? (
            <>
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary">
                全
              </span>
              <span className="text-sm font-medium">所有人</span>
              <span className="text-xs text-muted-foreground">让所有智能体参与讨论</span>
            </>
          ) : (
            <>
              <Avatar className="h-5 w-5">
                <AvatarFallback
                  className="text-xs text-white"
                  style={{ backgroundColor: agentColorMap[opt.name] || '#6b7280' }}
                >
                  {opt.name.charAt(0)}
                </AvatarFallback>
              </Avatar>
              <span className="text-sm font-medium">{opt.name}</span>
            </>
          )}
        </button>
      ))}
      {options.length === 0 && (
        <div className="px-3 py-2 text-sm text-muted-foreground">没有匹配的智能体</div>
      )}
    </div>
  )
}

export function TaskRecoveryDialog({
  open,
  recoveredCount,
  onOpenChange,
  onContinue,
}: {
  open: boolean
  recoveredCount: number
  onOpenChange: (open: boolean) => void
  onContinue: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>发现未完成的任务</DialogTitle>
          <DialogDescription>
            上次有 {recoveredCount} 个任务未完成，已自动恢复为待执行状态。是否继续执行？
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>跳过</Button>
          <Button onClick={onContinue}>继续执行</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
