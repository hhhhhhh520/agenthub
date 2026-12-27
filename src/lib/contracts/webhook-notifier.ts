/**
 * Completion / failure / budget-circuit-breaker Webhook payload & signing
 * helpers (pure L0 contract, zero DB/subprocess).
 *
 * Supports Feishu/Lark, DingTalk, Slack, and generic JSON webhooks with
 * platform-native HMAC signing and SSRF URL guards.
 */
import { createHmac } from 'node:crypto'

export type WebhookFormat = 'auto' | 'feishu' | 'dingtalk' | 'slack' | 'generic'
export type ResolvedWebhookFormat = Exclude<WebhookFormat, 'auto'>
export type WebhookEventType = 'completed' | 'failed' | 'paused_deadline' | 'budget_exceeded' | 'test'

export const DEFAULT_WEBHOOK_EVENTS: WebhookEventType[] = [
  'completed',
  'failed',
  'budget_exceeded',
  'paused_deadline',
]

export interface WebhookConfig {
  url: string
  secret?: string
  format: WebhookFormat
  events: WebhookEventType[]
  enabled: boolean
}

export interface WebhookNotificationPayload {
  event: WebhookEventType
  sessionId: string
  sessionTitle: string
  summary: string
  completedCount?: number
  totalCount?: number
  totalTokens?: number
  totalDurationMs?: number
  errorDetail?: string
  timestamp?: string
}

export interface BuiltWebhookRequest {
  url: string
  format: ResolvedWebhookFormat
  headers: Record<string, string>
  body: string
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata.goog'])

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 0) return true
  return false
}

/** Validate Webhook URL against SSRF / unsupported protocols. */
export function assertSafeWebhookUrl(
  rawUrl: string,
  opts: { allowPrivateHttp?: boolean } = {},
): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('Webhook URL 不能为空')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Webhook URL 格式不合法')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL 禁止内嵌用户名或密码')
  }
  const host = parsed.hostname.toLowerCase()
  if (METADATA_HOSTS.has(host)) {
    throw new Error('Webhook URL 禁止指向云元数据地址')
  }
  if (parsed.protocol === 'https:') {
    return parsed
  }
  if (parsed.protocol === 'http:') {
    if (LOOPBACK_HOSTS.has(host)) return parsed
    if (opts.allowPrivateHttp && isPrivateIpv4(host)) return parsed
    throw new Error('HTTP Webhook 仅允许本机回环地址（生产群机器人请使用 https://）')
  }
  throw new Error(`不支持的 Webhook 协议：${parsed.protocol}`)
}

export function detectWebhookFormat(url: string, configured: WebhookFormat = 'auto'): ResolvedWebhookFormat {
  if (configured !== 'auto') return configured
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host.includes('feishu.cn') || host.includes('larksuite.com')) return 'feishu'
    if (host.includes('dingtalk.com')) return 'dingtalk'
    if (host.includes('hooks.slack.com')) return 'slack'
  } catch {
    // Fallback to generic
  }
  return 'generic'
}

function eventLabel(event: WebhookEventType): string {
  switch (event) {
    case 'completed': return '✅ 任务全部完成'
    case 'failed': return '❌ 执行失败 / 验证阻塞'
    case 'budget_exceeded': return '🛑 会话预算熔断'
    case 'paused_deadline': return '⏳ 达到执行时长上限（可断点续跑）'
    case 'test': return '🔔 AgentHub 测试通知'
  }
}

function formatDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  return `${min}m${sec % 60}s`
}

function formatLines(payload: WebhookNotificationPayload): string[] {
  const lines = [
    `${eventLabel(payload.event)} — ${payload.sessionTitle || payload.sessionId}`,
    payload.summary,
  ]
  if (typeof payload.completedCount === 'number' && typeof payload.totalCount === 'number') {
    lines.push(`任务进度：${payload.completedCount}/${payload.totalCount}`)
  }
  if (payload.totalDurationMs || payload.totalTokens) {
    const bits: string[] = []
    if (payload.totalDurationMs) bits.push(`耗时 ${formatDuration(payload.totalDurationMs)}`)
    if (payload.totalTokens) bits.push(`Tokens ${payload.totalTokens.toLocaleString('en-US')}`)
    lines.push(`运行统计：${bits.join(' · ')}`)
  }
  if (payload.errorDetail) {
    lines.push(`详情：${payload.errorDetail.slice(0, 300)}`)
  }
  lines.push(`会话 ID：${payload.sessionId}`)
  return lines
}

export function buildWebhookRequest(
  config: Pick<WebhookConfig, 'url' | 'secret' | 'format'>,
  payload: WebhookNotificationPayload,
  nowMs = Date.now(),
): BuiltWebhookRequest {
  const format = detectWebhookFormat(config.url, config.format)
  const secret = config.secret?.trim() || ''
  const timestampIso = payload.timestamp || new Date(nowMs).toISOString()
  const lines = formatLines(payload)
  const text = lines.join('\n')
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' }
  let url = config.url.trim()
  let bodyObj: Record<string, unknown>

  if (format === 'feishu') {
    bodyObj = {
      msg_type: 'text',
      content: { text },
    }
    if (secret) {
      const tsSec = String(Math.floor(nowMs / 1000))
      const sign = createHmac('sha256', `${tsSec}\n${secret}`).digest('base64')
      bodyObj.timestamp = tsSec
      bodyObj.sign = sign
    }
  } else if (format === 'dingtalk') {
    bodyObj = {
      msgtype: 'markdown',
      markdown: {
        title: `${eventLabel(payload.event)} - ${payload.sessionTitle || payload.sessionId}`,
        text: `### ${eventLabel(payload.event)}\n\n${lines.slice(1).map(l => `- ${l}`).join('\n')}`,
      },
    }
    if (secret) {
      const tsMs = String(nowMs)
      const sign = createHmac('sha256', secret).update(`${tsMs}\n${secret}`).digest('base64')
      const parsed = new URL(url)
      parsed.searchParams.set('timestamp', tsMs)
      parsed.searchParams.set('sign', sign)
      url = parsed.toString()
    }
  } else if (format === 'slack') {
    bodyObj = {
      text,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `*${eventLabel(payload.event)}* — ${payload.sessionTitle || payload.sessionId}\n${lines.slice(1).join('\n')}` },
        },
      ],
    }
  } else {
    bodyObj = {
      source: 'agenthub',
      event: payload.event,
      title: eventLabel(payload.event),
      sessionId: payload.sessionId,
      sessionTitle: payload.sessionTitle,
      summary: payload.summary,
      completedCount: payload.completedCount,
      totalCount: payload.totalCount,
      totalTokens: payload.totalTokens,
      totalDurationMs: payload.totalDurationMs,
      errorDetail: payload.errorDetail,
      timestamp: timestampIso,
    }
  }

  const body = JSON.stringify(bodyObj)
  if (secret && (format === 'generic' || format === 'slack')) {
    const digest = createHmac('sha256', secret).update(body).digest('hex')
    headers['X-AgentHub-Signature-256'] = `sha256=${digest}`
  }

  return { url, format, headers, body }
}

export function maskWebhookUrl(rawUrl: string): string {
  if (!rawUrl.trim()) return ''
  try {
    const parsed = new URL(rawUrl.trim())
    const pathParts = parsed.pathname.split('/').filter(Boolean)
    const maskedPath = pathParts.length > 0
      ? `/${pathParts.slice(0, -1).join('/')}${pathParts.length > 1 ? '/' : ''}${pathParts[pathParts.length - 1].slice(0, 4)}***`
      : ''
    return `${parsed.origin}${maskedPath}`
  } catch {
    return '***'
  }
}
