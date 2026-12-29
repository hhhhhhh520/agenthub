import { execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { dirname, isAbsolute, join, resolve } from 'path'
import type { McpServer } from '@agentclientprotocol/sdk'
import { loadExternalMcpServers, type ResolvedExternalMcpServer } from '@/lib/contracts/external-mcp'
import { getWorkspaceRoot } from '@/lib/contracts/workspace-config'

const WIN_EXECUTABLE_PRIORITY = ['.exe', '.cmd', '.bat', '.com'] as const

/** Pick the highest-priority Windows executable from `where.exe` stdout lines. */
export function pickWindowsExecutable(candidates: string[]): string | null {
  const cleaned = candidates.map(s => s.trim()).filter(Boolean)
  if (cleaned.length === 0) return null
  for (const ext of WIN_EXECUTABLE_PRIORITY) {
    const match = cleaned.find(item => item.toLowerCase().endsWith(ext))
    if (match) return match
  }
  return cleaned[0]
}

/**
 * Convert the legacy Claude-style `{ mcpServers: { name: {...} } }` JSON string
 * into ACP's documented `mcpServers` array. ACP requires absolute stdio
 * commands; Windows `.cmd` shims are wrapped with cmd.exe because ACP agents
 * spawn with `shell: false`.
 */
export function toAcpMcpServers(mcpConfig?: string): McpServer[] {
  if (!mcpConfig) return []
  let parsed: unknown
  try { parsed = JSON.parse(mcpConfig) } catch { return [] }
  const root = parsed as { mcpServers?: unknown }
  const raw = Array.isArray(root.mcpServers)
    ? root.mcpServers
    : root.mcpServers && typeof root.mcpServers === 'object'
      ? Object.entries(root.mcpServers).map(([name, value]) => ({ name, ...(value as object) }))
      : []

  const servers: McpServer[] = []
  for (const item of raw as Array<Record<string, unknown>>) {
    const name = typeof item.name === 'string' ? item.name : ''
    if (!name) continue
    const url = typeof item.url === 'string' ? item.url : ''
    if (url) {
      const headers = Object.entries((item.headers as Record<string, string> | undefined) || {})
        .map(([key, value]) => ({ name: key, value: String(value) }))
      servers.push({ type: 'http', name, url, headers })
      continue
    }
    const command = typeof item.command === 'string' ? item.command : ''
    if (!command) continue
    const args = Array.isArray(item.args) ? item.args.map(String) : []
    const envObject = (item.env as Record<string, string> | undefined) || {}
    const env = Object.entries(envObject).map(([key, value]) => ({ name: key, value: String(value) }))
    const absolute = absoluteCommand(command, args)
    servers.push({ name, command: absolute.command, args: absolute.args, env })
  }
  return servers
}

function absoluteCommand(command: string, args: string[]): { command: string; args: string[] } {
  if (command === 'node' || command === 'node.exe') return { command: process.execPath, args }
  let resolved = command
  if (!isAbsolute(resolved)) {
    try {
      const which = process.platform === 'win32' ? 'where.exe' : 'which'
      const lines = execFileSync(which, [command], {
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).toString().split(/\r?\n/)
      const found = process.platform === 'win32'
        ? pickWindowsExecutable(lines)
        : lines.map(s => s.trim()).find(Boolean)
      if (found) resolved = found
    } catch { /* fall through */ }
    if (!isAbsolute(resolved)) {
      const shim = join(dirname(process.execPath), process.platform === 'win32' ? 'npx.cmd' : 'npx')
      if (command === 'npx' || command === 'npx.cmd') resolved = shim
    }
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'
    const line = [resolved, ...args].map(quoteWindowsArg).join(' ')
    return { command: comspec, args: ['/d', '/s', '/c', line] }
  }
  return { command: resolved, args }
}

function resolveTsxCliPath(): string {
  // Resolved purely as a runtime child-process argument; keep opaque to Turbopack NFT/bundling.
  return resolve(/*turbopackIgnore: true*/ process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs')
}

function quoteWindowsArg(value: string): string {
  if (!/[\s"]/g.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}


/**
 * MCP 子进程的 cwd 是工作区，不是 AgentHub 进程 cwd。主进程的
 * `file:./dev.db` 若原样传给子进程会被相对到工作区；这里以主进程 cwd
 * 统一解析成绝对 file URL，非 file URL（libsql/http）原样传递。
 */
function resolveDatabaseUrl(): string {
  const configured = process.env.DATABASE_URL?.trim()
  if (!configured) return `file:${resolve(process.cwd(), 'dev.db')}`
  if (!configured.startsWith('file:')) return configured

  const rest = configured.slice('file:'.length)
  const queryIndex = rest.indexOf('?')
  const pathPart = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest
  const query = queryIndex >= 0 ? rest.slice(queryIndex) : ''
  if (!pathPart || isAbsolute(pathPart)) return configured

  return `file:${resolve(process.cwd(), pathPart)}${query}`
}

export interface BuildMCPConfigOptions {
  /** Bound task ID during DAG execution, enabling MCP `submit_task_result`. */
  taskId?: string
  /** Explicit workspace root override so MCP side-channel writes match the host runner. */
  workspaceRoot?: string
  /** Real repository root so U14 task worktrees still discover `<projectDir>/.agenthub/mcp.json`. */
  projectDir?: string
  /** Include opt-in global/project external MCP servers (defaults to true). */
  includeExternalMcp?: boolean
}

/**
 * 构造 Claude Code / ACP CLI 的 --mcp-config JSON 字符串
 * 每个 Agent 进程会启动自己的 MCP Server 实例，通过环境变量传入会话与任务信息
 */
export function buildMCPConfig(
  sessionId: string,
  agentName: string,
  workDir: string,
  opts?: BuildMCPConfigOptions,
): string {
  const isProd = process.env.NODE_ENV === 'production'
  const builtEntry = resolve(/*turbopackIgnore: true*/ process.cwd(), 'src', 'mcp-server', 'index.js')
  // Prisma 7 generates TS client imports (`src/generated/prisma/client.ts`), so
  // `next start` runs the TS MCP entry directly via Node + bundled `tsx/dist/cli.mjs`
  // unless a pre-built JS bundle exists. This bypasses `npx`/`where.exe`/`cmd.exe` on Windows.
  const useBuilt = isProd && existsSync(builtEntry)
  const command = process.execPath
  const args = useBuilt
    ? [builtEntry]
    : [resolveTsxCliPath(), resolve(/*turbopackIgnore: true*/ process.cwd(), 'src', 'mcp-server', 'index.ts')]

  const dbUrl = resolveDatabaseUrl()
  const workspaceRoot = opts?.workspaceRoot?.trim() || getWorkspaceRoot()

  const env: Record<string, string> = {
    AGENTHUB_SESSION_ID: sessionId,
    AGENTHUB_AGENT_NAME: agentName,
    AGENTHUB_WORK_DIR: workDir,
    AGENTHUB_WORKSPACE_ROOT: workspaceRoot,
    DATABASE_URL: dbUrl,
    ...(opts?.taskId?.trim() ? { AGENTHUB_TASK_ID: opts.taskId.trim() } : {}),
  }

  let externalServers: Record<string, ResolvedExternalMcpServer> = {}
  if (opts?.includeExternalMcp !== false) {
    const loaded = loadExternalMcpServers({
      projectDir: opts?.projectDir ?? workDir,
      workDir,
      workspaceRoot,
    })
    for (const warning of loaded.warnings) {
      console.warn(warning)
    }
    externalServers = loaded.servers
  }

  const config = {
    mcpServers: {
      ...externalServers,
      // Built-in `agenthub` server always takes precedence and can never be shadowed.
      agenthub: {
        command,
        args,
        env,
      },
    },
  }
  return JSON.stringify(config)
}
