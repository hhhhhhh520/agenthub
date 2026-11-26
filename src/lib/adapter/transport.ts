import type { AgentPlatform } from './types'

export const AGENT_PLATFORMS: readonly AgentPlatform[] = ['claude-code', 'opencode', 'codex']

export function isAgentPlatform(value: unknown): value is AgentPlatform {
  return typeof value === 'string' && (AGENT_PLATFORMS as readonly string[]).includes(value)
}

export function platformLabel(platform: string | null | undefined): string {
  switch (platform) {
    case 'claude-code': return 'Claude Code'
    case 'opencode': return 'OpenCode'
    case 'codex': return 'Codex'
    default: return platform || 'Unknown'
  }
}
