import { describe, expect, it } from 'vitest'
import { resolve } from 'path'
import {
  acpScopeHash,
  acpSessionIdForResume,
  encodeAcpResumeId,
  isAcpResumeId,
  normalizeLegacySessionId,
  parseAcpResumeId,
} from '../src/lib/adapter/resume-id'
import { isAgentPlatform, platformLabel } from '../src/lib/adapter/transport'

describe('ACP resume identifiers', () => {
  const cwd = resolve('project-with space')

  it('round-trips platform, cwd scope and session id', () => {
    const encoded = encodeAcpResumeId('codex', cwd, 'session-123')
    expect(encoded.startsWith('acp:v1:codex:')).toBe(true)
    expect(parseAcpResumeId(encoded)).toEqual({
      platform: 'codex',
      scopeHash: acpScopeHash('codex', cwd),
      sessionId: 'session-123',
    })
    expect(acpSessionIdForResume(encoded, 'codex', cwd)).toBe('session-123')
  })

  it('does not reuse a session across platforms or working directories', () => {
    const encoded = encodeAcpResumeId('opencode', cwd, 'session-123')
    expect(acpSessionIdForResume(encoded, 'claude-code', cwd)).toBeNull()
    expect(acpSessionIdForResume(encoded, 'opencode', resolve('another-project'))).toBeNull()
  })

  it('keeps legacy ids for legacy adapters and ignores ACP ids there', () => {
    expect(normalizeLegacySessionId('ses_legacy')).toBe('ses_legacy')
    expect(normalizeLegacySessionId('claude-uuid')).toBe('claude-uuid')
    expect(normalizeLegacySessionId(encodeAcpResumeId('opencode', cwd, 's1'))).toBeUndefined()
    expect(normalizeLegacySessionId(null)).toBeUndefined()
  })

  it('rejects malformed or future ACP identifiers', () => {
    expect(isAcpResumeId('acp:v2:codex:x:y')).toBe(true)
    expect(parseAcpResumeId('acp:v2:codex:x:y')).toBeNull()
    expect(parseAcpResumeId('acp:v1:unknown:x:y')).toBeNull()
    expect(parseAcpResumeId('acp:v1:codex::y')).toBeNull()
  })
})

describe('agent platform helpers', () => {
  it('accepts only the three supported platforms', () => {
    expect(isAgentPlatform('claude-code')).toBe(true)
    expect(isAgentPlatform('opencode')).toBe(true)
    expect(isAgentPlatform('codex')).toBe(true)
    expect(isAgentPlatform('antigravity')).toBe(false)
    expect(isAgentPlatform('')).toBe(false)
  })

  it('labels every platform without collapsing Codex into Claude', () => {
    expect(platformLabel('claude-code')).toBe('Claude Code')
    expect(platformLabel('opencode')).toBe('OpenCode')
    expect(platformLabel('codex')).toBe('Codex')
    expect(platformLabel(null)).toBe('Unknown')
  })
})
