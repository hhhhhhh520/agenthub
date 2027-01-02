import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { AcpAdapter } from '../src/lib/adapter/acp-adapter'
import { processRegistry } from '../src/lib/adapter/process-registry'
import { clearSessionCancel, requestSessionCancel, SessionCancelledError } from '../src/lib/cancellation'
import type { StreamChunk } from '../src/lib/adapter/types'

const fixture = resolve(__dirname, 'fixtures/acp-fake-agent.mjs')
let workDir: string
let sessionCounter = 0

function sessionId(): string {
  return `acp-test-${Date.now()}-${sessionCounter++}`
}

function connect(overrides: Partial<Parameters<AcpAdapter['connect']>[0]> = {}) {
  const adapter = new AcpAdapter()
  const chatSessionId = overrides.chatSessionId || sessionId()
  const promise = adapter.connect({
    platform: 'opencode',
    workDir,
    chatSessionId,
    agentId: 'agent-1',
    permissionMode: 'default',
    model: 'fake/fast',
    ...overrides,
  })
  return { adapter, chatSessionId, promise }
}

async function collect(adapter: AcpAdapter, prompt: string, systemPrompt = 'ROLE'): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.send({ prompt, systemPrompt })) chunks.push(chunk)
  return chunks
}

async function waitForPermission(adapter: AcpAdapter, prompt: string, systemPrompt = 'ROLE') {
  const chunks: StreamChunk[] = []
  const iterator = adapter.send({ prompt, systemPrompt })[Symbol.asyncIterator]()
  const next = async (): Promise<IteratorResult<StreamChunk>> => iterator.next()
  for (;;) {
    const item = await next()
    if (item.done) throw new Error('send finished before permission request')
    chunks.push(item.value)
    if (item.value.type === 'permission_request') {
      return { chunks, requestId: item.value.data?.requestId || '', next }
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return check()
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'agenthub-acp-adapter-'))
  process.env.AGENTHUB_ACP_TEST_AGENT = fixture
  process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '5000'
  delete process.env.FAKE_ACP_PERMISSION
  delete process.env.FAKE_ACP_EXIT_AFTER
  delete process.env.FAKE_ACP_NO_RESULT
  delete process.env.FAKE_ACP_REPLAY
  delete process.env.FAKE_ACP_NO_RESUME
  delete process.env.FAKE_ACP_NO_SYSTEM_PROMPT
  delete process.env.FAKE_ACP_STOP_REASON
  delete process.env.FAKE_ACP_MARKER_FILE
  delete process.env.FAKE_ACP_KEEP_ALIVE
  delete process.env.FAKE_ACP_ECHO_META
  delete process.env.FAKE_ACP_EXIT_ONCE_FILE
  delete process.env.FAKE_ACP_EXIT_AFTER_TOOL
  delete process.env.FAKE_ACP_EXIT_ONCE_INIT_FILE
  delete process.env.FAKE_ACP_EXTRA_MODEL
  delete process.env.FAKE_ACP_EXIT_ONCE_NEW_FILE
  delete process.env.FAKE_ACP_HANG_ONCE_FILE
  delete process.env.FAKE_ACP_READONLY_HANG_ONCE_FILE
  delete process.env.FAKE_ACP_WRITE_HANG_ONCE_FILE
})

afterEach(() => {
  delete process.env.AGENTHUB_ACP_TEST_AGENT
  delete process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS
  delete process.env.FAKE_ACP_PERMISSION
  delete process.env.FAKE_ACP_EXIT_AFTER
  delete process.env.FAKE_ACP_NO_RESULT
  delete process.env.FAKE_ACP_REPLAY
  delete process.env.FAKE_ACP_NO_RESUME
  delete process.env.FAKE_ACP_NO_SYSTEM_PROMPT
  delete process.env.FAKE_ACP_STOP_REASON
  delete process.env.FAKE_ACP_MARKER_FILE
  delete process.env.FAKE_ACP_KEEP_ALIVE
  delete process.env.FAKE_ACP_ECHO_META
  delete process.env.FAKE_ACP_EXIT_ONCE_FILE
  delete process.env.FAKE_ACP_EXIT_AFTER_TOOL
  delete process.env.FAKE_ACP_EXIT_ONCE_INIT_FILE
  delete process.env.FAKE_ACP_EXTRA_MODEL
  delete process.env.FAKE_ACP_EXIT_ONCE_NEW_FILE
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch (err) {
    // A timed-out stop test can leave the keep-alive child holding the temp
    // dir; do not mask other cleanup failures.
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
  }
})

describe('AcpAdapter', () => {
  it('retries initialize when the child exits before the handshake', async () => {
    process.env.FAKE_ACP_EXIT_ONCE_INIT_FILE = join(workDir, 'exit-init.marker')
    const run = connect()
    await expect(run.promise).resolves.toBeUndefined()
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('done')
  }, 15_000)

  it('streams text and records the ACP session id in a transport-scoped resume key', async () => {
    const { adapter, promise, chatSessionId } = connect()
    await promise
    const chunks = await collect(adapter, 'hello')
    await adapter.close()

    const texts = chunks.filter(c => c.type === 'text').map(c => c.content)
    expect(texts).toContain('hello')
    expect(texts).toContain('done')
    expect(texts).toContain('SYSTEM_PROMPT:ROLE')
    expect(texts).toContain('MODEL:fake/fast')

    const session = chunks.find(c => c.type === 'session')
    expect(session?.content).toMatch(/^acp:v1:opencode:[0-9a-f]{16}:fake-1$/)
    expect(adapter.getRegistryKey()).toContain(chatSessionId)
  })

  it('uses read-only mode for Codex default so writes need approval', async () => {
    const def = connect({ platform: 'codex' })
    await def.promise
    const defChunks = await collect(def.adapter, 'hello')
    await def.adapter.close()
    expect(defChunks.filter(c => c.type === 'text').map(c => c.content)).toContain('MODE:read-only')

    const auto = connect({ platform: 'codex', permissionMode: 'auto' })
    await auto.promise
    const autoChunks = await collect(auto.adapter, 'hello')
    await auto.adapter.close()
    expect(autoChunks.filter(c => c.type === 'text').map(c => c.content)).toContain('MODE:agent')
  })

  it('sends Claude provider and tool settings through session/new _meta', async () => {
    process.env.FAKE_ACP_ECHO_META = '1'
    const run = connect({
      platform: 'claude-code',
      baseUrl: 'https://claude.example.test',
      apiKey: 'secret-key',
      model: 'claude-test',
      allowedTools: ['Read', 'Write'],
      disallowedTools: ['Bash'],
    })
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()

    const metaText = chunks.find(c => c.type === 'text' && c.content.startsWith('META:'))?.content
    expect(metaText).toBeTruthy()
    const meta = JSON.parse(metaText!.slice('META:'.length))
    expect(meta.claudeCode.options.settings.env).toMatchObject({
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      ANTHROPIC_BASE_URL: 'https://claude.example.test',
      ANTHROPIC_AUTH_TOKEN: 'secret-key',
    })
    expect(meta.claudeCode.options.tools).toEqual(['Read', 'Write'])
    expect(meta.claudeCode.options.disallowedTools).toEqual(['Bash'])
  })

  it('uses the provider-resolved OpenCode model from launch config', async () => {
    process.env.FAKE_ACP_EXTRA_MODEL = 'anthropic/gpt-test'
    const run = connect({ platform: 'opencode', baseUrl: 'https://provider.example.test', apiKey: 'key', model: 'gpt-test' })
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('MODEL:anthropic/gpt-test')
  })

  it('selects the inline OpenCode primary agent so its system prompt is active', async () => {
    const run = connect({ platform: 'opencode', systemPrompt: 'ROLE_SYSTEM', permissionMode: 'default' })
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('MODE:agenthub')
  })

  it('resumes a scoped session instead of creating a new one', async () => {
    const first = connect()
    await first.promise
    const firstChunks = await collect(first.adapter, 'one')
    await first.adapter.close()
    const encoded = firstChunks.find(c => c.type === 'session')!.content

    const second = connect({ sessionId: encoded })
    await second.promise
    const secondChunks = await collect(second.adapter, 'two')
    await second.adapter.close()

    const texts = secondChunks.filter(c => c.type === 'text').map(c => c.content)
    expect(texts).toContain('RESUMED')
    expect(texts).not.toContain('LOADED')
  })

  it('suppresses session/load replay so history is not appended to this turn', async () => {
    process.env.FAKE_ACP_NO_RESUME = '1'
    process.env.FAKE_ACP_REPLAY = '1'
    const first = connect()
    await first.promise
    const firstChunks = await collect(first.adapter, 'one')
    await first.adapter.close()
    const encoded = firstChunks.find(c => c.type === 'session')!.content

    const second = connect({ sessionId: encoded })
    await second.promise
    const secondChunks = await collect(second.adapter, 'two')
    await second.adapter.close()

    const texts = secondChunks.filter(c => c.type === 'text').map(c => c.content)
    expect(texts).toContain('LOADED')
    expect(texts).not.toContain('REPLAY_HISTORY')
    expect(texts).not.toContain('OLD USER MESSAGE')
  })

  it('falls back to a user-message prefix when the agent lacks systemPrompt support', async () => {
    process.env.FAKE_ACP_NO_SYSTEM_PROMPT = '1'
    const run = connect()
    await run.promise
    const chunks = await collect(run.adapter, 'hello', 'ROLE')
    await run.adapter.close()

    const texts = chunks.filter(c => c.type === 'text').map(c => c.content)
    expect(texts).toContain('USER_SYSTEM_PROMPT')
    expect(texts).not.toContain('SYSTEM_PROMPT:ROLE')
  })

  it('auto mode selects allow_once without showing a permission card', async () => {
    process.env.FAKE_ACP_PERMISSION = 'allow'
    const run = connect({ permissionMode: 'auto' })
    await run.promise
    const chunks = await collect(run.adapter, 'write')
    await run.adapter.close()

    expect(chunks.some(c => c.type === 'permission_request')).toBe(false)
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('PERMISSION_ALLOWED')
  })

  it('auto-rejects permission asks in background calls without an interactive mode', async () => {
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '300'
    process.env.FAKE_ACP_PERMISSION = 'deny'
    const run = connect({ permissionMode: undefined })
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()

    expect(chunks.some(c => c.type === 'permission_request')).toBe(false)
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('PERMISSION_DENIED')
    expect(chunks.some(c => c.type === 'status' && c.content === 'completed:end_turn')).toBe(true)
  })

  it('maps allow to allow_once and deny to reject_once', async () => {
    process.env.FAKE_ACP_PERMISSION = 'allow'
    const allowed = connect()
    await allowed.promise
    const allowRun = await waitForPermission(allowed.adapter, 'write')
    expect(allowRun.requestId).toMatch(/^acp-/)
    expect(processRegistry.respondPermissionByRequestId(
      allowRun.requestId,
      { behavior: 'allow' },
      allowed.chatSessionId,
    )).toBe(true)
    const allowedChunks: StreamChunk[] = [...allowRun.chunks]
    for (;;) {
      const item = await allowRun.next()
      if (item.done) break
      allowedChunks.push(item.value)
    }
    await allowed.adapter.close()
    expect(allowedChunks.filter(c => c.type === 'text').map(c => c.content)).toContain('PERMISSION_ALLOWED')

    process.env.FAKE_ACP_PERMISSION = 'deny'
    const denied = connect()
    await denied.promise
    const denyRun = await waitForPermission(denied.adapter, 'write')
    expect(processRegistry.respondPermissionByRequestId(
      denyRun.requestId,
      { behavior: 'deny' },
      denied.chatSessionId,
    )).toBe(true)
    const deniedChunks: StreamChunk[] = [...denyRun.chunks]
    for (;;) {
      const item = await denyRun.next()
      if (item.done) break
      deniedChunks.push(item.value)
    }
    await denied.adapter.close()
    expect(deniedChunks.filter(c => c.type === 'text').map(c => c.content)).toContain('PERMISSION_DENIED')
  })

  it('rejects a permission response from another chat session', async () => {
    process.env.FAKE_ACP_PERMISSION = 'allow'
    const run = connect()
    await run.promise
    const permission = await waitForPermission(run.adapter, 'write')
    expect(processRegistry.respondPermissionByRequestId(
      permission.requestId,
      { behavior: 'allow' },
      'another-session',
    )).toBe(false)
    expect(processRegistry.respondPermissionByRequestId(
      permission.requestId,
      { behavior: 'allow' },
      run.chatSessionId,
    )).toBe(true)
    for (;;) {
      const item = await permission.next()
      if (item.done) break
    }
    await run.adapter.close()
  })

  it('stop cancels by protocol, cancels pending permission and confirms process exit', async () => {
    process.env.FAKE_ACP_PERMISSION = 'hang'
    const run = connect()
    await run.promise
    const permission = await waitForPermission(run.adapter, 'write')

    const stop = await processRegistry.cancelByOwnerSession(run.chatSessionId, { graceMs: 500, forceMs: 1000 })
    expect(stop.unconfirmed).toEqual([])
    expect(stop.exited).toBeGreaterThanOrEqual(1)

    const chunks: StreamChunk[] = [...permission.chunks]
    await expect((async () => {
      for (;;) {
        const item = await permission.next()
        if (item.done) break
        chunks.push(item.value)
      }
    })()).rejects.toThrow()
    expect(chunks.some(c => c.type === 'permission_cancel')).toBe(true)
    await run.adapter.close()
  })

  it('fails a task when the agent stops at max_tokens instead of treating partial output as success', async () => {
    process.env.FAKE_ACP_STOP_REASON = 'max_tokens'
    const run = connect()
    await run.promise
    const chunks: StreamChunk[] = []
    await expect((async () => {
      for await (const chunk of run.adapter.send({ prompt: 'long answer' })) chunks.push(chunk)
    })()).rejects.toThrow(/max_tokens/)
    expect(chunks.some(c => c.type === 'status' && c.content.startsWith('completed:'))).toBe(false)
    await run.adapter.close()
  })

  it('retries session creation when the child exits once', async () => {
    process.env.FAKE_ACP_EXIT_ONCE_NEW_FILE = join(workDir, 'exit-new.marker')
    const run = connect()
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('done')
    expect(chunks.some(c => c.type === 'status' && c.content.includes('retrying'))).toBe(true)
  })

  it('retries a child exit once before any tool side effect', async () => {
    process.env.FAKE_ACP_EXIT_ONCE_FILE = join(workDir, 'exit-once.marker')
    const run = connect()
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()

    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('done')
    expect(chunks.some(c => c.type === 'status' && c.content.includes('retrying'))).toBe(true)
  })

  it('does not retry after a tool call has started', async () => {
    process.env.FAKE_ACP_EXIT_AFTER_TOOL = '1'
    const run = connect()
    await run.promise
    const chunks: StreamChunk[] = []
    await expect((async () => {
      for await (const chunk of run.adapter.send({ prompt: 'hello' })) chunks.push(chunk)
    })()).rejects.toThrow(/ACP/)
    await run.adapter.close()

    expect(chunks.some(c => c.type === 'tool_use')).toBe(true)
    expect(chunks.some(c => c.type === 'status' && c.content.includes('retrying'))).toBe(false)
  })

  it('surfaces a child exit as a task error', async () => {
    process.env.FAKE_ACP_EXIT_AFTER = 'prompt'
    const run = connect()
    await run.promise
    await expect(collect(run.adapter, 'hello')).rejects.toThrow(/ACP/)
    await run.adapter.close()
  }, 15_000)

  it('times out a prompt that never produces a result', async () => {
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '200'
    process.env.FAKE_ACP_NO_RESULT = '1'
    const run = connect()
    await run.promise
    await expect(collect(run.adapter, 'hello')).rejects.toThrow()
    await run.adapter.close()
  })

  it('retries a silent idle timeout once when no tool side effect happened', async () => {
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '200'
    process.env.FAKE_ACP_HANG_ONCE_FILE = join(workDir, 'hang-once.marker')
    const run = connect()
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()

    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('done')
    expect(chunks.some(c => c.type === 'status' && c.content.includes('idle timeout before side effects'))).toBe(true)
  })

  it('retries an idle timeout after only read-only tools (read/glob/grep/list/ls) were used', async () => {
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '200'
    process.env.FAKE_ACP_READONLY_HANG_ONCE_FILE = join(workDir, 'readonly-hang-once.marker')
    const run = connect()
    await run.promise
    const chunks = await collect(run.adapter, 'hello')
    await run.adapter.close()

    expect(chunks.some(c => c.type === 'tool_use' && c.content === 'read')).toBe(true)
    expect(chunks.filter(c => c.type === 'text').map(c => c.content)).toContain('done')
    expect(chunks.some(c => c.type === 'status' && c.content.includes('idle timeout before side effects'))).toBe(true)
  })

  it('does not retry an idle timeout after a write tool call and reports lastUpdate/idle in the error', async () => {
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '200'
    process.env.FAKE_ACP_WRITE_HANG_ONCE_FILE = join(workDir, 'write-hang-once.marker')
    const run = connect()
    await run.promise
    const chunks: StreamChunk[] = []
    let errMsg = ''
    try {
      for await (const chunk of run.adapter.send({ prompt: 'hello' })) chunks.push(chunk)
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err)
    }
    await run.adapter.close()

    expect(errMsg).toMatch(/ACP 无输出超过 200ms/)
    expect(errMsg).toMatch(/lastUpdate=update:tool_call/)
    expect(errMsg).toMatch(/idle=\d+ms/)
    expect(chunks.some(c => c.type === 'tool_use' && c.content === 'write')).toBe(true)
    expect(chunks.some(c => c.type === 'status' && c.content.includes('retrying'))).toBe(false)
    expect(chunks.some(c => c.type === 'text' && c.content === 'done')).toBe(false)
  })

  it('rejects a cancelled chat session before spawning any agent process', async () => {
    const marker = join(workDir, 'spawned.pid')
    process.env.FAKE_ACP_MARKER_FILE = marker
    const chatSessionId = sessionId()
    requestSessionCancel(chatSessionId)
    try {
      await expect(connect({ chatSessionId }).promise).rejects.toBeInstanceOf(SessionCancelledError)
      // Give a leaked spawn time to start and write its marker.
      await new Promise(resolve => setTimeout(resolve, 600))
      expect(existsSync(marker)).toBe(false)
    } finally {
      clearSessionCancel(chatSessionId)
    }
  })

  it('terminates a spawned child when registration rejects in the cancel race', async () => {
    process.env.FAKE_ACP_KEEP_ALIVE = '1'
    const chatSessionId = sessionId()
    let pid = 0
    const original = processRegistry.registerExternal.bind(processRegistry)
    const spy = vi.spyOn(processRegistry, 'registerExternal').mockImplementationOnce((key, child, config, handlers) => {
      pid = child.pid || 0
      requestSessionCancel(chatSessionId)
      return original(key, child, config, handlers)
    })
    try {
      await expect(connect({ chatSessionId }).promise).rejects.toBeInstanceOf(SessionCancelledError)
    } finally {
      spy.mockRestore()
      clearSessionCancel(chatSessionId)
    }

    expect(pid).toBeGreaterThan(0)
    const gone = await waitUntil(() => !isProcessAlive(pid), 5_000)
    if (!gone) {
      try { process.kill(pid) } catch { /* already gone */ }
    }
    expect(gone).toBe(true)
  })

  it('keeps the adopted child discoverable when the fallback kill cannot be confirmed', async () => {
    process.env.FAKE_ACP_KEEP_ALIVE = '1'
    const chatSessionId = sessionId()
    const original = processRegistry.registerExternal.bind(processRegistry)
    const registerSpy = vi.spyOn(processRegistry, 'registerExternal').mockImplementationOnce((key, child, config, handlers) => {
      requestSessionCancel(chatSessionId)
      return original(key, child, config, handlers)
    })
    // Simulate taskkill starting but reporting failure (non-zero exit).
    const confirmSpy = vi.spyOn(
      processRegistry as unknown as { signalProcessTreeAndConfirm: (...args: unknown[]) => Promise<boolean> },
      'signalProcessTreeAndConfirm',
    ).mockResolvedValue(false)

    try {
      await expect(connect({ chatSessionId }).promise).rejects.toBeInstanceOf(SessionCancelledError)

      // Stop must find the child it failed to confirm, not report zero.
      const stop = await processRegistry.cancelByOwnerSession(chatSessionId, { graceMs: 100, forceMs: 100 })
      expect(stop.total).toBe(1)
      expect(stop.unconfirmed).toHaveLength(1)

      // Once taskkill works again, the retained entry is retried and cleared.
      confirmSpy.mockRestore()
      const recovered = await processRegistry.cancelByOwnerSession(chatSessionId, { graceMs: 2_000, forceMs: 8_000 })
      expect(recovered).toMatchObject({ total: 1, exited: 1, unconfirmed: [] })
    } finally {
      registerSpy.mockRestore()
      confirmSpy.mockRestore()
      // If an assertion failed before recovery, remove the retained process.
      await processRegistry.cancelByOwnerSession(chatSessionId, { graceMs: 200, forceMs: 2_000 }).catch(() => {})
      clearSessionCancel(chatSessionId)
    }
  }, 25_000)

  it('strips host NODE_ENV=production and DATABASE_URL before spawning the ACP child process', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevDbUrl = process.env.DATABASE_URL
    const prevU14 = process.env.AGENTHUB_U14_ISOLATION
    process.env.NODE_ENV = 'production'
    process.env.DATABASE_URL = 'file:D:/agenthub-host/dev.db'
    process.env.AGENTHUB_U14_ISOLATION = 'on'
    process.env.FAKE_ACP_ECHO_ENV = '1'
    try {
      const run = connect()
      await run.promise
      const chunks = await collect(run.adapter, 'hello')
      await run.adapter.close()
      const envChunk = chunks.find(c => c.type === 'text' && c.content.startsWith('ENV:'))
      expect(envChunk).toBeTruthy()
      expect(JSON.parse(envChunk!.content.slice(4))).toEqual({
        nodeEnv: null,
        dbUrl: null,
        hub: null,
      })
    } finally {
      delete process.env.FAKE_ACP_ECHO_ENV
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
      if (prevU14 === undefined) delete process.env.AGENTHUB_U14_ISOLATION
      else process.env.AGENTHUB_U14_ISOLATION = prevU14
    }
  })

  it('P0-6: task-level cancelByTaskWorkDir disposes adapter without resurrecting zombie process or recreating deleted workDir', async () => {
    process.env.FAKE_ACP_NO_RESULT = '1'
    const chatSessionId = sessionId()
    const taskDir = join(workDir, 'task-sibling')
    mkdirSync(taskDir, { recursive: true })
    const run = connect({ chatSessionId, workDir: taskDir })
    await run.promise

    const chunks: StreamChunk[] = []
    const sendErrorPromise = (async () => {
      for await (const chunk of run.adapter.send({ prompt: 'work', context: '' })) {
        chunks.push(chunk)
      }
      return null
    })().catch((err: unknown) => err)

    // Wait briefly for prompt to be active (hadSideEffect === false), then kill ONLY this task workDir
    await new Promise(r => setTimeout(r, 150))
    const killed = await processRegistry.cancelByTaskWorkDir(chatSessionId, taskDir, { graceMs: 500, forceMs: 2_000 })
    expect(killed.total).toBe(1)
    expect(killed.unconfirmed).toEqual([])
    rmSync(taskDir, { recursive: true, force: true })

    const sendErr = await sendErrorPromise
    expect(sendErr).toBeInstanceOf(Error)
    // Ensure no zombie retry fired after 500ms backoff and recreated the deleted workDir
    await new Promise(r => setTimeout(r, 650))
    expect(existsSync(taskDir)).toBe(false)
    expect(chunks.some(c => c.type === 'status' && typeof c.data?.retry === 'number')).toBe(false)
    await run.adapter.close()
  }, 15_000)
})
