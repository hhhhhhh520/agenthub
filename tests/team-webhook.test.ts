import { describe, it, expect, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { prisma } from '@/lib/db'
import {
  assertSafeWebhookUrl,
  buildWebhookRequest,
  detectWebhookFormat,
} from '@/lib/contracts/webhook-notifier'
import {
  notifySessionExecutionOutcome,
} from '@/lib/services/webhook-dispatch'
import { GET as webhookGet, PUT as webhookPut, POST as webhookPost } from '@/app/api/team/webhook/route'
import { GET as configGet } from '@/app/api/config/route'

describe('webhook-notifier L0 contract & live dispatch', () => {
  const prevEnvUrl = process.env.AGENTHUB_WEBHOOK_URL
  const prevEnvSecret = process.env.AGENTHUB_WEBHOOK_SECRET
  const prevEnvEvents = process.env.AGENTHUB_WEBHOOK_EVENTS

  afterEach(async () => {
    if (prevEnvUrl === undefined) delete process.env.AGENTHUB_WEBHOOK_URL
    else process.env.AGENTHUB_WEBHOOK_URL = prevEnvUrl
    if (prevEnvSecret === undefined) delete process.env.AGENTHUB_WEBHOOK_SECRET
    else process.env.AGENTHUB_WEBHOOK_SECRET = prevEnvSecret
    if (prevEnvEvents === undefined) delete process.env.AGENTHUB_WEBHOOK_EVENTS
    else process.env.AGENTHUB_WEBHOOK_EVENTS = prevEnvEvents

    await prisma.appConfig.deleteMany({
      where: {
        key: {
          in: [
            'team_webhook_url',
            'team_webhook_secret',
            'team_webhook_format',
            'team_webhook_events',
            'team_webhook_enabled',
          ],
        },
      },
    }).catch(() => {})
  })

  it('blocks SSRF metadata hosts and non-loopback HTTP URLs while allowing HTTPS and loopback', () => {
    expect(() => assertSafeWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc')).not.toThrow()
    expect(() => assertSafeWebhookUrl('http://127.0.0.1:9999/hook')).not.toThrow()
    expect(() => assertSafeWebhookUrl('http://example.com/hook')).toThrow(/回环/)
    expect(() => assertSafeWebhookUrl('http://169.254.169.254/latest/meta-data')).toThrow(/元数据/)
    expect(() => assertSafeWebhookUrl('file:///etc/passwd')).toThrow(/协议/)
    expect(() => assertSafeWebhookUrl('https://user:pass@hooks.slack.com/services/a/b/c')).toThrow(/用户名或密码/)
  })

  it('auto-detects Feishu, DingTalk, Slack, and generic formats with native HMAC signatures', () => {
    const now = 1_700_000_000_000
    const payload = {
      event: 'completed' as const,
      sessionId: 'sess-1',
      sessionTitle: 'PhonePick',
      summary: 'All done',
      completedCount: 10,
      totalCount: 10,
      totalTokens: 12345,
      totalDurationMs: 65_000,
    }

    // Feishu
    expect(detectWebhookFormat('https://open.feishu.cn/open-apis/bot/v2/hook/xyz')).toBe('feishu')
    const feishu = buildWebhookRequest(
      { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/xyz', secret: 'feishu-sec', format: 'auto' },
      payload,
      now,
    )
    const fBody = JSON.parse(feishu.body)
    expect(fBody.msg_type).toBe('text')
    expect(fBody.timestamp).toBe(String(Math.floor(now / 1000)))
    expect(fBody.sign).toBe(createHmac('sha256', `${Math.floor(now / 1000)}\nfeishu-sec`).digest('base64'))

    // DingTalk
    const ding = buildWebhookRequest(
      { url: 'https://oapi.dingtalk.com/robot/send?access_token=tok', secret: 'ding-sec', format: 'auto' },
      payload,
      now,
    )
    expect(ding.format).toBe('dingtalk')
    const dingUrl = new URL(ding.url)
    expect(dingUrl.searchParams.get('timestamp')).toBe(String(now))
    expect(dingUrl.searchParams.get('sign')).toBe(
      createHmac('sha256', 'ding-sec').update(`${now}\nding-sec`).digest('base64'),
    )

    // Slack
    const slack = buildWebhookRequest(
      { url: 'https://hooks.slack.com/services/T0/B0/XX', secret: 'slack-sec', format: 'auto' },
      payload,
      now,
    )
    expect(slack.format).toBe('slack')
    expect(slack.headers['X-AgentHub-Signature-256']).toMatch(/^sha256=[0-9a-f]{64}$/)
    expect(JSON.parse(slack.body).blocks).toHaveLength(1)
  })

  it('persists masked webhook settings via API, preserves secret on empty update, and delivers signed POST to local listener', async () => {
    delete process.env.AGENTHUB_WEBHOOK_URL
    delete process.env.AGENTHUB_WEBHOOK_SECRET

    const received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ok":true}')
      })
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const hookUrl = `http://127.0.0.1:${addr.port}/hook/secret-tail-token-9999`

    try {
      // 1. Save via PUT /api/team/webhook
      const putRes = await webhookPut(new Request('http://localhost/api/team/webhook', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: hookUrl,
          secret: 'my-hmac-secret-1234',
          format: 'generic',
          events: ['completed', 'budget_exceeded'],
          enabled: true,
        }),
      }))
      expect(putRes.status).toBe(200)
      const putJson = await putRes.json()
      expect(putJson.configured).toBe(true)
      expect(putJson.hasSecret).toBe(true)
      expect(putJson.urlMasked).not.toContain('secret-tail-token-9999')
      expect(putJson.secretMasked).not.toContain('my-hmac-secret-1234')

      // 2. General /api/config must ALSO mask team_webhook_secret and team_webhook_url
      const cfgRes = await configGet(new Request('http://localhost/api/config'))
      const cfgJson = await cfgRes.json()
      expect(cfgJson.team_webhook_secret).not.toContain('my-hmac-secret-1234')
      expect(cfgJson.team_webhook_url).not.toContain('secret-tail-token-9999')

      // 3. Updating events without secret preserves stored secret
      await webhookPut(new Request('http://localhost/api/team/webhook', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: ['completed', 'budget_exceeded'], enabled: true }),
      }))
      const getRes = await webhookGet()
      expect((await getRes.json()).hasSecret).toBe(true)

      // 4. Test send via POST /api/team/webhook delivers signed JSON
      const testRes = await webhookPost(new Request('http://localhost/api/team/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(testRes.status).toBe(200)
      expect(received).toHaveLength(1)
      const expectedSig = `sha256=${createHmac('sha256', 'my-hmac-secret-1234').update(received[0].body).digest('hex')}`
      expect(received[0].headers['x-agenthub-signature-256']).toBe(expectedSig)

      // 5. Execution outcome dispatch filters unsubscribed events ('failed') and sends subscribed ('budget_exceeded')
      await notifySessionExecutionOutcome({
        sessionId: 'sess-unsub',
        event: 'failed',
        completedCount: 1,
        totalCount: 3,
      })
      expect(received).toHaveLength(1)

      await notifySessionExecutionOutcome({
        sessionId: 'sess-budget',
        event: 'budget_exceeded',
        completedCount: 2,
        totalCount: 5,
        errorDetail: 'tokens exceeded',
      })
      expect(received).toHaveLength(2)
      const parsed2 = JSON.parse(received[1].body)
      expect(parsed2.event).toBe('budget_exceeded')
      expect(parsed2.completedCount).toBe(2)
      expect(parsed2.totalCount).toBe(5)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
