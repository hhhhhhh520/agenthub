'use client'

import { useEffect, useState } from 'react'
import { Bell, Send, Save } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

type WebhookFormat = 'auto' | 'feishu' | 'dingtalk' | 'slack' | 'generic'
type WebhookEventType = 'completed' | 'failed' | 'paused_deadline' | 'budget_exceeded'

interface WebhookDisplayPayload {
  enabled: boolean
  configured: boolean
  envOverride: boolean
  urlMasked: string
  hasSecret: boolean
  secretMasked: string
  format: WebhookFormat
  detectedFormat: string
  events: WebhookEventType[]
}

const EVENT_OPTIONS: Array<{ id: WebhookEventType; label: string }> = [
  { id: 'completed', label: '任务全部完成 (done)' },
  { id: 'failed', label: '执行失败 / 验证阻塞' },
  { id: 'budget_exceeded', label: '预算熔断触发' },
  { id: 'paused_deadline', label: '达到时长上限待续跑' },
]

export function WebhookSettingsCard({ readOnly }: { readOnly: boolean }) {
  const [display, setDisplay] = useState<WebhookDisplayPayload | null>(null)
  const [url, setUrl] = useState('')
  const [secret, setSecret] = useState('')
  const [format, setFormat] = useState<WebhookFormat>('auto')
  const [events, setEvents] = useState<WebhookEventType[]>(['completed', 'failed', 'budget_exceeded', 'paused_deadline'])
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)

  const load = async () => {
    const res = await fetch('/api/team/webhook', { cache: 'no-store' })
    if (!res.ok) return
    const data = await res.json() as WebhookDisplayPayload
    setDisplay(data)
    setFormat(data.format || 'auto')
    setEvents(data.events || ['completed', 'failed', 'budget_exceeded', 'paused_deadline'])
    setEnabled(data.configured ? data.enabled : true)
  }

  useEffect(() => {
    void load()
  }, [])

  const toggleEvent = (ev: WebhookEventType) => {
    setEvents(prev => (prev.includes(ev) ? prev.filter(x => x !== ev) : [...prev, ev]))
  }

  const handleSave = async (opts?: { clearSecret?: boolean; clearUrl?: boolean }) => {
    if (readOnly) return
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        format,
        events,
        enabled: opts?.clearUrl ? false : enabled,
      }
      if (opts?.clearUrl) payload.url = ''
      else if (url.trim()) payload.url = url.trim()
      if (opts?.clearSecret) payload.clearSecret = true
      else if (secret.trim()) payload.secret = secret.trim()

      const res = await fetch('/api/team/webhook', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => ({})) as WebhookDisplayPayload & { message?: string; error?: string }
      if (!res.ok) throw new Error(json.message || json.error || '保存失败')
      setDisplay(json)
      setFormat(json.format || 'auto')
      if (Array.isArray(json.events)) setEvents(json.events)
      setEnabled(Boolean(json.enabled))
      setUrl('')
      setSecret('')
      toast.success(
        opts?.clearUrl
          ? '已清空 Webhook URL 并停用推送'
          : opts?.clearSecret
            ? '已清除已保存的签名密钥'
            : 'Webhook 通知配置已保存',
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存 Webhook 配置失败')
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (readOnly) return
    setTesting(true)
    try {
      const res = await fetch('/api/team/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(url.trim() ? { url: url.trim() } : {}),
          ...(secret.trim() ? { secret: secret.trim() } : {}),
          format,
        }),
      })
      const json = await res.json().catch(() => ({})) as { ok?: boolean; statusCode?: number; durationMs?: number; format?: string; error?: string; message?: string }
      if (!res.ok || !json.ok) {
        throw new Error(json.error || json.message || `测试失败 (HTTP ${res.status})`)
      }
      toast.success(`测试通知发送成功（${json.format} · HTTP ${json.statusCode} · ${json.durationMs}ms）`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '测试通知失败')
    } finally {
      setTesting(false)
    }
  }

  const lockedByEnv = Boolean(display?.envOverride)

  return (
    <section className="rounded-2xl border border-border/80 bg-card p-5 space-y-4 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-blue-600" />
            <h2 className="text-base font-semibold">完工 / 阻塞 / 预算熔断 Webhook 通知</h2>
          </div>
          <p className="text-xs text-muted-foreground">
            支持飞书、钉钉、Slack 与通用 JSON 群机器人；异步 8 秒超时投递，绝不阻塞主执行流程。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {display?.configured ? (
            <Badge variant="secondary" className="text-xs bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
              {display.enabled ? `已启用 · ${display.detectedFormat}` : '已暂停'}
            </Badge>
          ) : (
            <Badge variant="secondary" className="text-xs">未配置</Badge>
          )}
          {lockedByEnv && (
            <Badge variant="outline" className="text-xs">环境变量覆盖</Badge>
          )}
        </div>
      </div>

      {lockedByEnv && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          当前检测到环境变量 <code>AGENTHUB_WEBHOOK_URL</code>（{display?.urlMasked}），运行时以环境变量优先。
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 text-xs">
        <div className="space-y-1 sm:col-span-2">
          <label className="font-medium">
            Webhook URL
            {display?.urlMasked ? <span className="ml-2 font-normal text-muted-foreground">当前：{display.urlMasked}</span> : null}
          </label>
          <Input
            type="url"
            value={url}
            onChange={e => setUrl(e.target.value)}
            placeholder={display?.configured ? '留空保持已保存 URL，或输入新 URL 替换' : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'}
            className="h-8 text-xs font-mono"
            disabled={readOnly || lockedByEnv}
          />
        </div>

        <div className="space-y-1">
          <label className="font-medium">平台格式</label>
          <select
            value={format}
            onChange={e => setFormat(e.target.value as WebhookFormat)}
            className="h-8 w-full rounded-md border bg-background px-2 text-xs"
            disabled={readOnly || lockedByEnv}
          >
            <option value="auto">自动识别（飞书 / 钉钉 / Slack / 通用）</option>
            <option value="feishu">飞书 / Lark 机器人</option>
            <option value="dingtalk">钉钉机器人</option>
            <option value="slack">Slack Incoming Webhook</option>
            <option value="generic">通用 JSON Webhook</option>
          </select>
        </div>

        <div className="space-y-1">
          <label className="font-medium">
            签名密钥（可选）
            {display?.hasSecret ? <span className="ml-2 font-normal text-muted-foreground">已保存（{display.secretMasked}）</span> : null}
          </label>
          <Input
            type="password"
            value={secret}
            onChange={e => setSecret(e.target.value)}
            placeholder={display?.hasSecret ? '留空保留原密钥' : '飞书/钉钉加签密钥或 HMAC Secret'}
            className="h-8 text-xs"
            disabled={readOnly || lockedByEnv}
          />
        </div>
      </div>

      <div className="space-y-2 text-xs">
        <div className="font-medium">触发事件</div>
        <div className="flex flex-wrap gap-3">
          {EVENT_OPTIONS.map(opt => (
            <label key={opt.id} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={events.includes(opt.id)}
                onChange={() => toggleEvent(opt.id)}
                disabled={readOnly || lockedByEnv}
              />
              <span>{opt.label}</span>
            </label>
          ))}
        </div>
        <label className="inline-flex items-center gap-1.5 cursor-pointer pt-1 text-muted-foreground">
          <input
            type="checkbox"
            checked={enabled}
            onChange={e => setEnabled(e.target.checked)}
            disabled={readOnly || lockedByEnv}
          />
          <span>启用 Webhook 自动推送</span>
        </label>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          className="h-8 text-xs gap-1.5"
          onClick={() => void handleSave()}
          disabled={saving || readOnly || lockedByEnv}
        >
          <Save className="h-3.5 w-3.5" />
          {saving ? '保存中...' : '保存通知配置'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 text-xs gap-1.5"
          onClick={handleTest}
          disabled={testing || readOnly || (!url.trim() && !display?.configured)}
        >
          <Send className="h-3.5 w-3.5" />
          {testing ? '发送中...' : '发送测试通知'}
        </Button>
        {display?.hasSecret && !lockedByEnv && (
          <Button
            size="sm"
            variant="ghost"
            className="h-8 text-xs text-muted-foreground hover:text-destructive"
            onClick={() => void handleSave({ clearSecret: true })}
            disabled={saving || readOnly}
          >
            清除密钥
          </Button>
        )}
        {display?.configured && !lockedByEnv && (
          <Button
            size="sm"
            variant="ghost"
            className="h-8 text-xs text-muted-foreground hover:text-destructive"
            onClick={() => void handleSave({ clearUrl: true })}
            disabled={saving || readOnly}
          >
            清除 URL
          </Button>
        )}
      </div>
    </section>
  )
}
