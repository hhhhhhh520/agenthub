'use client'

import { useEffect, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'

interface RecentDir {
  id: string
  path: string
}

export interface SessionProjectDirDialogProps {
  open: boolean
  sessionId: string | null
  currentDir: string
  onOpenChange: (open: boolean) => void
  onSaved: (nextDir: string) => void
}

export function SessionProjectDirDialog({
  open,
  sessionId,
  currentDir,
  onOpenChange,
  onSaved,
}: SessionProjectDirDialogProps) {
  const [value, setValue] = useState(currentDir)
  const [recentDirs, setRecentDirs] = useState<RecentDir[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setValue(currentDir)
    setError('')
    fetch('/api/recent-dirs')
      .then(r => (r.ok ? r.json() : []))
      .then((data: unknown) => {
        if (Array.isArray(data)) setRecentDirs(data as RecentDir[])
      })
      .catch(() => {})
  }, [open, currentDir])

  const handleSave = async () => {
    if (!sessionId || saving) return
    setSaving(true)
    setError('')
    try {
      const trimmed = value.trim()
      const res = await fetch(`/api/sessions/${sessionId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectDir: trimmed }),
      })
      const data = await res.json().catch(() => ({})) as { error?: string; message?: string; projectDir?: string }
      if (!res.ok) {
        setError(data.message || data.error || `更新失败 (${res.status})`)
        return
      }
      const nextDir = typeof data.projectDir === 'string' ? data.projectDir : trimmed
      onSaved(nextDir)
      window.dispatchEvent(new Event('agenthub:sessions-changed'))
      toast.success(nextDir ? '项目目录已更新' : '已切换为默认工作目录')
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新项目目录失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <FolderOpen className="h-4 w-4 text-primary" />
              修改项目目录
            </span>
          </DialogTitle>
          <DialogDescription>
            留空将使用应用默认工作目录；已进入 U14 隔离执行且产生工作区的会话会锁定目录，如需换项目请新建会话。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <input
            type="text"
            value={value}
            onChange={e => setValue(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleSave() }}
            placeholder="例如：D:\projects\my-app"
            autoFocus
            className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-2 focus:ring-primary/20"
          />

          {recentDirs.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">最近使用</p>
              <div className="flex flex-wrap gap-1.5">
                {recentDirs.slice(0, 6).map(dir => (
                  <button
                    key={dir.id}
                    type="button"
                    onClick={() => setValue(dir.path)}
                    title={dir.path}
                    className={`max-w-[220px] truncate rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                      value.trim() === dir.path
                        ? 'border-primary/50 bg-primary/10 text-primary'
                        : 'border-border bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground'
                    }`}
                  >
                    {dir.path}
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && (
            <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            取消
          </Button>
          <Button onClick={() => { void handleSave() }} disabled={saving}>
            {saving ? '保存中...' : '保存目录'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
