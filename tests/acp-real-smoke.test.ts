import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AcpAdapter } from '../src/lib/adapter/acp-adapter'
import type { AgentPlatform } from '../src/lib/adapter/types'

const enabled = process.env.AGENTHUB_ACP_REAL === '1'
const platform = (process.env.AGENTHUB_ACP_REAL_PLATFORM || 'opencode') as AgentPlatform

/**
 * Opt-in real-agent smoke test:
 *   AGENTHUB_ACP_REAL=1 AGENTHUB_ACP_REAL_PLATFORM=opencode npx vitest run tests/acp-real-smoke.test.ts
 *
 * It intentionally asks for a tiny text-only answer. Full task/verification
 * acceptance lives in docs/reports/2026-11-22-acp-three-agent-acceptance/.
 */
describe.skipIf(!enabled)(`ACP real smoke: ${platform}`, () => {
  it('starts, streams a short answer and closes cleanly', async () => {
    const workDir = mkdtempSync(join(tmpdir(), `agenthub-acp-real-${platform}-`))
    const adapter = new AcpAdapter()
    try {
      await adapter.connect({
        platform,
        workDir,
        chatSessionId: `real-smoke-${platform}-${Date.now()}`,
        agentId: 'real-smoke',
        permissionMode: 'default',
        model: process.env.AGENTHUB_ACP_REAL_MODEL || undefined,
      })
      const texts: string[] = []
      let session: string | undefined
      for await (const chunk of adapter.send({
        prompt: '请只回复 ACP_OK，不要调用任何工具，也不要写文件。',
        systemPrompt: '你是一个连接冒烟测试助手。',
      })) {
        if (chunk.type === 'text') texts.push(chunk.content)
        if (chunk.type === 'session') session = chunk.content
      }
      expect(session).toMatch(/^acp:v1:/)
      expect(texts.join('')).toMatch(/ACP_OK/)
    } finally {
      await adapter.close()
      try {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch {
        // Codex may keep the cwd briefly after app-server shutdown; the OS
        // temp cleaner can remove it later.
      }
    }
  }, 180_000)
})
