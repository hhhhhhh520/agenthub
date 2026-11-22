import type { AgentPlatform, AgentTransport } from './types'

export const AGENT_PLATFORMS: readonly AgentPlatform[] = ['claude-code', 'opencode', 'codex']

/**
 * One server-side switch for the whole ACP trial. Default is the existing
 * CLI transport; `AGENTHUB_AGENT_TRANSPORT=acp` opts the three supported
 * platforms into ACP without changing any per-agent DB field.
 */
export function getAgentTransport(): AgentTransport {
  return process.env.AGENTHUB_AGENT_TRANSPORT === 'acp' ? 'acp' : 'cli'
}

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
