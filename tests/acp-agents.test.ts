import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'path'
import { buildAcpLaunchSpec, buildOpenCodeAcpEnv } from '../src/lib/adapter/acp-agents'

afterEach(() => {
  delete process.env.AGENTHUB_ACP_TEST_AGENT
  delete process.env.AGENTHUB_ACP_HOME
})

describe('buildAcpLaunchSpec', () => {
  it('uses the controlled local ACP program when the test hook is set', () => {
    process.env.AGENTHUB_ACP_TEST_AGENT = 'C:\\fake\\agent.mjs'
    const spec = buildAcpLaunchSpec('codex')
    expect(spec.command).toBe(process.execPath)
    expect(spec.args).toEqual(['C:\\fake\\agent.mjs'])
    expect(spec.platform).toBe('codex')
  })

  it('fails clearly when an ACP adapter runtime is missing from AGENTHUB_ACP_HOME', () => {
    process.env.AGENTHUB_ACP_HOME = join('C:\\', 'definitely-missing-acp-home')
    expect(() => buildAcpLaunchSpec('claude-code')).toThrow(/ACP 转接程序/)
    expect(() => buildAcpLaunchSpec('codex')).toThrow(/ACP 转接程序/)
  })

  it('injects the shared permission model into OpenCode ACP', () => {
    expect(buildOpenCodeAcpEnv({})).toEqual({})
    const def = JSON.parse(buildOpenCodeAcpEnv({ permissionMode: 'default', allowedTools: ['Read', 'Edit'] }).OPENCODE_CONFIG_CONTENT)
    expect(def.permission.edit).toBe('ask')
    expect(def.permission.bash).toBe('deny')
    expect(def.permission.read).toEqual({
      '*': 'allow',
      '*.env': 'ask',
      '*.env.*': 'ask',
      '*.env.example': 'allow',
    })

    const auto = JSON.parse(buildOpenCodeAcpEnv({ permissionMode: 'auto', allowedTools: ['Read', 'Edit'] }).OPENCODE_CONFIG_CONTENT)
    expect(auto.permission.edit).toBe('allow')
    expect(auto.permission.bash).toBe('deny')
  })
})
