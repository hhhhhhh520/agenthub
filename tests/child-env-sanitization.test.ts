import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSanitizedChildEnv, isHostRuntimeEnvKey } from '@/lib/contracts/child-env'
import { runContractAcceptanceCommand } from '@/lib/services/task-proof'
import { applySessionModeWithRetry } from '@/lib/adapter/acp-support'

describe('host runtime env sanitization (prevents NODE_ENV/DATABASE_URL leaks into target projects)', () => {
  const tempDirs: string[] = []
  const savedEnv: Record<string, string | undefined> = {}

  function setTempEnv(key: string, value: string) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key]
    process.env[key] = value
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
      delete savedEnv[k]
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('strips host server variables case-insensitively while preserving normal env and explicit overrides', () => {
    expect(isHostRuntimeEnvKey('NODE_ENV')).toBe(true)
    expect(isHostRuntimeEnvKey('node_env')).toBe(true)
    expect(isHostRuntimeEnvKey('DATABASE_URL')).toBe(true)
    expect(isHostRuntimeEnvKey('PORT')).toBe(true)
    expect(isHostRuntimeEnvKey('HOSTNAME')).toBe(true)
    expect(isHostRuntimeEnvKey('NEXT_RUNTIME')).toBe(true)
    expect(isHostRuntimeEnvKey('__NEXT_PROCESSED_ENV')).toBe(true)
    expect(isHostRuntimeEnvKey('AGENTHUB_WORKSPACE_ROOT')).toBe(true)
    expect(isHostRuntimeEnvKey('PATH')).toBe(false)
    expect(isHostRuntimeEnvKey('FAKE_ACP_MARKER_FILE')).toBe(false)

    const env = buildSanitizedChildEnv(
      { CI: 'true', CUSTOM_FLAG: 'yes', DROP_ME: undefined },
      {
        PATH: '/usr/bin',
        NODE_ENV: 'production',
        DATABASE_URL: 'file:D:/agenthub/dev.db',
        PORT: '3100',
        HOSTNAME: '127.0.0.1',
        NEXT_PUBLIC_FOO: '1',
        __NEXT_PRIVATE_ORIGIN: 'http://localhost:3100',
        AGENTHUB_U14_ISOLATION: 'on',
        DROP_ME: 'remove',
        KEEP_ME: 'ok',
      },
    )

    expect(env.NODE_ENV).toBeUndefined()
    expect(env.DATABASE_URL).toBeUndefined()
    expect(env.PORT).toBeUndefined()
    expect(env.HOSTNAME).toBeUndefined()
    expect(env.NEXT_PUBLIC_FOO).toBeUndefined()
    expect(env.__NEXT_PRIVATE_ORIGIN).toBeUndefined()
    expect(env.AGENTHUB_U14_ISOLATION).toBeUndefined()
    expect(env.DROP_ME).toBeUndefined()
    expect(env.PATH).toBe('/usr/bin')
    expect(env.KEEP_ME).toBe('ok')
    expect(env.CI).toBe('true')
    expect(env.CUSTOM_FLAG).toBe('yes')
  })

  it('does not leak host NODE_ENV=production or DATABASE_URL into Proof acceptance commands', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-env-proof-'))
    tempDirs.push(dir)
    setTempEnv('NODE_ENV', 'production')
    setTempEnv('DATABASE_URL', 'file:D:/should-not-leak/agenthub.db')
    setTempEnv('AGENTHUB_U14_ISOLATION', 'on')

    const res = await runContractAcceptanceCommand(
      {
        cwd: '.',
        command: process.execPath,
        args: [
          '-e',
          'console.log(JSON.stringify({ nodeEnv: process.env.NODE_ENV ?? null, dbUrl: process.env.DATABASE_URL ?? null, hub: process.env.AGENTHUB_U14_ISOLATION ?? null, ci: process.env.CI ?? null }))',
        ],
        timeoutMs: 15_000,
        required: true,
      },
      dir,
    )

    expect(res.exitCode).toBe(0)
    const parsed = JSON.parse(res.outputSummary.trim()) as Record<string, string | null>
    expect(parsed).toEqual({
      nodeEnv: null,
      dbUrl: null,
      hub: null,
      ci: 'true',
    })
  })
})

describe('applySessionModeWithRetry (OpenCode async config.updated race)', () => {
  it('retries opencode agenthub mode not found transiently and succeeds once registered', async () => {
    let calls = 0
    const ok = await applySessionModeWithRetry({
      platform: 'opencode',
      modeId: 'agenthub',
      delaysMs: [5, 5, 5],
      requestSetMode: async () => {
        calls++
        if (calls < 3) throw new Error('Invalid params: mode not found: agenthub')
      },
    })
    expect(ok).toBe(true)
    expect(calls).toBe(3)
  })

  it('does not retry non-mode-not-found errors or other platforms', async () => {
    let callsOther = 0
    const okOther = await applySessionModeWithRetry({
      platform: 'claude-code',
      modeId: 'acceptEdits',
      delaysMs: [5, 5],
      requestSetMode: async () => {
        callsOther++
        throw new Error('mode not found: acceptEdits')
      },
    })
    expect(okOther).toBe(false)
    expect(callsOther).toBe(1)

    let callsErr = 0
    const okErr = await applySessionModeWithRetry({
      platform: 'opencode',
      modeId: 'agenthub',
      delaysMs: [5, 5],
      requestSetMode: async () => {
        callsErr++
        throw new Error('permission denied')
      },
    })
    expect(okErr).toBe(false)
    expect(callsErr).toBe(1)
  })
})
