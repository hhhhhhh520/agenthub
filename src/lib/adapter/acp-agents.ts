import { existsSync } from 'fs'
import type { AgentPlatform } from './types'
import {
  acpAgentEntryPath,
  resolveClaudeExecutable,
  resolveCodexExecutable,
  resolveOpenCodeExecutable,
} from '@/lib/cli-detect'
import { buildOpenCodePermissionConfig } from './opencode-permissions'

export class AcpUnavailableError extends Error {
  constructor(
    public readonly platform: AgentPlatform,
    public readonly code: 'ACP_ADAPTER_MISSING' | 'ACP_EXECUTABLE_MISSING',
    message: string,
  ) {
    super(message)
    this.name = 'AcpUnavailableError'
  }
}

export interface AcpLaunchSpec {
  platform: AgentPlatform
  command: string
  args: string[]
  env: Record<string, string>
  /** How this adapter can receive the role/system prompt in ACP v1. */
  preferredSystemPromptDelivery: 'system' | 'user'
}

export interface AcpLaunchOptions {
  apiKey?: string
  baseUrl?: string
  permissionMode?: string
  allowedTools?: string[]
}

/**
 * OpenCode reads OPENCODE_CONFIG_CONTENT at ACP startup. Inline config wins
 * over project config, so the per-task permission boundary cannot be
 * auto-approved by a project opencode.json.
 */
export function buildOpenCodeAcpEnv(opts: AcpLaunchOptions = {}): Record<string, string> {
  // Callers that do not choose a permission mode (discussion/structured
  // analysis) keep OpenCode's own default: injecting "ask" there would make a
  // tool attempt wait for a permission card that has no UI to answer it.
  if (!opts.permissionMode) return {}
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      permission: buildOpenCodePermissionConfig(opts.allowedTools, opts.permissionMode),
    }),
  }
}

/**
 * Resolve the external ACP runtime for one platform.
 *
 * AgentHub never downloads anything at startup: the SDK is a project
 * dependency, while the two adapter runtimes live in AGENTHUB_ACP_HOME
 * (default D:\agenthub-acp on Windows).
 */
export function buildAcpLaunchSpec(
  platform: AgentPlatform,
  opts: AcpLaunchOptions = {},
): AcpLaunchSpec {
  // Controlled local ACP program used by tests/acceptance when a real agent is
  // unavailable. Never set in production.
  const testAgent = process.env.AGENTHUB_ACP_TEST_AGENT
  if (testAgent) {
    return {
      platform,
      command: process.execPath,
      args: [testAgent],
      env: {},
      preferredSystemPromptDelivery: 'system',
    }
  }

  if (platform === 'opencode') {
    const executable = resolveOpenCodeExecutable()
    if (!executable) {
      throw new AcpUnavailableError(
        platform,
        'ACP_EXECUTABLE_MISSING',
        '未找到 opencode 可执行文件；ACP 模式需要本机已安装 OpenCode CLI。',
      )
    }
    return {
      platform,
      command: executable,
      args: ['acp'],
      env: buildOpenCodeAcpEnv(opts),
      preferredSystemPromptDelivery: 'user',
    }
  }

  const entry = acpAgentEntryPath(platform)
  if (!existsSync(entry)) {
    throw new AcpUnavailableError(
      platform,
      'ACP_ADAPTER_MISSING',
      `未找到 ${platform} 的 ACP 转接程序：${entry}。请把它安装到 AGENTHUB_ACP_HOME。`,
    )
  }

  if (platform === 'claude-code') {
    const executable = resolveClaudeExecutable()
    if (!executable) {
      throw new AcpUnavailableError(
        platform,
        'ACP_EXECUTABLE_MISSING',
        '未找到 claude 可执行文件；无法通过 CLAUDE_CODE_EXECUTABLE 复用现有 Claude Code。',
      )
    }
    const env: Record<string, string> = {
      CLAUDE_CODE_EXECUTABLE: executable,
      // AgentHub only implements documented ACP v1 behavior.
      CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
    }
    if (opts.apiKey) env.ANTHROPIC_API_KEY = opts.apiKey
    if (opts.baseUrl) env.ANTHROPIC_BASE_URL = opts.baseUrl
    return {
      platform,
      command: process.execPath,
      args: [entry],
      env,
      preferredSystemPromptDelivery: 'system',
    }
  }

  const executable = resolveCodexExecutable()
  if (!executable) {
    throw new AcpUnavailableError(
      platform,
      'ACP_EXECUTABLE_MISSING',
      '未找到 codex 可执行文件；设置 AGENTHUB_CODEX_PATH/CODEX_PATH 或安装 Codex CLI。',
    )
  }
  const env: Record<string, string> = { CODEX_PATH: executable }
  if (opts.apiKey) env.CODEX_API_KEY = opts.apiKey
  return {
    platform,
    command: process.execPath,
    args: [entry],
    env,
    preferredSystemPromptDelivery: 'system',
  }
}
