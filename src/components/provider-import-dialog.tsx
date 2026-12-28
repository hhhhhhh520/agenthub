'use client'
import { useState, useEffect } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { toast } from 'sonner'

interface Provider {
  name: string
  displayName: string
  baseUrl: string
  model: string
  apiKey: string
  agentType: string
  source: string
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImport: (config: { provider: string; agentId?: string; agentType?: string }) => void | Promise<void>
  agentId?: string
}

export function ProviderImportDialog({ open, onOpenChange, onImport, agentId }: Props) {
  const [providers, setProviders] = useState<Provider[]>([])
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    if (!open) return
    setLoading(true)
    fetch('/api/providers')
      .then(r => (r.ok ? r.json() : []))
      .then(data => {
        if (Array.isArray(data)) {
          setProviders(data.filter((p: Provider) => Boolean(p.apiKey && p.apiKey.trim())))
        }
      })
      .catch((err) => { console.error(err); toast.error('加载服务商列表失败') })
      .finally(() => setLoading(false))
  }, [open])

  const handleSelect = async (provider: Provider) => {
    if (importing) return
    setImporting(true)
    try {
      await onImport({ provider: provider.name, agentId, agentType: provider.agentType })
      toast.success(`已导入 ${provider.displayName}`)
      onOpenChange(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入失败')
    } finally {
      setImporting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>导入服务商配置</DialogTitle>
        </DialogHeader>

        {loading ? (
          <div className="text-center py-8 text-gray-400">加载中...</div>
        ) : providers.length === 0 ? (
          <div className="text-center py-8 text-gray-400">
            未找到已配置的服务商。请先在 CC-Switch 中配置。
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground mb-3">从已配置的服务商中选择（来源：CC-Switch）：</p>
            <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-900/60 rounded-xl px-3 py-2 mb-3">
              💡 同名不同配置的 Provider 仅显示一个（按 URL 去重）。如需切换其他配置，请在 CC-Switch 中将其设为“当前使用”后重新导入。
            </p>
            {providers.map(p => (
              <div
                key={p.name}
                className={`p-3 border border-border rounded-xl cursor-pointer bg-card hover:bg-accent/60 transition-colors ${importing ? 'pointer-events-none opacity-60' : ''}`}
                onClick={() => handleSelect(p)}
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium">{p.displayName}</span>
                  <Badge variant="outline" className="text-xs">{p.source}</Badge>
                </div>
                <div className="text-xs text-muted-foreground mt-1 space-y-0.5">
                  <div>Base URL: {p.baseUrl}</div>
                  <div>Model: {p.model}</div>
                  <div>API Key: {p.apiKey}</div>
                </div>
              </div>
            ))}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={importing}>取消</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
