import type { AgentAdapter, AdapterConfig } from './types'
import { ClaudeCodeAdapter } from './claude-code-adapter'
import { OpenCodeAdapter } from './opencode-adapter'
import { AcpAdapter } from './acp-adapter'
import { getAgentTransport, isAgentPlatform } from './transport'

export function createAdapter(config: AdapterConfig): AgentAdapter {
  if (!isAgentPlatform(config.platform)) {
    throw new Error(`未知的 Agent 平台：${String(config.platform)}`)
  }
  const transport = config.transport || getAgentTransport()
  if (transport === 'acp') {
    return new AcpAdapter()
  }
  if (config.platform === 'codex') {
    throw new Error('Codex 目前只有 ACP 接法；请设置 AGENTHUB_AGENT_TRANSPORT=acp 并安装 ACP 转接程序。')
  }
  return config.platform === 'opencode' ? new OpenCodeAdapter() : new ClaudeCodeAdapter()
}

export type { AgentAdapter, AdapterConfig, AgentTask, StreamChunk } from './types'
export type { AgentPlatform, AgentTransport } from './types'
