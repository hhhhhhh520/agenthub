import { describe, it, expect, vi, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { buildMCPConfig, toAcpMcpServer } from '../src/lib/mcp-config'

afterEach(() => vi.unstubAllEnvs())

type StdioServer = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }

function getAgentHubServer(servers: ReturnType<typeof buildMCPConfig>): StdioServer {
  const found = servers.find(s => s.name === 'agenthub')
  expect(found).toBeDefined()
  return found as StdioServer
}

function envOf(server: StdioServer): Record<string, string> {
  return Object.fromEntries(server.env.map(e => [e.name, e.value]))
}

describe('buildMCPConfig', () => {
  it('should return structured ACP McpServer[] directly with agenthub server', () => {
    const servers = buildMCPConfig('sess-123', '前端工程师', '/tmp/work', { includeExternalMcp: false })
    expect(Array.isArray(servers)).toBe(true)
    const server = getAgentHubServer(servers)
    expect(server.command).toBeDefined()
    expect(isAbsolute(server.command)).toBe(true)
    expect(server.args).toBeInstanceOf(Array)
  })

  it('should pass session env variables', () => {
    const server = getAgentHubServer(buildMCPConfig('sess-abc', '后端工程师', '/projects/my-app', { includeExternalMcp: false }))
    const env = envOf(server)
    expect(env.AGENTHUB_SESSION_ID).toBe('sess-abc')
    expect(env.AGENTHUB_AGENT_NAME).toBe('后端工程师')
    expect(env.AGENTHUB_WORK_DIR).toBe('/projects/my-app')
  })

  it('should use direct node + bundled tsx cli in dev and production (no npx/cmd.exe)', () => {
    for (const mode of ['development', 'production']) {
      vi.stubEnv('NODE_ENV', mode)
      const server = getAgentHubServer(buildMCPConfig('s', 'a', '.', { includeExternalMcp: false }))
      expect(server.command).toBe(process.execPath)
      expect(server.args[0]).toMatch(/tsx[\\/]dist[\\/]cli\.mjs$/)
      expect(server.args[1]).toMatch(/src[\\/]mcp-server[\\/]index\.ts$/)
      expect(existsSync(server.args[0])).toBe(true)
      vi.unstubAllEnvs()
    }
  })

  it('P3 #28: 未配置 DATABASE_URL 时回退到主进程 cwd 的绝对 dev.db', () => {
    vi.stubEnv('DATABASE_URL', '')
    const server = getAgentHubServer(buildMCPConfig('s', 'a', '/some/work', { includeExternalMcp: false }))
    expect(envOf(server).DATABASE_URL).toBe(`file:${resolve(process.cwd(), 'dev.db')}`)
  })

  it('P3 #28: 相对 file DATABASE_URL 以主进程 cwd 解析为绝对路径', () => {
    vi.stubEnv('DATABASE_URL', 'file:./data/agenthub.db')
    const server = getAgentHubServer(buildMCPConfig('s', 'a', '/some/work', { includeExternalMcp: false }))
    const dbUrl = envOf(server).DATABASE_URL
    expect(dbUrl).toBe(`file:${resolve(process.cwd(), 'data/agenthub.db')}`)
    expect(isAbsolute(dbUrl.slice('file:'.length))).toBe(true)
  })

  it('P3 #28: 绝对 file URL 与非 file URL 原样传递', () => {
    const absolute = `file:${resolve(process.cwd(), 'absolute.db')}`
    vi.stubEnv('DATABASE_URL', absolute)
    let server = getAgentHubServer(buildMCPConfig('s', 'a', '.', { includeExternalMcp: false }))
    expect(envOf(server).DATABASE_URL).toBe(absolute)

    vi.stubEnv('DATABASE_URL', 'libsql://example.turso.io')
    server = getAgentHubServer(buildMCPConfig('s', 'a', '.', { includeExternalMcp: false }))
    expect(envOf(server).DATABASE_URL).toBe('libsql://example.turso.io')
  })
})

describe('toAcpMcpServer', () => {
  it('converts HTTP server definitions with headers array', () => {
    const server = toAcpMcpServer('docs', {
      type: 'http',
      url: 'https://mcp.example.com',
      headers: { Authorization: 'Bearer x' },
    })
    expect(server).toEqual({
      type: 'http',
      name: 'docs',
      url: 'https://mcp.example.com',
      headers: [{ name: 'Authorization', value: 'Bearer x' }],
    })
  })

  it('returns null for empty name', () => {
    expect(toAcpMcpServer('', { type: 'http', url: 'https://mcp.example.com' })).toBeNull()
  })
})
