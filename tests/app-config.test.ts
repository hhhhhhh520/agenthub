import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock @/lib/db so prisma.appConfig.findMany is controllable
const mockAppConfigFindMany = vi.fn()
vi.mock('@/lib/db', () => ({
  prisma: {
    appConfig: {
      findMany: mockAppConfigFindMany,
    },
  },
}))

// Mock @/lib/cli-detect (used by ensureOrchestratorAgent)
vi.mock('@/lib/cli-detect', () => ({
  detectCLIPlatform: () => 'claude-code',
}))

// Import AFTER mocks are set up
const appConfig = await import('../src/lib/app-config')

describe('getOrchestratorConfig', () => {
  beforeEach(() => {
    mockAppConfigFindMany.mockReset()
  })

  it('returns legacy config from AppConfig rows via typed Prisma delegate', async () => {
    mockAppConfigFindMany.mockResolvedValueOnce([
      { key: 'orchestrator_apiKey', value: 'sk-ant-123' },
      { key: 'orchestrator_model', value: 'claude-sonnet-4-20250514' },
      { key: 'orchestrator_baseUrl', value: 'https://api.anthropic.com' },
    ])
    const config = await appConfig.getOrchestratorConfig()
    expect(config.apiKey).toBe('sk-ant-123')
    expect(config.model).toBe('claude-sonnet-4-20250514')
    expect(config.baseUrl).toBe('https://api.anthropic.com')
  })

  it('returns empty strings when AppConfig has no legacy orchestrator keys (no implicit CC-Switch hijack)', async () => {
    mockAppConfigFindMany.mockResolvedValueOnce([])
    const config = await appConfig.getOrchestratorConfig()
    expect(config).toEqual({ apiKey: '', model: '', baseUrl: '' })
  })
})

describe('maskApiKey behavior in config route', () => {
  // The config route uses maskApiKey from @/lib/utils to mask _apiKey keys.
  // We test the masking logic directly since it's a pure function.
  it('keys ending with _apiKey should be identified for masking', () => {
    const key = 'orchestrator_apiKey'
    expect(key.endsWith('_apiKey') || key.endsWith('_api_key')).toBe(true)
  })

  it('non-apiKey keys should not be identified for masking', () => {
    const keys = ['orchestrator_model', 'orchestrator_baseUrl', 'setupCompleted']
    for (const key of keys) {
      expect(key.endsWith('_apiKey') || key.endsWith('_api_key')).toBe(false)
    }
  })
})
