import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'fs'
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
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch (err) {
    // A timed-out stop test can leave the keep-alive child holding the temp
    // dir; do not mask other cleanup failures.
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
  }
})

describe('AcpAdapter', () => {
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
    expect(adapter.getSpawnConfig()?.chatSessionId).toBe(chatSessionId)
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

  it('surfaces a child exit as a task error', async () => {
    process.env.FAKE_ACP_EXIT_AFTER = 'prompt'
    const run = connect()
    await run.promise
    await expect(collect(run.adapter, 'hello')).rejects.toThrow(/ACP/)
    await run.adapter.close()
  })

  it('times out a prompt that never produces a result', async () => {
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '200'
    process.env.FAKE_ACP_NO_RESULT = '1'
    const run = connect()
    await run.promise
    await expect(collect(run.adapter, 'hello')).rejects.toThrow()
    await run.adapter.close()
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
})
