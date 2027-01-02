import type { McpServer } from '@agentclientprotocol/sdk'

export type AgentPlatform = 'claude-code' | 'opencode' | 'codex'

export interface AdapterConfig {
  platform: AgentPlatform
  apiKey?: string
  workDir?: string
  model?: string
  baseUrl?: string
  sessionId?: string
  permissionMode?: 'default' | 'auto'
  mcpServers?: McpServer[]  // Structured ACP MCP server entries
  agentId?: string      // For ProcessRegistry key
  chatSessionId?: string // For ProcessRegistry key
  allowedTools?: string[]   // CLI tool whitelist (e.g. ["Read", "Write", "Edit"])
  disallowedTools?: string[] // CLI tool blacklist
  /** Launch-time role prompt for platforms whose ACP lacks systemPrompt. */
  systemPrompt?: string
}

export interface TaskAttachment {
  id: string
  filename: string
  path: string
  mimeType: string
  size: number
}

export interface AgentTask {
  prompt: string
  context?: string
  systemPrompt?: string
  attachments?: TaskAttachment[]
}

export interface StreamUsageData {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  totalTokens?: number
  costUsd?: number
}

export interface StreamChunk {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'code' | 'file' | 'status' | 'error' | 'session' | 'permission_request' | 'permission_cancel'
  content: string
  data?: {
    requestId?: string
    toolName?: string
    toolInput?: Record<string, unknown>
    toolResult?: string
    retry?: number
    quality?: string
    usage?: StreamUsageData
    /** True when `usage.costUsd` comes from ACP cumulative `usage_update` (take max, do not sum). */
    cumulativeCost?: boolean
  }
}

export interface AgentAdapter {
  connect(config: AdapterConfig): Promise<void>
  send(task: AgentTask): AsyncIterable<StreamChunk>
  close(): Promise<void>
  /**
   * 返回此 adapter 在 ProcessRegistry 中的唯一注册 key。
   * 必须在 connect() 之后调用；未注册时返回空字符串。
   */
  getRegistryKey(): string
}

/** 统一的 Agent 配置类型，供 services 层使用 */
export interface AgentConfig {
  id: string
  name: string
  systemPrompt: string
  platform: string
  expertise: string
  model: string
  baseUrl: string
  apiKey: string
  tools: string
}
