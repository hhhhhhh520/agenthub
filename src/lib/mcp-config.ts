import { execFileSync } from 'child_process'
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
 * Convert a single structured MCP server definition (stdio or http) into an
 * ACP `McpServer` entry. ACP requires absolute stdio commands; Windows `.cmd`
 * shims are wrapped with cmd.exe because ACP agents spawn with `shell: false`.
 */
export function toAcpMcpServer(name: string, item: ResolvedExternalMcpServer): McpServer | null {
  if (!name) return null
  if ('url' in item) {
    const headers = Object.entries(item.headers || {})
      .map(([key, value]) => ({ name: key, value: String(value) }))
    return { type: 'http', name, url: item.url, headers }
  }
  const command = item.command
  if (!command) return null
  const args = Array.isArray(item.args) ? item.args.map(String) : []
  const env = Object.entries(item.env || {})
    .map(([key, value]) => ({ name: key, value: String(value) }))
  const absolute = absoluteCommand(command, args)
  return { name, command: absolute.command, args: absolute.args, env }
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
 * 构造 ACP `session/new` 所需的 `McpServer[]` 数组（直接输出结构化数组，无 JSON 序列化往返）。
 * 每个 Agent 进程会启动自己的内置 `agenthub` MCP Server 实例，并合并可选外部 MCP Server。
 */
export function buildMCPConfig(
  sessionId: string,
  agentName: string,
  workDir: string,
  opts?: BuildMCPConfigOptions,
): McpServer[] {
  // Prisma 7 generates TS client imports (`src/generated/prisma/client.ts`), so
  // both dev and production run the TS MCP entry directly via Node + bundled
  // `tsx/dist/cli.mjs` (bypassing `npx`/`where.exe`/`cmd.exe` on Windows).
  const command = process.execPath
  const args = [resolveTsxCliPath(), resolve(/*turbopackIgnore: true*/ process.cwd(), 'src', 'mcp-server', 'index.ts')]

  const dbUrl = resolveDatabaseUrl()
  const workspaceRoot = resolve(opts?.workspaceRoot?.trim() || getWorkspaceRoot())

  const env: Record<string, string> = {
    AGENTHUB_SESSION_ID: sessionId,
    AGENTHUB_AGENT_NAME: agentName,
    AGENTHUB_WORK_DIR: workDir,
    AGENTHUB_WORKSPACE_ROOT: workspaceRoot,
    DATABASE_URL: dbUrl,
    ...(opts?.taskId?.trim() ? { AGENTHUB_TASK_ID: opts.taskId.trim() } : {}),
  }

  const servers: McpServer[] = []
  if (opts?.includeExternalMcp !== false) {
    const loaded = loadExternalMcpServers({
      projectDir: opts?.projectDir ?? workDir,
      workDir,
      workspaceRoot,
    })
    for (const warning of loaded.warnings) {
      console.warn(warning)
    }
    for (const [name, entry] of Object.entries(loaded.servers)) {
      if (name === 'agenthub') continue
      const converted = toAcpMcpServer(name, entry)
      if (converted) servers.push(converted)
    }
  }

  // Built-in `agenthub` server always takes precedence and can never be shadowed.
  servers.push({
    name: 'agenthub',
    command,
    args,
    env: Object.entries(env).map(([name, value]) => ({ name, value })),
  })
  return servers
}
