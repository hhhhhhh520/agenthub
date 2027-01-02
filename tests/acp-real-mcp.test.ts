import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AcpAdapter } from '../src/lib/adapter/acp-adapter'
import { buildMCPConfig } from '../src/lib/mcp-config'

const enabled = process.env.AGENTHUB_ACP_REAL === '1' && process.env.AGENTHUB_ACP_REAL_MCP === '1'

describe.skipIf(!enabled)('ACP real smoke with MCP: claude-code', () => {
  it('starts with the AgentHub MCP server and answers', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agenthub-acp-mcp-'))
    const adapter = new AcpAdapter()
    try {
      await adapter.connect({
        platform: 'claude-code',
        workDir,
        chatSessionId: `mcp-smoke-${Date.now()}`,
        agentId: 'mcp-smoke',
        permissionMode: 'default',
        mcpServers: buildMCPConfig('mcp-smoke', 'Orchestrator', workDir),
      })
      const texts: string[] = []
      for await (const chunk of adapter.send({
        prompt: '请只回复 ACP_MCP_OK，不要调用任何工具。',
        systemPrompt: '你是一个连接冒烟测试助手。',
      })) {
        if (chunk.type === 'text') texts.push(chunk.content)
      }
      expect(texts.join('')).toMatch(/ACP_MCP_OK/)
    } finally {
      await adapter.close()
      try { rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch {}
    }
  }, 180_000)
})
