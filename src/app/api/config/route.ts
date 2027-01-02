import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { maskApiKey } from '@/lib/utils'
import { maskWebhookUrl } from '@/lib/contracts/webhook-notifier'

function maskConfigValue(key: string, value: string): string {
  if (
    key.endsWith('_apiKey')
    || key.endsWith('_api_key')
    || key.endsWith('_secret')
    || key.endsWith('_token')
  ) {
    return maskApiKey(value)
  }
  if (key === 'team_webhook_url') {
    return maskWebhookUrl(value)
  }
  return value
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const key = searchParams.get('key')

    if (key) {
      const row = await prisma.appConfig.findUnique({ where: { key } })
      const value = row?.value || ''
      return NextResponse.json({ key, value: maskConfigValue(key, value) })
    }

    const all = await prisma.appConfig.findMany()
    const config: Record<string, string> = {}
    for (const row of all) {
      config[row.key] = maskConfigValue(row.key, row.value)
    }
    return NextResponse.json(config)
  } catch (e) {
    console.error('[config] GET error:', e)
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}

const RESERVED_PROTECTED_CONFIG_KEYS = new Set([
  'team_webhook_url',
  'team_webhook_secret',
  'team_webhook_format',
  'team_webhook_events',
  'team_webhook_enabled',
])

export async function POST(request: Request) {
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    const body = parsed as Record<string, unknown>

    for (const key of Object.keys(body)) {
      if (RESERVED_PROTECTED_CONFIG_KEYS.has(key)) {
        return NextResponse.json(
          { error: `配置项 ${key} 受专用接口保护，请通过 /api/team/webhook 修改` },
          { status: 400 },
        )
      }
    }

    for (const [key, value] of Object.entries(body)) {
      if (typeof key !== 'string' || typeof value !== 'string') continue
      await prisma.appConfig.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      })
    }

    return NextResponse.json({ success: true })
  } catch (e) {
    console.error('[config] POST error:', e)
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}