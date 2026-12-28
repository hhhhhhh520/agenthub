import { NextResponse } from 'next/server'
import {
  dispatchWebhook,
  getWebhookSettingsForDisplay,
  loadEffectiveWebhookConfig,
  saveWebhookSettings,
} from '@/lib/services/webhook-dispatch'
import type { WebhookEventType, WebhookFormat } from '@/lib/contracts/webhook-notifier'
import { hasLoneSurrogates } from '@/lib/utils'

export async function GET() {
  const settings = await getWebhookSettingsForDisplay()
  return NextResponse.json(settings)
}

export async function PUT(request: Request) {
  let body: Record<string, unknown>
  try {
    const raw = await request.text()
    if (hasLoneSurrogates(raw)) {
      return NextResponse.json({ error: 'INVALID_STRING', message: '请求包含非法 UTF-16 字符' }, { status: 400 })
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'INVALID_BODY', message: '请求体必须是 JSON 对象' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'INVALID_JSON', message: '无法解析 JSON 请求体' }, { status: 400 })
  }

  try {
    await saveWebhookSettings({
      url: typeof body.url === 'string' ? body.url : undefined,
      secret: typeof body.secret === 'string' ? body.secret : undefined,
      clearSecret: body.clearSecret === true,
      format: typeof body.format === 'string' ? (body.format as WebhookFormat) : undefined,
      events: Array.isArray(body.events)
        ? body.events.filter((e): e is WebhookEventType => typeof e === 'string')
        : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    })
  } catch (err) {
    return NextResponse.json(
      { error: 'INVALID_WEBHOOK_CONFIG', message: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    )
  }

  const settings = await getWebhookSettingsForDisplay()
  return NextResponse.json({ ok: true, ...settings })
}

export async function POST(request: Request) {
  const effective = await loadEffectiveWebhookConfig()
  let body: Record<string, unknown> = {}
  try {
    const raw = await request.text()
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>
      }
    }
  } catch {
    return NextResponse.json({ error: 'INVALID_JSON', message: '无法解析 JSON 请求体' }, { status: 400 })
  }

  const explicitUrl = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : ''
  const targetUrl = explicitUrl || effective.url
  if (!targetUrl) {
    return NextResponse.json({ error: 'NO_WEBHOOK_URL', message: '请先填写并保存 Webhook URL' }, { status: 400 })
  }
  const explicitSecret = typeof body.secret === 'string' && body.secret.trim() ? body.secret.trim() : ''
  // Never leak the persisted HMAC secret to an unverified temporary URL that differs from the saved URL.
  const isSameAsSavedUrl = !explicitUrl || explicitUrl === effective.url
  const targetSecret = explicitSecret || (isSameAsSavedUrl ? effective.secret : '')
  const targetFormat = (typeof body.format === 'string' ? body.format : effective.format) as WebhookFormat

  const result = await dispatchWebhook(
    { url: targetUrl, secret: targetSecret, format: targetFormat },
    {
      event: 'test',
      sessionId: 'test-session',
      sessionTitle: 'AgentHub 连通性测试',
      summary: '这是一条来自 AgentHub 团队通知设置的测试消息，收到即表示 Webhook 通道正常。',
      completedCount: 3,
      totalCount: 3,
    },
  )

  return NextResponse.json(result, { status: result.ok ? 200 : 502 })
}
