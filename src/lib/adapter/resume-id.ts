import { createHash } from 'crypto'
import { resolve } from 'path'
import type { AgentPlatform } from './types'

/**
 * ACP resume identifiers live in the existing `Task.cliSessionId` /
 * `SessionMember.cliSessionId` string columns. The prefix makes transport,
 * platform and working-directory scope explicit so an ACP session is never
 * replayed by a legacy adapter (and vice versa).
 */
const ACP_PREFIX = 'acp:v1:'

function normalizedCwd(cwd: string): string {
  const abs = resolve(cwd)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function acpScopeHash(platform: AgentPlatform, cwd: string): string {
  return createHash('sha256')
    .update(platform)
    .update('\0')
    .update(normalizedCwd(cwd))
    .digest('hex')
    .slice(0, 16)
}

export function encodeAcpResumeId(platform: AgentPlatform, cwd: string, sessionId: string): string {
  return `${ACP_PREFIX}${platform}:${acpScopeHash(platform, cwd)}:${sessionId}`
}

export interface AcpResumeId {
  platform: AgentPlatform
  scopeHash: string
  sessionId: string
}

export function isAcpResumeId(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && raw.startsWith('acp:')
}

export function parseAcpResumeId(raw: string | null | undefined): AcpResumeId | null {
  if (!raw || !raw.startsWith(ACP_PREFIX)) return null
  const rest = raw.slice(ACP_PREFIX.length)
  const first = rest.indexOf(':')
  const second = first >= 0 ? rest.indexOf(':', first + 1) : -1
  if (first < 0 || second < 0) return null
  const platform = rest.slice(0, first)
  if (platform !== 'claude-code' && platform !== 'opencode' && platform !== 'codex') return null
  const scopeHash = rest.slice(first + 1, second)
  const sessionId = rest.slice(second + 1)
  if (!scopeHash || !sessionId) return null
  return { platform, scopeHash, sessionId }
}

/** Return the ACP session id only when it belongs to this platform and cwd. */
export function acpSessionIdForResume(
  raw: string | null | undefined,
  platform: AgentPlatform,
  cwd: string,
): string | null {
  const parsed = parseAcpResumeId(raw)
  if (!parsed || parsed.platform !== platform) return null
  return parsed.scopeHash === acpScopeHash(platform, cwd) ? parsed.sessionId : null
}

/** Legacy adapters must ignore ACP-prefixed ids instead of forwarding them. */
export function normalizeLegacySessionId(raw: string | null | undefined): string | undefined {
  if (!raw || isAcpResumeId(raw)) return undefined
  return raw
}
