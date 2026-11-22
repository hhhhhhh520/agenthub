import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  connects: [] as Array<Record<string, unknown>>,
  sends: [] as string[],
}))

vi.mock('@/lib/adapter', () => ({
  createAdapter: () => ({
    connect: async (config: Record<string, unknown>) => { state.connects.push(config) },
    send: async function* (task: { prompt: string }) {
      state.sends.push(task.prompt)
      yield { type: 'text', content: 'ok' }
    },
    close: async () => {},
    getRegistryKey: () => 'mock',
    getSpawnConfig: () => null,
  }),
}))

vi.mock('@/lib/adapter/process-registry', () => ({
  processRegistry: { gracefulKillEntry: vi.fn() },
}))

import { executeTaskBatch } from '../src/lib/orchestrator'

const agent = {
  id: 'agent-1',
  name: '前端工程师',
  systemPrompt: 'role prompt',
  platform: 'opencode',
  sessionId: 'agent-fallback-session',
}

beforeEach(() => {
  state.connects.length = 0
  state.sends.length = 0
})

describe('executeTaskBatch resume wiring', () => {
  it('passes the task-level session id to connect, not another task\'s agent fallback', async () => {
    const outcome = await executeTaskBatch(
      [{
        id: 'task-1',
        description: 'do work',
        assignedAgent: '前端工程师',
        dependencies: [],
        declaredFiles: [],
        batch: 0,
        sessionId: 'acp:v1:opencode:scope:task-session',
      }],
      [agent],
      () => {},
    )

    expect(outcome.results.get('task-1')?.result).toBe('ok')
    expect(state.connects).toHaveLength(1)
    expect(state.connects[0]).toMatchObject({
      sessionId: 'acp:v1:opencode:scope:task-session',
      chatSessionId: undefined,
    })
  })

  it('falls back to the agent session when the task has no resume id', async () => {
    await executeTaskBatch(
      [{
        id: 'task-2',
        description: 'do work',
        assignedAgent: '前端工程师',
        dependencies: [],
        declaredFiles: [],
        batch: 0,
      }],
      [agent],
      () => {},
    )
    expect(state.connects[0]).toMatchObject({ sessionId: 'agent-fallback-session' })
  })
})
