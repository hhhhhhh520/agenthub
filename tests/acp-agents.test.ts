import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'path'
import { buildAcpLaunchSpec, buildClaudeSessionMeta, buildCodexAcpEnv, buildOpenCodeAcpConfig, buildOpenCodeAcpEnv, buildOpenCodeIsolationEnv } from '../src/lib/adapter/acp-agents'

const tempRoots: string[] = []
afterEach(() => {
  delete process.env.AGENTHUB_ACP_TEST_AGENT
  delete process.env.AGENTHUB_ACP_HOME
  delete process.env.AGENTHUB_OPENCODE_PATH
  delete process.env.AGENTHUB_OPENCODE_INHERIT_USER_CONFIG
  delete process.env.AGENTHUB_WORKSPACE_ROOT
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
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

  it('builds Claude session settings for provider routing, tool limits and MDS isolation', () => {
    const meta = buildClaudeSessionMeta({
      baseUrl: 'https://claude.example.test',
      apiKey: 'secret-key',
      model: 'claude-test[1m]',
      allowedTools: ['Read', 'Write'],
      disallowedTools: ['Bash'],
    })
    expect(meta).toEqual({
      claudeCode: {
        options: {
          settings: {
            env: {
              CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
              ANTHROPIC_BASE_URL: 'https://claude.example.test',
              ANTHROPIC_AUTH_TOKEN: 'secret-key',
              ANTHROPIC_MODEL: 'claude-test',
              ANTHROPIC_SMALL_FAST_MODEL: 'claude-test',
            },
            permissions: {
              allow: ['Read', 'Write'],
              deny: ['Bash'],
            },
          },
          tools: ['Read', 'Write'],
          disallowedTools: ['Bash'],
        },
      },
    })
  })

  it('always isolates Claude from project CLAUDE.md even without provider overrides', () => {
    expect(buildClaudeSessionMeta({})).toEqual({
      claudeCode: {
        options: {
          settings: {
            env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' },
          },
        },
      },
    })
  })

  it('merges OpenCode provider routing and a true primary-agent system prompt', () => {
    const built = buildOpenCodeAcpConfig({
      baseUrl: 'https://provider.example.test/v1',
      apiKey: 'provider-secret',
      model: 'gpt-test',
      systemPrompt: 'ROLE_SYSTEM',
      permissionMode: 'default',
      allowedTools: ['Read', 'Edit'],
    })
    expect(built.defaultModel).toBe('anthropic/gpt-test')
    expect(built.agentMode).toBe('agenthub')
    expect(built.config).toMatchObject({
      provider: {
        anthropic: {
          options: { baseURL: 'https://provider.example.test/v1', apiKey: 'provider-secret' },
          models: { 'gpt-test': {} },
        },
      },
      model: 'anthropic/gpt-test',
      small_model: 'anthropic/gpt-test',
      default_agent: 'agenthub',
      agents: {
        agenthub: { mode: 'primary', system: 'ROLE_SYSTEM' },
      },
      permission: {
        edit: 'ask',
        bash: 'deny',
      },
    })
  })

  it('maps common Codex tool restrictions without breaking shell-backed reads', () => {
    const readOnly = JSON.parse(buildCodexAcpEnv({ allowedTools: ['Read', 'Grep', 'Edit'] }).CODEX_CONFIG)
    expect(readOnly.features.shell_tool).toBe(true)
    expect(readOnly.web_search).toBe('disabled')
    expect(readOnly.tools.web_search).toBe(false)

    const writeOnly = JSON.parse(buildCodexAcpEnv({ allowedTools: ['Write'] }).CODEX_CONFIG)
    expect(writeOnly.features.shell_tool).toBe(false)
    expect(writeOnly.web_search).toBe('disabled')

    const denied = JSON.parse(buildCodexAcpEnv({ disallowedTools: ['Bash', 'WebSearch'] }).CODEX_CONFIG)
    expect(denied.features.shell_tool).toBe(false)
    expect(denied.web_search).toBe('disabled')
  })

  it('does not inject Codex config when no tool policy is requested', () => {
    expect(buildCodexAcpEnv({})).toEqual({})
  })

  it('injects the shared permission model into OpenCode ACP (including read-only deny when permissionMode is undefined)', () => {
    const headless = JSON.parse(buildOpenCodeAcpEnv({}).OPENCODE_CONFIG_CONTENT)
    expect(headless.permission.edit).toBe('deny')
    expect(headless.permission.bash).toBe('deny')
    expect(headless.permission.execute).toBe('deny')
    expect(headless.permission.read).toEqual({
      '*': 'allow',
      '*.env': 'deny',
      '*.env.*': 'deny',
      '*.env.example': 'allow',
    })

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

  it('isolates OpenCode from host config/MCP via a managed XDG_CONFIG_HOME and honors the inherit escape hatch', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-opencode-iso-'))
    tempRoots.push(root)
    process.env.AGENTHUB_WORKSPACE_ROOT = root
    process.env.AGENTHUB_OPENCODE_PATH = process.execPath

    const spec = buildAcpLaunchSpec('opencode', { permissionMode: 'auto', allowedTools: ['Read', 'Edit'] })
    const configHome = join(root, '.opencode-isolated-config')
    expect(spec.env.XDG_CONFIG_HOME).toBe(configHome)
    expect(existsSync(configHome)).toBe(true)
    expect(spec.env.OPENCODE_DISABLE_CLAUDE_CODE).toBe('1')
    expect(spec.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT).toBe('1')
    expect(spec.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS).toBe('1')
    expect(spec.env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1')
    expect(spec.env.OPENCODE_DISABLE_FILEWATCHER).toBe('1')
    // Inline AgentHub config/permissions still ride along with isolation.
    expect(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT).permission.edit).toBe('allow')

    process.env.AGENTHUB_OPENCODE_INHERIT_USER_CONFIG = 'on'
    expect(buildOpenCodeIsolationEnv()).toEqual({})
    const inherited = buildAcpLaunchSpec('opencode', { permissionMode: 'auto' })
    expect(inherited.env.XDG_CONFIG_HOME).toBeUndefined()
    expect(inherited.env.OPENCODE_DISABLE_CLAUDE_CODE).toBeUndefined()
    expect(inherited.env.OPENCODE_DISABLE_FILEWATCHER).toBeUndefined()
    expect(inherited.env.OPENCODE_CONFIG_CONTENT).toBeTruthy()
  })
})
