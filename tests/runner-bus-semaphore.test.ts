import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MAX_PARALLEL_TASKS,
  getMaxParallelTasks,
} from '../src/lib/contracts/workspace-config'
import { sessionEventBus } from '../src/lib/services/session-event-bus'

describe('2C: getMaxParallelTasks config parsing', () => {
  const original = process.env.AGENTHUB_MAX_PARALLEL_TASKS

  afterEach(() => {
    if (original === undefined) delete process.env.AGENTHUB_MAX_PARALLEL_TASKS
    else process.env.AGENTHUB_MAX_PARALLEL_TASKS = original
  })

  it('defaults to 3 when unset or invalid and clamps ceiling to 32', () => {
    delete process.env.AGENTHUB_MAX_PARALLEL_TASKS
    expect(getMaxParallelTasks()).toBe(DEFAULT_MAX_PARALLEL_TASKS)

    process.env.AGENTHUB_MAX_PARALLEL_TASKS = '0'
    expect(getMaxParallelTasks()).toBe(3)

    process.env.AGENTHUB_MAX_PARALLEL_TASKS = '-4'
    expect(getMaxParallelTasks()).toBe(3)

    process.env.AGENTHUB_MAX_PARALLEL_TASKS = 'abc'
    expect(getMaxParallelTasks()).toBe(3)

    process.env.AGENTHUB_MAX_PARALLEL_TASKS = '2'
    expect(getMaxParallelTasks()).toBe(2)

    process.env.AGENTHUB_MAX_PARALLEL_TASKS = '999'
    expect(getMaxParallelTasks()).toBe(32)
  })
})

describe('2C: executeTaskBatch concurrency semaphore (AGENTHUB_MAX_PARALLEL_TASKS)', () => {
  const original = process.env.AGENTHUB_MAX_PARALLEL_TASKS

  afterEach(() => {
    if (original === undefined) delete process.env.AGENTHUB_MAX_PARALLEL_TASKS
    else process.env.AGENTHUB_MAX_PARALLEL_TASKS = original
  })

  it('never exceeds AGENTHUB_MAX_PARALLEL_TASKS in-flight tasks for a 6-task batch', async () => {
    vi.resetModules()
    process.env.AGENTHUB_MAX_PARALLEL_TASKS = '2'

    let inFlight = 0
    let maxObservedInFlight = 0

    vi.doMock('@/lib/db', () => ({
      prisma: {
        sessionMember: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      },
    }))
    vi.doMock('@/lib/adapter', () => ({
      createAdapter: () => ({
        connect: vi.fn().mockResolvedValue(undefined),
        send: vi.fn(async function* (req: { prompt: string }) {
          inFlight++
          maxObservedInFlight = Math.max(maxObservedInFlight, inFlight)
          await new Promise(r => setTimeout(r, 25))
          try {
            yield { type: 'text', content: `ok:${req.prompt.slice(-10)}` }
          } finally {
            inFlight--
          }
        }),
        close: vi.fn().mockResolvedValue(undefined),
        getRegistryKey: () => 'k',
      }),
    }))
    vi.doMock('@/lib/adapter/process-registry', () => ({
      processRegistry: { gracefulKillEntry: vi.fn() },
    }))
    vi.doMock('@/lib/mcp-config', () => ({
      buildMCPConfig: () => '{}',
    }))

    const { executeTaskBatch } = await import('../src/lib/orchestrator')

    const tasks = Array.from({ length: 6 }, (_, i) => ({
      id: `t-${i + 1}`,
      description: `parallel task ${i + 1}`,
      assignedAgent: 'dev',
      dependencies: [],
      declaredFiles: [],
      batch: 0,
    }))
    const agents = [{ id: 'a1', name: 'dev', systemPrompt: '', platform: 'opencode', tools: '' }]

    const out = await executeTaskBatch(tasks, agents, () => {}, 'sess-sem', '/project')

    expect(out.failedTaskIds).toEqual([])
    expect(out.results.size).toBe(6)
    expect(maxObservedInFlight).toBeLessThanOrEqual(2)
    expect(maxObservedInFlight).toBe(2)
  })
})

describe('2C: SessionEventBus isolation and cleanup', () => {
  it('broadcasts to multiple subscribers, isolates throwing listener, and cleans up on unsubscribe', () => {
    const received: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unsub1 = sessionEventBus.subscribe('bus-s1', () => {
      throw new Error('boom')
    })
    const unsub2 = sessionEventBus.subscribe('bus-s1', (ev) => {
      received.push(`${ev.type}:${ev.content}`)
    })

    expect(sessionEventBus.getSubscriberCount('bus-s1')).toBe(2)
    sessionEventBus.publish('bus-s1', { agentId: 'a1', type: 'text', content: 'hello' })
    expect(received).toEqual(['text:hello'])

    unsub1()
    unsub1() // idempotent
    unsub2()
    expect(sessionEventBus.getSubscriberCount('bus-s1')).toBe(0)
    warnSpy.mockRestore()
  })
})

describe('2C: SessionRunner durable background execution & live /events handoff', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('continues running after initial subscriber detaches, streams to reconnected subscriber, flushes, then releases lock', async () => {
    const flushSpy = vi.fn().mockResolvedValue(undefined)
    vi.doMock('@/lib/services/event-log', () => ({
      createEventLogger: vi.fn(async (_sid: string, opts?: { stream?: (ev: unknown) => void }) => ({
        sendEvent: (ev: unknown) => opts?.stream?.(ev),
        flush: flushSpy,
      })),
    }))

    const { startSessionRun, isSessionRunning } = await import('../src/lib/services/session-runner')
    const { sessionEventBus: bus } = await import('../src/lib/services/session-event-bus')

    const events1: string[] = []
    const events2: string[] = []
    const order: string[] = []
    let continueWork!: () => void
    const gate = new Promise<void>(r => { continueWork = r })

    const unsubInitial = bus.subscribe('run-s1', ev => events1.push(`${ev.type}:${ev.content}`))

    const releaseLock = vi.fn(() => {
      order.push('releaseLock')
    })
    flushSpy.mockImplementation(async () => {
      order.push('flush')
    })

    const run = startSessionRun({
      sessionId: 'run-s1',
      releaseLock,
      execute: async (sendEvent) => {
        sendEvent({ agentId: 'a1', type: 'text', content: 'part-1' })
        await gate
        sendEvent({ agentId: 'a1', type: 'text', content: 'part-2' })
        sendEvent({ agentId: 'orchestrator', type: 'done', content: 'finished' })
      },
    })

    expect(isSessionRunning('run-s1')).toBe(true)
    await new Promise(r => setTimeout(r, 15))
    expect(events1).toEqual(['text:part-1'])

    // Simulate originating HTTP client disconnecting / page reloading
    unsubInitial()
    expect(releaseLock).not.toHaveBeenCalled()
    expect(isSessionRunning('run-s1')).toBe(true)

    // Simulate reconnected client subscribing via EventBus
    const unsubReconnected = bus.subscribe('run-s1', ev => events2.push(`${ev.type}:${ev.content}`))
    continueWork()
    await run.done
    unsubReconnected()

    expect(events1).toEqual(['text:part-1'])
    expect(events2).toEqual(['text:part-2', 'done:finished', 'run_finished:completed'])
    expect(order).toEqual(['flush', 'releaseLock'])
    expect(isSessionRunning('run-s1')).toBe(false)
  })

  it('GET /events?live=1 streams non-persisted live runner events while default /events keeps persisted-only contract', async () => {
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: { findUnique: vi.fn().mockResolvedValue({ id: 'live-s1' }) },
        agentProcessEvent: { findMany: vi.fn().mockResolvedValue([]) },
      },
    }))

    const { GET } = await import('../src/app/api/sessions/[id]/events/route')
    const { sessionEventBus: bus } = await import('../src/lib/services/session-event-bus')

    const readBriefly = async (res: Response, ms: number): Promise<string> => {
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let out = ''
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        const resChunk = await Promise.race([
          reader.read() as Promise<ReadableStreamReadResult<Uint8Array>>,
          new Promise<'timeout'>(r => setTimeout(() => r('timeout'), Math.max(1, deadline - Date.now()))),
        ])
        if (resChunk === 'timeout' || resChunk.done) break
        out += decoder.decode(resChunk.value, { stream: true })
      }
      return out
    }

    const ctrlLive = new AbortController()
    const ctrlDefault = new AbortController()
    const resLive = await GET(
      new Request('http://localhost/api/sessions/live-s1/events?after=0&live=1&pollMs=500', { signal: ctrlLive.signal }),
      { params: Promise.resolve({ id: 'live-s1' }) },
    )
    const resDefault = await GET(
      new Request('http://localhost/api/sessions/live-s1/events?after=0&pollMs=500', { signal: ctrlDefault.signal }),
      { params: Promise.resolve({ id: 'live-s1' }) },
    )

    setTimeout(() => {
      bus.publish('live-s1', { agentId: 'a1', type: 'text', content: 'live-chunk' })
      bus.publish('live-s1', { agentId: 'a1', type: 'thinking', content: 'persisted-thought', seq: 7 })
    }, 25)

    const [bodyLive, bodyDefault] = await Promise.all([
      readBriefly(resLive, 150),
      readBriefly(resDefault, 150),
    ])
    ctrlLive.abort()
    ctrlDefault.abort()

    expect(bodyLive).toContain('"type":"text"')
    expect(bodyLive).toContain('live-chunk')
    expect(bodyLive).toContain('id: 7')

    expect(bodyDefault).not.toContain('live-chunk')
    expect(bodyDefault).toContain('id: 7')
  })
})
