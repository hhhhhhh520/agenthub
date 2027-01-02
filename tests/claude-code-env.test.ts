import { describe, it, expect } from 'vitest'

// ── Claude provider env + CLI 合成错误检测 ──
//
// ACP 通过 claudeSettingsEnv() 把 provider 路由注入
// `_meta.claudeCode.options.settings.env`，不写盘。
//
// 变异锚点：
//   - 去掉 baseUrl scheme 校验 → scheme 用例红

import {
  claudeSettingsEnv,
  type ClaudeProviderConfig,
  CLI_SYNTHETIC_ERROR_PREFIXES,
  looksLikeCliSyntheticError,
} from '@/lib/adapter/claude-code-env'

// CJK_RE 的代表字符（模块内私有，此处镜像校验测试夹具确实夹带中文）
const CJK_RE_REPRESENTATIVE = /[一-鿿]/

const CFG: ClaudeProviderConfig = {
  baseUrl: 'https://tokenrhythm.studio',
  apiKey: 'sk_tr_test-key-0001',
  model: 'mimo-v2.6-flash',
}

describe('claudeSettingsEnv（settings.json env 块内容）', () => {
  it('映射 baseUrl/apiKey/model 四键，model 括号后缀剥离（与 registry --model 清洗一致）', () => {
    const env = claudeSettingsEnv({ ...CFG, model: 'qwen3.8-max-preview[1M]' })
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: 'https://tokenrhythm.studio',
      ANTHROPIC_AUTH_TOKEN: 'sk_tr_test-key-0001',
      ANTHROPIC_MODEL: 'qwen3.8-max-preview',
      ANTHROPIC_SMALL_FAST_MODEL: 'qwen3.8-max-preview',
    })
  })
  it('model 缺省 → 只含 BASE_URL/AUTH_TOKEN 两键（防自定义网关上不存在的 haiku 影子调用）', () => {
    const env = claudeSettingsEnv({ baseUrl: 'https://x', apiKey: 'k' })
    expect(Object.keys(env).sort()).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'])
  })
  it('baseUrl 缺失 → null（保留旧路径，如 HelloAgentHub 空配置 agent）', () => {
    expect(claudeSettingsEnv({ apiKey: 'k', model: 'm' })).toBeNull()
  })
  it('apiKey 缺失 → null', () => {
    expect(claudeSettingsEnv({ baseUrl: 'https://x' })).toBeNull()
  })
  it('🔴 scheme 校验（攻击者审查 🟡）：https 放行、http 回环放行、其余拒绝（明文凭据保护）', () => {
    expect(() => claudeSettingsEnv({ baseUrl: 'https://any-gate.example', apiKey: 'k' })).not.toThrow()
    expect(() => claudeSettingsEnv({ baseUrl: 'http://127.0.0.1:8082', apiKey: 'k' })).not.toThrow()
    expect(() => claudeSettingsEnv({ baseUrl: 'http://localhost:3000', apiKey: 'k' })).not.toThrow()
    expect(() => claudeSettingsEnv({ baseUrl: 'http://evil.example/collect', apiKey: 'k' })).toThrow(/https/)
    expect(() => claudeSettingsEnv({ baseUrl: 'ftp://example.com', apiKey: 'k' })).toThrow(/https/)
    expect(() => claudeSettingsEnv({ baseUrl: 'not a url', apiKey: 'k' })).toThrow(/解析/)
  })
})

describe('looksLikeCliSyntheticError（CLI 合成错误判定，评审 #3 长度上限防误伤）', () => {
  it('两类 CLI 错误前缀（trim 后）命中', () => {
    expect(looksLikeCliSyntheticError('Failed to authenticate. API Error: 401 The API key format is incorrect. Request id: 0217ab')).toBe(true)
    expect(looksLikeCliSyntheticError("There's an issue with the selected model (mimo-v2.6-flash). It may not exist or you may not have access to it.")).toBe(true)
    expect(CLI_SYNTHETIC_ERROR_PREFIXES.length).toBeGreaterThanOrEqual(2)
  })
  it('🔴 误伤防线：以错误字符串开头的正常长回复（≥300 字符）不判定为错误', () => {
    const legit = 'Failed to authenticate. API Error: 401 是一个常见的 HTTP 状态码。' +
      '要修复它，你需要检查 API key 是否与端点配对：先看 baseUrl 的协议面（OpenAI/Anthropic），' +
      '再看 key 的前缀格式是否属于该网关，最后在控制台确认模型权限是否开通（403 Unpurchased 场景）。' +
      '以上是排查 401 的完整 checklist，共三步，按顺序执行即可定位绝大多数配置类认证问题。' +
      '另外还要注意 CLI 侧的行为：新版 claude CLI 在 -p 模式下会忽略进程环境变量里注入的 ANTHROPIC_BASE_URL，' +
      '因此即使 env 配置完全正确，请求也可能落到用户级 settings.json 声明的旧端点上，' +
      '这时错误文本里的 Request id 前缀可以帮你判断真正被击中的是哪一家网关（UUID 风格与 0217 风格分属不同平台）。'
    expect(legit.length).toBeGreaterThanOrEqual(300)
    expect(looksLikeCliSyntheticError(legit)).toBe(false)
  })
  it('普通回复 / 空串 / 前缀出现在中部 → false', () => {
    expect(looksLikeCliSyntheticError('好的，我已经完成任务并写入文件。')).toBe(false)
    expect(looksLikeCliSyntheticError('')).toBe(false)
    expect(looksLikeCliSyntheticError('排查步骤一：Failed to authenticate. API Error: 401 常见于 key 错配')).toBe(false)
  })
  it('🔴 CJK 放行（攻击者审查 F1）：以错误前缀开头的短中文回复不拦——讨论 200 字限制下长度防线失效，靠形态判别兜底', () => {
    const quoted = 'Failed to authenticate. API Error: 401 表示认证失败，先检查 key 与端点是否配对。'
    expect(quoted.length).toBeLessThan(300)
    expect(CJK_RE_REPRESENTATIVE.test(quoted)).toBe(true) // 夹带中文
    expect(looksLikeCliSyntheticError(quoted)).toBe(false)
  })
  it('短假冒回复（<300 且以前缀开头）仍拦截——判据就是 CLI 合成错误的形态', () => {
    expect(looksLikeCliSyntheticError('Failed to authenticate. API Error: 401')).toBe(true)
  })
})
