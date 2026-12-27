'use client'

import { Compass, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'

export interface SteerNoteItem {
  id: string
  content: string
  createdAt: string
  status: 'pending' | 'applied' | 'dismissed'
  targetTaskId?: string
  appliedAt?: string
}

export function SteerQueueBar({
  notes,
  running,
  onDismiss,
}: {
  notes: SteerNoteItem[]
  running: boolean
  onDismiss: (noteId: string) => void
}) {
  const visible = notes.filter(n => n.status === 'pending' || (running && n.status === 'applied'))
  if (visible.length === 0) return null

  const pendingCount = visible.filter(n => n.status === 'pending').length

  return (
    <div className="border-t border-amber-200/80 bg-amber-50/70 px-3 py-2 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-amber-900 dark:text-amber-200">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Compass className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
          运行中插话纠偏
          {pendingCount > 0 && (
            <Badge variant="secondary" className="text-xs px-1.5 py-0 bg-amber-200/80 text-amber-900 dark:bg-amber-900/70 dark:text-amber-100">
              待生效 {pendingCount}
            </Badge>
          )}
        </span>
        <span className="text-xs text-amber-800/80 dark:text-amber-300/80">
          将于下批任务或纠偏重试注入
        </span>
      </div>
      <div className="space-y-1 max-h-24 overflow-y-auto">
        {visible.map(note => (
          <div
            key={note.id}
            className="flex items-center gap-2 rounded border border-amber-200/80 bg-white/80 px-2 py-1 dark:border-amber-900/50 dark:bg-gray-900/70"
          >
            <Badge
              variant="secondary"
              className={`text-xs px-1.5 py-0 shrink-0 ${
                note.status === 'pending'
                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                  : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
              }`}
            >
              {note.status === 'pending' ? '待生效' : '已注入'}
            </Badge>
            <span className="flex-1 truncate text-foreground" title={note.content}>
              {note.content}
            </span>
            <button
              type="button"
              onClick={() => onDismiss(note.id)}
              title="撤回此条插话（不再注入后续批次）"
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
