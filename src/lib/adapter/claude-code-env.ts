/**
 * Claude provider settings env and CLI synthetic error detection.
 *
 * The ACP transport uses `claudeSettingsEnv()` to pass provider routing per
 * session via `_meta.claudeCode.options.settings.env`; it never writes files.
 */

import { assertSafeBaseUrl } from '@/lib/url-safety'

export { assertSafeBaseUrl }

export interface ClaudeProviderConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
}

/** 剥离模型名中的括号后缀（如 [1m]），括号后缀不参与配置身份 */
function cleanModel(model?: string): string {
  return (model || '').replace(/\[.*?\]/g, '')
}

/** settings.json env 块内容；baseUrl/apiKey 任一缺失 → null（保留本机原生认证） */
export function claudeSettingsEnv(cfg: ClaudeProviderConfig): Record<string, string> | null {
  if (!cfg.baseUrl || !cfg.apiKey) return null
  assertSafeBaseUrl(cfg.baseUrl)
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: cfg.baseUrl,
    ANTHROPIC_AUTH_TOKEN: cfg.apiKey,
  }
  const model = cleanModel(cfg.model)
  if (model) {
    env.ANTHROPIC_MODEL = model
    env.ANTHROPIC_SMALL_FAST_MODEL = model
  }
  return env
}

/** CLI 合成错误文本的前缀签名（v2.1.270 实测两种死相，issues/ISSUE-027） */
export const CLI_SYNTHETIC_ERROR_PREFIXES: readonly string[] = [
  'Failed to authenticate. API Error:',
  "There's an issue with the selected model",
]

/**
 * CLI 合成错误判定（orchestrator 收口「错误文本被当 LLM 回复消费」——09-27 聊天假成功死相）。
 * 三重判据（评审 #3 长度上限 + 攻击者审查 F1 CJK 放行）：
 * - trim 后以前缀开头；
 * - 长度 <300（实测两形态 ~110/~180 字符）；
 * - **不含 CJK 字符**——CLI 合成错误是纯 ASCII 单行；讨论提示词限「200 字以内」（汉字
 *   ≈200 code units < 300），长度防线在讨论路径天然失效，skipMsg 错误文本回灌下一轮后
 *   健康 agent 以引用错误开头作答会被误拦成片传染——CJK 放行比长度更强的形态判别。
 */
const CLI_SYNTHETIC_MAX_LEN = 300
const CJK_RE = /[一-鿿]/

export function looksLikeCliSyntheticError(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t || t.length >= CLI_SYNTHETIC_MAX_LEN) return false
  if (CJK_RE.test(t)) return false // 含中文 = 人话回复，CLI 合成错误恒纯 ASCII（攻击者审查 F1）
  const lower = t.toLowerCase()
  return CLI_SYNTHETIC_ERROR_PREFIXES.some(p => lower.startsWith(p.toLowerCase()))
}
