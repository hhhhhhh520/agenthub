import { assertSafeBaseUrl } from '@/lib/url-safety'

/**
 * Shared OpenCode provider configuration helper used by the ACP transport.
 */

/** 括号后缀不参与模型身份 */
function cleanModel(model?: string): string {
  return (model || '').replace(/\[.*?\]/g, '')
}

function urlPathOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * 生成 opencode 配置文件的 provider 部分（provider/model/small_model）。
 * baseUrl/apiKey 任一缺失 → null；scheme 非法 → throw（明文凭据保护）。
 * 小模型显式指向同一模型，避免网关上不存在的 claude-haiku 报错。
 */
export function buildOpencodeProviderConfig(cfg: { baseUrl?: string; apiKey?: string; model?: string }): Record<string, unknown> | null {
  if (!cfg.baseUrl || !cfg.apiKey) return null
  assertSafeBaseUrl(cfg.baseUrl)
  const raw = cleanModel(cfg.model)
  if (!raw) return null
  const model = raw.includes('/') ? raw.split('/').pop()! : raw
  if (urlPathOf(cfg.baseUrl) === '') {
    console.warn(`[OpenCodeConfig] baseUrl 无路径（裸域名）：opencode SDK 将请求 ${cfg.baseUrl}/messages——多数网关需带 /v1 后缀，请核对 Agent.baseUrl`)
  }
  return {
    provider: {
      anthropic: {
        options: { baseURL: cfg.baseUrl, apiKey: cfg.apiKey },
        models: { [model]: {} },
      },
    },
    model: `anthropic/${model}`,
    small_model: `anthropic/${model}`,
  }
}
