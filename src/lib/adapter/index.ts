import type { AgentAdapter, AdapterConfig } from './types'
import { AcpAdapter } from './acp-adapter'
import { isAgentPlatform } from './transport'

/**
 * ACP is the only transport. Legacy Claude/OpenCode CLI adapters were removed
 * after the three-assistant ACP acceptance; there is no per-call override.
 */
export function createAdapter(config: AdapterConfig): AgentAdapter {
  if (!isAgentPlatform(config.platform)) {
    throw new Error(`未知的 Agent 平台：${String(config.platform)}`)
  }
  return new AcpAdapter()
}

export type { AgentAdapter, AdapterConfig, AgentTask, StreamChunk } from './types'
export type { AgentPlatform } from './types'
