import { existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import type { AgentPlatform } from './types'
import {
  acpAgentEntryPath,
  resolveClaudeExecutable,
  resolveCodexExecutable,
  resolveOpenCodeExecutable,
} from '@/lib/cli-detect'
import { getWorkspaceRoot } from '@/lib/contracts/workspace-config'
import { buildOpenCodePermissionConfig } from './opencode-permissions'
import { buildOpencodeProviderConfig } from './opencode-config'
import { assertSafeBaseUrl, claudeSettingsEnv } from './claude-code-env'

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
  /** Env overrides passed to `buildSanitizedChildEnv` (`undefined` explicitly strips inherited host vars). */
  env: Record<string, string | undefined>
  /** How this adapter can receive the role/system prompt in ACP v1. */
  preferredSystemPromptDelivery: 'system' | 'user'
  /** Provider-resolved model id injected through platform config. */
  defaultModel?: string
  /** OpenCode primary agent selected after session creation/resume. */
  agentMode?: string
}

export interface AcpLaunchOptions {
  apiKey?: string
  baseUrl?: string
  model?: string
  permissionMode?: string
  allowedTools?: string[]
  disallowedTools?: string[]
  systemPrompt?: string
}

export interface ClaudeAcpSessionOptions {
  apiKey?: string
  baseUrl?: string
  model?: string
  allowedTools?: string[]
  disallowedTools?: string[]
}

/**
 * Claude ACP exposes provider settings and built-in tool selection through
 * `_meta.claudeCode.options` (claude-agent-acp 0.109.1). Keeping this per
 * session avoids writing secrets to disk and prevents user settings.json
 * from silently overriding AgentHub's provider route.
 */
export function buildClaudeSessionMeta(opts: ClaudeAcpSessionOptions = {}): Record<string, unknown> {
  const env: Record<string, string> = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' }
  const providerEnv = claudeSettingsEnv({ baseUrl: opts.baseUrl, apiKey: opts.apiKey, model: opts.model })
  if (providerEnv) Object.assign(env, providerEnv)

  const settings: Record<string, unknown> = { env }
  const permissions: { allow?: string[]; deny?: string[] } = {}
  if (opts.allowedTools?.length) permissions.allow = [...opts.allowedTools]
  if (opts.disallowedTools?.length) permissions.deny = [...opts.disallowedTools]
  if (permissions.allow || permissions.deny) settings.permissions = permissions

  const options: Record<string, unknown> = { settings }
  if (opts.allowedTools?.length) options.tools = [...opts.allowedTools]
  if (opts.disallowedTools?.length) options.disallowedTools = [...opts.disallowedTools]
  return { claudeCode: { options } }
}

export interface OpenCodeAcpConfig {
  config: Record<string, unknown>
  defaultModel?: string
  agentMode?: string
}

/**
 * OpenCode reads OPENCODE_CONFIG_CONTENT at ACP startup. One inline config
 * carries the per-agent provider route, the primary agent's real system prompt
 * and the permission boundary, without writing into the user's project.
 */
export function buildOpenCodeAcpConfig(opts: AcpLaunchOptions = {}): OpenCodeAcpConfig {
  const provider = buildOpencodeProviderConfig({ baseUrl: opts.baseUrl, apiKey: opts.apiKey, model: opts.model })
  const hasSystemPrompt = !!opts.systemPrompt?.trim()

  // Always emit `permission` so headless/discussion/background OpenCode turns
  // (`permissionMode === undefined`) explicitly deny edit/bash instead of
  // falling back to OpenCode's default allow-all behavior.
  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    permission: buildOpenCodePermissionConfig(opts.allowedTools, opts.permissionMode),
  }
  let defaultModel: string | undefined
  let agentMode: string | undefined
  if (provider) {
    Object.assign(config, provider)
    defaultModel = provider.model as string
  }
  if (hasSystemPrompt) {
    agentMode = 'agenthub'
    config.default_agent = agentMode
    config.agents = {
      agenthub: { mode: 'primary', system: opts.systemPrompt },
    }
  }
  return { config, defaultModel, agentMode }
}

export function buildOpenCodeAcpEnv(opts: AcpLaunchOptions = {}): Record<string, string> {
  const { config } = buildOpenCodeAcpConfig(opts)
  return Object.keys(config).length > 0
    ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    : {}
}

/**
 * Keep OpenCode subtasks isolated from host-level rules/MCP/plugins. Pointing
 * XDG_CONFIG_HOME at a managed directory under the AgentHub workspace root
 * preserves the user's data/state/cache (and free-model auth) while hiding
 * ~/.config/opencode/{AGENTS.md,opencode.json}. Set
 * AGENTHUB_OPENCODE_INHERIT_USER_CONFIG=on as an explicit escape hatch.
 */
export function buildOpenCodeIsolationEnv(): Record<string, string | undefined> {
  const inherit = (process.env.AGENTHUB_OPENCODE_INHERIT_USER_CONFIG || '').trim().toLowerCase()
  if (inherit === 'on' || inherit === '1' || inherit === 'true') return {}
  const configHome = join(getWorkspaceRoot(), '.opencode-isolated-config')
  try {
    mkdirSync(configHome, { recursive: true })
  } catch (err) {
    console.warn('[acp] 无法创建 OpenCode 隔离配置目录:', err instanceof Error ? err.message : String(err))
  }
  return {
    XDG_CONFIG_HOME: configHome,
    OPENCODE_CONFIG: undefined,
    OPENCODE_CONFIG_DIR: undefined,
    OPENCODE_CONFIG_CONTENT: undefined,
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FILEWATCHER: '1',
  }
}

const CODEX_SHELL_TOOLS = new Set(['bash', 'execute', 'shell'])
const CODEX_READ_TOOLS = new Set(['read', 'glob', 'grep', 'list', 'ls'])
const CODEX_WEB_TOOLS = new Set(['webfetch', 'websearch', 'web_search'])

/**
 * Codex has no ACP field for an arbitrary built-in tool whitelist. Map the
 * common AgentHub policies onto its config: shell/web toggles plus the existing
 * read-only/workspace modes. Read/search stay shell-backed because Codex has no
 * separate Read/Glob/Grep tools; arbitrary subsets remain a documented gap.
 */
export function buildCodexAcpEnv(opts: AcpLaunchOptions = {}): Record<string, string> {
  const allowed = opts.allowedTools?.length ? opts.allowedTools.map(t => t.toLowerCase()) : undefined
  const denied = new Set((opts.disallowedTools || []).map(t => t.toLowerCase()))
  if (!allowed && denied.size === 0) return {}

  const shellDenied = [...CODEX_SHELL_TOOLS].some(tool => denied.has(tool))
  const webDenied = [...CODEX_WEB_TOOLS].some(tool => denied.has(tool))
  const shellAllowed = allowed
    ? allowed.some(tool => CODEX_SHELL_TOOLS.has(tool) || CODEX_READ_TOOLS.has(tool))
    : !shellDenied
  const webAllowed = allowed ? allowed.some(tool => CODEX_WEB_TOOLS.has(tool)) : !webDenied

  return {
    CODEX_CONFIG: JSON.stringify({
      features: { shell_tool: shellAllowed },
      web_search: webAllowed ? 'cached' : 'disabled',
      tools: { web_search: webAllowed },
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
      agentMode: opts.systemPrompt ? 'agenthub' : undefined,
      defaultModel: opts.baseUrl && opts.apiKey && opts.model ? `anthropic/${opts.model}` : undefined,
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
    const built = buildOpenCodeAcpConfig(opts)
    return {
      platform,
      command: executable,
      args: ['acp'],
      env: {
        ...buildOpenCodeIsolationEnv(),
        ...(Object.keys(built.config).length > 0
          ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(built.config) }
          : {}),
      },
      preferredSystemPromptDelivery: 'user',
      defaultModel: built.defaultModel,
      agentMode: built.agentMode,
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
    if (opts.baseUrl) {
      assertSafeBaseUrl(opts.baseUrl)
      env.ANTHROPIC_BASE_URL = opts.baseUrl
    }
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
  const env: Record<string, string> = { CODEX_PATH: executable, ...buildCodexAcpEnv(opts) }
  if (opts.apiKey) env.CODEX_API_KEY = opts.apiKey
  if (process.platform === 'win32' && !process.env.PYTEST_ADDOPTS?.includes('cacheprovider')) {
    env.PYTEST_ADDOPTS = [process.env.PYTEST_ADDOPTS, '-p no:cacheprovider'].filter(Boolean).join(' ')
  }
  return {
    platform,
    command: process.execPath,
    args: [entry],
    env,
    preferredSystemPromptDelivery: 'system',
  }
}
