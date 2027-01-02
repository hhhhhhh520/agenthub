import { assertSafeBaseUrl } from '@/lib/url-safety'

/** 检测 baseUrl 是否使用 Anthropic 消息格式（路径包含 /anthropic） */
export function detectUseAnthropic(baseUrl?: string, model?: string): boolean {
  if (baseUrl) {
    return /\/anthropic(\/|$)/.test(baseUrl)
  }
  return !/^(gpt-|o1-|o3-)/.test(model || '')
}

export interface DraftLLMConfig {
  apiKey: string
  model: string
  baseUrl: string
}

function normalizeOpenAIChatUrl(baseUrl: string): string {
  if (!baseUrl) return 'https://api.openai.com/v1/chat/completions'
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  const withV1 = /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`
  return `${withV1}/chat/completions`
}

function normalizeAnthropicMessagesUrl(baseUrl: string): string {
  if (!baseUrl) return 'https://api.anthropic.com/v1/messages'
  const trimmed = baseUrl.replace(/\/+$/, '')
  return trimmed.endsWith('/messages') ? trimmed : `${trimmed}/messages`
}

function sanitizeErrorBody(body: string, apiKey: string): string {
  const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 200)
  return apiKey ? snippet.split(apiKey).join('***') : snippet
}

function extractTextFromResponse(useAnthropic: boolean, data: unknown): string {
  if (!data || typeof data !== 'object') return ''
  const record = data as Record<string, unknown>
  if (useAnthropic) {
    const blocks = Array.isArray(record.content) ? record.content : []
    return blocks
      .map(b => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : ''))
      .join('')
      .trim()
  }
  const choices = Array.isArray(record.choices) ? record.choices : []
  const first = choices[0] as { message?: { content?: unknown } } | undefined
  const content = first?.message?.content
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join('')
      .trim()
  }
  return ''
}

/** 用表单草稿做一次最小生成请求（原生 fetch，零外部 AI SDK 依赖）；失败直接抛给 route 转成可展示错误。 */
export async function testLLMConnection(config: DraftLLMConfig): Promise<string> {
  const apiKey = config.apiKey.trim()
  const model = config.model.trim() || 'claude-sonnet-4-20250514'
  const baseUrl = config.baseUrl.trim()
  if (!apiKey) throw new Error('API Key 不能为空')
  if (baseUrl) assertSafeBaseUrl(baseUrl)

  const useAnthropic = detectUseAnthropic(baseUrl, model)
  const url = useAnthropic
    ? normalizeAnthropicMessagesUrl(baseUrl)
    : normalizeOpenAIChatUrl(baseUrl)

  const headers: Record<string, string> = useAnthropic
    ? {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      }
    : {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    redirect: 'error',
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: 'user', content: '只回复 OK' }],
    }),
    signal: AbortSignal.timeout(15_000),
  })

  if (!res.ok) {
    const errText = sanitizeErrorBody(await res.text().catch(() => ''), apiKey)
    throw new Error(`HTTP ${res.status}${errText ? `: ${errText}` : ''}`)
  }

  const data = await res.json().catch(() => null)
  const text = extractTextFromResponse(useAnthropic, data)
  if (!text) throw new Error('模型返回空内容')
  return text.slice(0, 120)
}
