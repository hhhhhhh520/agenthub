import { createHash } from 'node:crypto'

/**
 * Shared OpenCode configuration helpers used by the ACP transport and the
 * legacy config-directory sweeper. The legacy CLI adapter used to own these;
 * they live here so removing that adapter does not break ACP provider routing.
 */

/** opencode 平台的 baseUrl scheme 校验（与 claude-code-env.assertSafeBaseUrl 同规则） */
function assertSafeBaseUrl(baseUrl: string): void {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error(`AGENTHUB: agent baseUrl 无法解析为 URL，拒绝写入 opencode 配置: ${JSON.stringify(baseUrl.slice(0, 60))}`)
  }
  if (url.protocol === 'https:') return
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1'
  if (url.protocol === 'http:' && loopback) return
  throw new Error(`AGENTHUB: agent baseUrl 必须为 https 或 http 回环地址（明文凭据保护），实际: ${url.protocol}//${url.hostname}`)
}

/** 与 process-registry 的 model 清洗同款：括号后缀不参与身份 */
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
 * agentId → 稳定 XDG 目录名（hash 化）。目录名只含 hash，避免中文/路径字符
 * 带来的路径逃逸与明文 key 落点；不传 isolationScope 时保留旧的 agent-only
 * 语义，供历史目录 sweep 识别。
 */
export const OPENCODE_OWNER_FILE = '.agenthub-owner.json'

export function opencodeCfgDirName(agentId: string, isolationScope?: string): string {
  const key = isolationScope ? `${agentId}\0${isolationScope}` : agentId
  return 'agenthub-oc-' + createHash('sha256').update(key).digest('hex').slice(0, 12)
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
