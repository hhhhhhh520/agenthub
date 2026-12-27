'use client'
import { Shield } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

const COMMANDS = [
  { name: '/permission auto', description: '切换到自动模式，减少打扰' },
  { name: '/permission default', description: '切换到默认模式，需要确认' },
]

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
      {pendingPermissions.map(p => (
        <div key={p.requestId} className="border-t px-3 py-2 text-sm bg-amber-50 text-amber-800 flex items-center justify-between">
          <span className="flex items-center gap-1">
            <Shield className="w-4 h-4" />
            智能体请求使用 <strong>{p.toolName}</strong>
            {p.toolName === 'Bash' && !!p.toolInput?.command && (
              <code className="ml-1 text-xs bg-amber-100 px-1 rounded">
                {String(p.toolInput.command).slice(0, 80)}
              </code>
            )}
            {p.toolName === 'Write' && !!p.toolInput?.file_path && (
              <code className="ml-1 text-xs bg-amber-100 px-1 rounded">
                {String(p.toolInput.file_path)}
              </code>
            )}
          </span>
          <div className="flex gap-2">
            <Button size="xs" variant="destructive" onClick={() => onRespond(p.requestId, 'deny')}>拒绝</Button>
            <Button size="xs" onClick={() => onRespond(p.requestId, 'allow')}>允许一次</Button>
          </div>
        </div>
      ))}
    </>
  )
}

export function SlashCommandMenu({
  input,
  onSelect,
}: {
  input: string
  onSelect: (command: string) => void
}) {
  return (
    <div className="mb-2 bg-white dark:bg-gray-800 border dark:border-gray-700 rounded-lg shadow-lg max-h-48 overflow-y-auto">
      {COMMANDS
        .filter(cmd => cmd.name.startsWith(input))
        .map(cmd => (
          <button
            key={cmd.name}
            className="w-full px-3 py-2 text-left hover:bg-gray-100 flex items-center gap-2"
            onClick={() => onSelect(cmd.name)}
          >
            <span className="font-mono text-sm text-blue-600">{cmd.name}</span>
            <span className="text-xs text-gray-500">{cmd.description}</span>
          </button>
        ))}
    </div>
  )
}

export function MentionPickerMenu({
  agentNames,
  mentionQuery,
  agentColorMap,
  onSelect,
}: {
  agentNames: string[]
  mentionQuery: string
  agentColorMap: Record<string, string>
  onSelect: (name: string) => void
}) {
  const matched = agentNames.filter(name => name.toLowerCase().includes(mentionQuery.toLowerCase()))
  return (
    <div className="mb-2 bg-white dark:bg-gray-800 border dark:border-gray-700 rounded-lg shadow-lg max-h-48 overflow-y-auto">
      <button
        className="w-full px-3 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
        onClick={() => onSelect('所有人')}
      >
        <span className="text-lg">👥</span>
        <span className="text-sm font-medium">所有人</span>
        <span className="text-xs text-gray-500">让所有智能体参与讨论</span>
      </button>
      {matched.map(name => (
        <button
          key={name}
          className="w-full px-3 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center gap-2"
          onClick={() => onSelect(name)}
        >
          <Avatar className="h-5 w-5">
            <AvatarFallback
              className="text-xs text-white"
              style={{ backgroundColor: agentColorMap[name] || '#6b7280' }}
            >
              {name.charAt(0)}
            </AvatarFallback>
          </Avatar>
          <span className="text-sm font-medium">{name}</span>
        </button>
      ))}
      {matched.length === 0 && (
        <div className="px-3 py-2 text-sm text-gray-400">没有匹配的智能体</div>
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
