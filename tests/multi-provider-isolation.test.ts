import { describe, it, expect } from 'vitest'

/**
 * Multi-provider isolation tests.
 * Verifies that `createAdapter` creates independent ACP adapter instances per
 * agent/platform without sharing singleton state across providers.
 */
describe('Adapter creation — multi-provider instance isolation', () => {
  it('creates distinct AcpAdapter instances for all three platforms', async () => {
    const { createAdapter } = await import('../src/lib/adapter')

    const claude = createAdapter({ platform: 'claude-code' })
    const opencode = createAdapter({ platform: 'opencode' })
    const codex = createAdapter({ platform: 'codex' })

    expect(claude.constructor.name).toBe('AcpAdapter')
    expect(opencode.constructor.name).toBe('AcpAdapter')
    expect(codex.constructor.name).toBe('AcpAdapter')
    expect(claude).not.toBe(opencode)
    expect(claude).not.toBe(codex)
    expect(opencode).not.toBe(codex)
  })

  it('creates a new instance on every call (no singleton)', async () => {
    const { createAdapter } = await import('../src/lib/adapter')

    const a1 = createAdapter({ platform: 'claude-code', baseUrl: 'https://api.deepseek.com', apiKey: 'ds-key', model: 'deepseek-chat' })
    const a2 = createAdapter({ platform: 'claude-code', apiKey: 'claude-key', model: 'claude-opus-4-7' })
    expect(a1).not.toBe(a2)
  })
})
