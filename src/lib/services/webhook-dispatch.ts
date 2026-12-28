/**
 * Webhook settings persistence (AppConfig + env overrides) and non-blocking
 * execution outcome dispatcher.
 */
import { prisma } from '@/lib/db'
import { maskApiKey } from '@/lib/utils'
import {
  assertSafeWebhookUrl,
  buildWebhookRequest,
  DEFAULT_WEBHOOK_EVENTS,
  detectWebhookFormat,
  maskWebhookUrl,
  type ResolvedWebhookFormat,
  type WebhookConfig,
  type WebhookEventType,
  type WebhookFormat,
  type WebhookNotificationPayload,
} from '@/lib/contracts/webhook-notifier'
import { readSessionLedger, summarizeSessionLedger } from '@/lib/contracts/run-ledger'

const CONFIG_KEYS = {
  url: 'team_webhook_url',
  secret: 'team_webhook_secret',
  format: 'team_webhook_format',
  events: 'team_webhook_events',
  enabled: 'team_webhook_enabled',
} as const

const VALID_FORMATS = new Set<WebhookFormat>(['auto', 'feishu', 'dingtalk', 'slack', 'generic'])
const VALID_EVENTS = new Set<WebhookEventType>(['completed', 'failed', 'paused_deadline', 'budget_exceeded', 'test'])
const WEBHOOK_TIMEOUT_MS = 8_000

async function readAppConfigMap(keys: readonly string[]): Promise<Record<string, string>> {
  try {
    const rows = await prisma.$queryRaw<Array<{ key: string; value: string }>>`
      SELECT key, value FROM AppConfig WHERE key IN (
        'team_webhook_url', 'team_webhook_secret', 'team_webhook_format',
        'team_webhook_events', 'team_webhook_enabled'
      )
    `
    const map: Record<string, string> = {}
    for (const row of rows) {
      if (keys.includes(row.key)) map[row.key] = row.value
    }
    return map
  } catch {
    return {}
  }
}

function parseEventsList(raw: string | undefined): WebhookEventType[] {
  if (!raw || !raw.trim()) return [...DEFAULT_WEBHOOK_EVENTS]
  const items = raw
    .split(/[,\s]+/)
    .map(s => s.trim())
    .filter((s): s is WebhookEventType => VALID_EVENTS.has(s as WebhookEventType))
  return items.length > 0 ? [...new Set(items)] : [...DEFAULT_WEBHOOK_EVENTS]
}

export async function loadEffectiveWebhookConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WebhookConfig & { envOverride: boolean }> {
  const envUrl = (env.AGENTHUB_WEBHOOK_URL || '').trim()
  if (envUrl) {
    const fmt = (env.AGENTHUB_WEBHOOK_FORMAT || 'auto').trim() as WebhookFormat
    return {
      url: envUrl,
      secret: (env.AGENTHUB_WEBHOOK_SECRET || '').trim() || undefined,
      format: VALID_FORMATS.has(fmt) ? fmt : 'auto',
      events: parseEventsList(env.AGENTHUB_WEBHOOK_EVENTS),
      enabled: true,
      envOverride: true,
    }
  }

  const stored = await readAppConfigMap(Object.values(CONFIG_KEYS))
  const url = (stored[CONFIG_KEYS.url] || '').trim()
  const secret = (stored[CONFIG_KEYS.secret] || '').trim() || undefined
  const rawFormat = (stored[CONFIG_KEYS.format] || 'auto').trim() as WebhookFormat
  const format = VALID_FORMATS.has(rawFormat) ? rawFormat : 'auto'
  const events = parseEventsList(stored[CONFIG_KEYS.events])
  const enabled = Boolean(url) && stored[CONFIG_KEYS.enabled] !== 'false'

  return { url, secret, format, events, enabled, envOverride: false }
}

export async function getWebhookSettingsForDisplay(env: NodeJS.ProcessEnv = process.env) {
  const cfg = await loadEffectiveWebhookConfig(env)
  return {
    enabled: cfg.enabled,
    configured: Boolean(cfg.url),
    envOverride: cfg.envOverride,
    urlMasked: maskWebhookUrl(cfg.url),
    hasSecret: Boolean(cfg.secret),
    secretMasked: cfg.secret ? maskApiKey(cfg.secret) : '',
    format: cfg.format,
    detectedFormat: cfg.url ? detectWebhookFormat(cfg.url, cfg.format) : 'generic',
    events: cfg.events,
  }
}

export async function saveWebhookSettings(input: {
  url?: string
  secret?: string
  clearSecret?: boolean
  format?: WebhookFormat
  events?: WebhookEventType[]
  enabled?: boolean
}): Promise<void> {
  const allowPrivateHttp = process.env.AGENTHUB_WEBHOOK_ALLOW_PRIVATE === 'on'
  const existing = await readAppConfigMap(Object.values(CONFIG_KEYS))

  const nextUrl = input.url !== undefined ? input.url.trim() : (existing[CONFIG_KEYS.url] || '').trim()
  if (nextUrl) {
    assertSafeWebhookUrl(nextUrl, { allowPrivateHttp })
  }

  const nextFormat: WebhookFormat = input.format && VALID_FORMATS.has(input.format)
    ? input.format
    : ((existing[CONFIG_KEYS.format] as WebhookFormat) || 'auto')

  const nextEvents = Array.isArray(input.events)
    ? input.events.filter((e): e is WebhookEventType => VALID_EVENTS.has(e))
    : parseEventsList(existing[CONFIG_KEYS.events])

  const nextEnabled = input.enabled !== undefined
    ? Boolean(input.enabled && nextUrl)
    : Boolean(nextUrl)

  const updates: Array<[string, string]> = [
    [CONFIG_KEYS.url, nextUrl],
    [CONFIG_KEYS.format, nextFormat],
    [CONFIG_KEYS.events, (nextEvents.length > 0 ? nextEvents : DEFAULT_WEBHOOK_EVENTS).join(',')],
    [CONFIG_KEYS.enabled, nextEnabled ? 'true' : 'false'],
  ]

  // Empty secret preserves stored secret; explicit clearSecret wipes it.
  if (input.clearSecret) {
    updates.push([CONFIG_KEYS.secret, ''])
  } else if (typeof input.secret === 'string' && input.secret.trim()) {
    updates.push([CONFIG_KEYS.secret, input.secret.trim()])
  }

  for (const [key, value] of updates) {
    await prisma.$executeRaw`
      INSERT OR REPLACE INTO AppConfig (key, value, updatedAt)
      VALUES (${key}, ${value}, datetime('now'))
    `
  }
}

export async function dispatchWebhook(
  config: Pick<WebhookConfig, 'url' | 'secret' | 'format'>,
  payload: WebhookNotificationPayload,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; statusCode?: number; format: ResolvedWebhookFormat; durationMs: number; error?: string }> {
  const allowPrivateHttp = process.env.AGENTHUB_WEBHOOK_ALLOW_PRIVATE === 'on'
  const started = Date.now()
  try {
    assertSafeWebhookUrl(config.url, { allowPrivateHttp })
    const req = buildWebhookRequest(config, payload)
    const res = await fetchFn(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    const durationMs = Date.now() - started
    const bodyText = await res.text().catch(() => '')
    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.status,
        format: req.format,
        durationMs,
        error: `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 160)}` : ''}`,
      }
    }
    // Feishu & DingTalk return HTTP 200 even on signature/payload errors; check JSON error code.
    if ((req.format === 'feishu' || req.format === 'dingtalk') && bodyText.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(bodyText) as { code?: unknown; StatusCode?: unknown; errcode?: unknown; msg?: unknown; errmsg?: unknown }
        if (req.format === 'feishu') {
          const code = typeof parsed.code === 'number' ? parsed.code : (typeof parsed.StatusCode === 'number' ? parsed.StatusCode : 0)
          if (code !== 0) {
            return {
              ok: false,
              statusCode: res.status,
              format: req.format,
              durationMs,
              error: `飞书返回错误 (code=${code}): ${String(parsed.msg || bodyText.slice(0, 120))}`,
            }
          }
        } else if (req.format === 'dingtalk') {
          const errcode = typeof parsed.errcode === 'number' ? parsed.errcode : 0
          if (errcode !== 0) {
            return {
              ok: false,
              statusCode: res.status,
              format: req.format,
              durationMs,
              error: `钉钉返回错误 (errcode=${errcode}): ${String(parsed.errmsg || bodyText.slice(0, 120))}`,
            }
          }
        }
      } catch {
        // Non-JSON 200 response treated as accepted
      }
    }
    return { ok: true, statusCode: res.status, format: req.format, durationMs }
  } catch (err) {
    return {
      ok: false,
      format: detectWebhookFormat(config.url, config.format),
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/** Fire-and-forget session outcome notification; never throws into execution loop. */
export async function notifySessionExecutionOutcome(params: {
  sessionId: string
  event: Exclude<WebhookEventType, 'test'>
  completedCount: number
  totalCount: number
  errorDetail?: string
  workspaceRoot?: string
  fetchFn?: typeof fetch
}): Promise<void> {
  try {
    const cfg = await loadEffectiveWebhookConfig()
    if (!cfg.enabled || !cfg.url) return
    if (!cfg.events.includes(params.event)) return

    const session = await prisma.session.findUnique({
      where: { id: params.sessionId },
      select: { title: true },
    }).catch(() => null)

    const attempts = readSessionLedger(params.sessionId, params.workspaceRoot)
    const summary = summarizeSessionLedger(attempts)

    const summaryText = params.event === 'completed'
      ? `所有 ${params.totalCount} 个任务已完成并通过验证，可前往 AgentHub 一键合入分支。`
      : params.event === 'budget_exceeded'
        ? '已触发会话预算熔断并暂停派发新批次，请核查账本用量。'
        : params.event === 'paused_deadline'
          ? '本轮达到执行时长上限并已保存检查点，可发送「继续执行」续跑。'
          : '执行未全部完成或系统验证未通过，请查看任务轨迹排查。'

    const res = await dispatchWebhook(
      cfg,
      {
        event: params.event,
        sessionId: params.sessionId,
        sessionTitle: session?.title || params.sessionId.slice(0, 8),
        summary: summaryText,
        completedCount: params.completedCount,
        totalCount: params.totalCount,
        totalTokens: summary.totalTokens,
        totalDurationMs: summary.totalDurationMs,
        errorDetail: params.errorDetail,
      },
      params.fetchFn,
    )
    if (!res.ok) {
      console.warn(`[webhook] 通知发送失败 (${params.event}): ${res.error}`)
    }
  } catch (err) {
    console.warn(`[webhook] 通知异常 (${params.event}): ${err instanceof Error ? err.message : String(err)}`)
  }
}
