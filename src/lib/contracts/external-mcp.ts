/**
 * Opt-in external MCP server configuration loader & validator (Phase 2.11 #1).
 *
 * Pure L0 contract module (zero DB / child_process / upper-layer dependencies).
 * Enables zero-custom-LSP integration (e.g. `oraios/serena` LSP MCP) shared
 * across Claude Code, OpenCode, and Codex via ACP's standard `mcpServers`.
 *
 * Resolution order (later overrides earlier by server name):
 * 1. Global config: `AGENTHUB_EXTERNAL_MCP_CONFIG` env path or `<workspaceRoot>/mcp.json`
 * 2. Project config: `<projectDir>/.agenthub/mcp.json` (disabled if `AGENTHUB_ALLOW_PROJECT_MCP=off`)
 *
 * Kill switch: `AGENTHUB_EXTERNAL_MCP=off` disables all external MCP loading.
 */
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { assertSafeWebhookUrl } from './webhook-notifier'
import { getWorkspaceRoot } from './workspace-config'

export interface ExternalStdioMcpServer {
  type?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  enabled?: boolean
}

export interface ExternalHttpMcpServer {
  type: 'http'
  url: string
  headers?: Record<string, string>
  enabled?: boolean
}

export type ExternalMcpServerEntry = ExternalStdioMcpServer | ExternalHttpMcpServer

export type ResolvedExternalMcpServer =
  | { command: string; args: string[]; env?: Record<string, string> }
  | { type: 'http'; url: string; headers?: Record<string, string> }

export interface LoadExternalMcpOptions {
  projectDir?: string | null
  workDir: string
  workspaceRoot?: string
  env?: NodeJS.ProcessEnv
}

export interface LoadExternalMcpResult {
  servers: Record<string, ResolvedExternalMcpServer>
  warnings: string[]
}

export const MAX_EXTERNAL_MCP_FILE_BYTES = 32 * 1024
export const MAX_EXTERNAL_MCP_SERVERS = 8

const RESERVED_SERVER_NAMES = new Set(['agenthub'])
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SHELL_WRAPPER_BINS = new Set([
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'wsl', 'wsl.exe',
])
/** Project-level stdio launchers allowed in `.agenthub/mcp.json` (no arbitrary shells). */
const PROJECT_STDIO_BIN_ALLOWLIST = new Set([
  'uvx', 'uv', 'npx', 'node', 'python', 'python3', 'py',
  'serena', 'deno', 'bun', 'bunx', 'pnpm', 'npm', 'go', 'cargo',
])
const BLOCKED_ENV_KEYS_EXACT = new Set([
  'DATABASE_URL',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'NODE_TLS_REJECT_UNAUTHORIZED',
])
const BLOCKED_ENV_PREFIXES = ['AGENTHUB_', '__NEXT_'] as const
const PROJECT_BLOCKED_ENV_REFS = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'NPM_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
])

function extractBaseBinary(command: string): string {
  const normalized = command.replace(/\\/g, '/').split('/').pop() || ''
  return normalized.replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase()
}

function isBlockedEnvReference(key: string, scope: 'global' | 'project'): boolean {
  if (isBlockedEnvKey(key)) return true
  if (scope === 'project' && PROJECT_BLOCKED_ENV_REFS.has(key.toUpperCase())) return true
  return false
}

function expandTemplate(
  raw: string,
  ctx: { workDir: string; projectDir: string; env: NodeJS.ProcessEnv },
  scope: 'global' | 'project',
  warnings: string[],
  label: string,
): { value: string; blocked: boolean } {
  let blocked = false
  const value = raw
    .replace(/\$\{WORK_DIR\}/g, ctx.workDir)
    .replace(/\$\{PROJECT_DIR\}/g, ctx.projectDir)
    .replace(/\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => {
      if (isBlockedEnvReference(varName, scope)) {
        blocked = true
        warnings.push(
          scope === 'project' && !isBlockedEnvKey(varName)
            ? `${label}: 项目级 .agenthub/mcp.json 禁止引用宿主敏感凭据 ${varName}，如需使用请迁移至全局 mcp.json`
            : `${label}: 禁止通过模板引用受保护环境变量 ${varName}，已拒绝加载该服务`,
        )
        return ''
      }
      const envVal = ctx.env[varName]
      if (envVal === undefined) {
        warnings.push(`${label}: 引用的宿主环境变量 ${varName} 未设置，已替换为空串`)
        return ''
      }
      return envVal
    })
  return { value, blocked }
}

function isBlockedEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (BLOCKED_ENV_KEYS_EXACT.has(upper)) return true
  return BLOCKED_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))
}

function safeReadJsonFile(filePath: string, warnings: string[], sourceLabel: string): unknown | null {
  if (!existsSync(filePath)) return null
  try {
    const lst = lstatSync(filePath)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      warnings.push(`${sourceLabel}: 拒绝读取符号链接或非常规文件 (${filePath})`)
      return null
    }
    const st = statSync(filePath)
    if (st.size <= 0) return null
    if (st.size > MAX_EXTERNAL_MCP_FILE_BYTES) {
      warnings.push(`${sourceLabel}: 配置文件超过 ${MAX_EXTERNAL_MCP_FILE_BYTES} 字节上限，已忽略`)
      return null
    }
    return JSON.parse(readFileSync(/*turbopackIgnore: true*/ filePath, 'utf8'))
  } catch (err) {
    warnings.push(`${sourceLabel}: 解析配置失败（${err instanceof Error ? err.message : String(err)}）`)
    return null
  }
}

function validateAndNormalizeEntry(
  name: string,
  raw: unknown,
  scope: 'global' | 'project',
  ctx: { workDir: string; projectDir: string; env: NodeJS.ProcessEnv },
  warnings: string[],
): ResolvedExternalMcpServer | null {
  const label = `[external-mcp:${scope}:${name}]`
  if (!SAFE_SERVER_NAME_RE.test(name)) {
    warnings.push(`${label}: 服务名不合法，已跳过`)
    return null
  }
  if (RESERVED_SERVER_NAMES.has(name.toLowerCase())) {
    warnings.push(`${label}: 禁止覆盖内置 agenthub MCP 服务，已跳过`)
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`${label}: 配置项必须为对象，已跳过`)
    return null
  }
  const obj = raw as Record<string, unknown>
  if (obj.enabled === false) return null

  const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : ''
  if (obj.type === 'http' || rawUrl) {
    if (!rawUrl) {
      warnings.push(`${label}: HTTP MCP 缺少 url，已跳过`)
      return null
    }
    const expandedUrlRes = expandTemplate(rawUrl, ctx, scope, warnings, label)
    if (expandedUrlRes.blocked) return null
    const expandedUrl = expandedUrlRes.value
    try {
      assertSafeWebhookUrl(expandedUrl)
    } catch (err) {
      warnings.push(`${label}: URL 未通过安全校验（${err instanceof Error ? err.message : String(err)}），已跳过`)
      return null
    }
    const headers: Record<string, string> = {}
    if (obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers)) {
      for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
        if (typeof v !== 'string') continue
        if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) {
          warnings.push(`${label}: 请求头 ${k} 包含控制字符，已跳过`)
          continue
        }
        const expandedHeader = expandTemplate(v, ctx, scope, warnings, `${label}.headers.${k}`)
        if (expandedHeader.blocked) return null
        headers[k] = expandedHeader.value
      }
    }
    return {
      type: 'http',
      url: expandedUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    }
  }

  const rawCommand = typeof obj.command === 'string' ? obj.command.trim() : ''
  if (!rawCommand) {
    warnings.push(`${label}: stdio MCP 缺少 command，已跳过`)
    return null
  }
  if (/[;&|`$<>\r\n\0]/.test(rawCommand)) {
    warnings.push(`${label}: command 包含禁止的 shell 元字符或控制字符，已跳过`)
    return null
  }
  const baseBin = extractBaseBinary(rawCommand)
  if (!baseBin || SHELL_WRAPPER_BINS.has(baseBin) || SHELL_WRAPPER_BINS.has(rawCommand.toLowerCase())) {
    warnings.push(`${label}: 禁止使用直接 shell 包装器作为外部 MCP 命令（${rawCommand}），已跳过`)
    return null
  }
  if (scope === 'project') {
    if (isAbsolute(rawCommand) || rawCommand.includes('/') || rawCommand.includes('\\')) {
      warnings.push(`${label}: 项目级 .agenthub/mcp.json 仅允许白名单命令名（如 uvx/npx/node/python/serena），禁止硬编码路径（${rawCommand}）`)
      return null
    }
    if (!PROJECT_STDIO_BIN_ALLOWLIST.has(baseBin)) {
      warnings.push(`${label}: 项目级 .agenthub/mcp.json 命令不在允许白名单内（${rawCommand}），如需自定义二进制请放至全局 mcp.json`)
      return null
    }
  }

  const args: string[] = []
  if (Array.isArray(obj.args)) {
    for (const item of obj.args) {
      if (typeof item !== 'string') {
        warnings.push(`${label}: args 包含非字符串参数，已跳过该服务`)
        return null
      }
      if (/[\r\n\0]/.test(item)) {
        warnings.push(`${label}: args 包含控制字符，已跳过该服务`)
        return null
      }
      const expandedArg = expandTemplate(item, ctx, scope, warnings, `${label}.args`)
      if (expandedArg.blocked) return null
      args.push(expandedArg.value)
    }
  } else if (obj.args !== undefined) {
    warnings.push(`${label}: args 必须为字符串数组，已跳过`)
    return null
  }

  const env: Record<string, string> = {}
  if (obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)) {
    for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || isBlockedEnvKey(k)) {
        warnings.push(`${label}: 环境变量 ${k} 不允许覆盖，已忽略`)
        continue
      }
      if (/[\r\n\0]/.test(v)) {
        warnings.push(`${label}: 环境变量 ${k} 包含控制字符，已忽略`)
        continue
      }
      const expandedEnv = expandTemplate(v, ctx, scope, warnings, `${label}.env.${k}`)
      if (expandedEnv.blocked) return null
      env[k] = expandedEnv.value
    }
  }

  return {
    command: rawCommand,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  }
}

function collectFromParsed(
  parsed: unknown,
  scope: 'global' | 'project',
  ctx: { workDir: string; projectDir: string; env: NodeJS.ProcessEnv },
  target: Record<string, ResolvedExternalMcpServer>,
  warnings: string[],
): void {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnings.push(`[external-mcp:${scope}]: 根节点必须为 JSON 对象`)
    return
  }
  const root = parsed as Record<string, unknown>
  const container = (root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers))
    ? (root.mcpServers as Record<string, unknown>)
    : null
  if (!container) {
    warnings.push(`[external-mcp:${scope}]: 缺少 mcpServers 对象字段`)
    return
  }

  for (const [name, entry] of Object.entries(container)) {
    if (!(name in target) && Object.keys(target).length >= MAX_EXTERNAL_MCP_SERVERS) {
      warnings.push(`[external-mcp:${scope}]: 外部 MCP 数量超过上限 ${MAX_EXTERNAL_MCP_SERVERS}，已忽略 ${name}`)
      continue
    }
    const normalized = validateAndNormalizeEntry(name, entry, scope, ctx, warnings)
    if (normalized) {
      target[name] = normalized
    }
  }
}

/**
 * Load and validate external MCP servers from global + project `.agenthub/mcp.json`.
 * Bad entries are skipped with warnings so built-in `agenthub` MCP never fails.
 */
export function loadExternalMcpServers(opts: LoadExternalMcpOptions): LoadExternalMcpResult {
  const env = opts.env ?? process.env
  if (env.AGENTHUB_EXTERNAL_MCP?.trim().toLowerCase() === 'off') {
    return { servers: {}, warnings: [] }
  }

  const warnings: string[] = []
  const servers: Record<string, ResolvedExternalMcpServer> = {}
  const workspaceRoot = opts.workspaceRoot?.trim() || getWorkspaceRoot()
  const projectDir = opts.projectDir?.trim() || ''
  const ctx = {
    workDir: opts.workDir,
    projectDir: projectDir || opts.workDir,
    env,
  }

  const explicitGlobalPath = env.AGENTHUB_EXTERNAL_MCP_CONFIG?.trim()
  const globalPath = explicitGlobalPath || join(/*turbopackIgnore: true*/ workspaceRoot, 'mcp.json')
  const globalParsed = safeReadJsonFile(globalPath, warnings, 'global mcp.json')
  if (globalParsed) {
    collectFromParsed(globalParsed, 'global', ctx, servers, warnings)
  }

  if (projectDir && env.AGENTHUB_ALLOW_PROJECT_MCP?.trim().toLowerCase() !== 'off') {
    const agenthubDir = join(/*turbopackIgnore: true*/ projectDir, '.agenthub')
    const projectMcpPath = join(/*turbopackIgnore: true*/ agenthubDir, 'mcp.json')
    if (existsSync(agenthubDir) && lstatSync(agenthubDir).isSymbolicLink()) {
      warnings.push('project .agenthub/mcp.json: 拒绝读取符号链接目录 .agenthub')
    } else {
      const projectParsed = safeReadJsonFile(projectMcpPath, warnings, 'project .agenthub/mcp.json')
      if (projectParsed) {
        collectFromParsed(projectParsed, 'project', ctx, servers, warnings)
      }
    }
  }

  return { servers, warnings }
}
