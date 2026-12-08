import { describe, it, expect } from 'vitest'
import { createAdapter } from '../src/lib/adapter'

describe('createAdapter', () => {
  it('creates AcpAdapter for all three platforms', () => {
    for (const platform of ['claude-code', 'opencode', 'codex'] as const) {
      expect(createAdapter({ platform }).constructor.name).toBe('AcpAdapter')
    }
  })

  it('throws for an unknown platform instead of silently falling back to Claude', () => {
    expect(() => createAdapter({ platform: 'unknown' as any })).toThrow(/未知的 Agent 平台/)
  })

  it('throws when platform is not specified', () => {
    expect(() => createAdapter({ platform: undefined as any })).toThrow(/未知的 Agent 平台/)
  })

  it('ignores retired transport overrides', () => {
    expect(createAdapter({ platform: 'codex', transport: 'cli' } as any).constructor.name).toBe('AcpAdapter')
  })
})
