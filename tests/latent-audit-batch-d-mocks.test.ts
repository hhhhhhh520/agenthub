import { describe, it, expect, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  appConfigUpsert: vi.fn(),
  agentFindFirst: vi.fn(),
  agentUpdate: vi.fn(),
  taskUpdateMany: vi.fn(),
  invalidateAgentCliSessions: vi.fn(),
  invalidateCliSession: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    appConfig: { upsert: mocks.appConfigUpsert, findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) },
    agent: { findFirst: mocks.agentFindFirst, update: mocks.agentUpdate },
    task: { updateMany: mocks.taskUpdateMany },
    $transaction: vi.fn(async (ops: unknown[]) => ops),
  },
}))

vi.mock('@/lib/app-config', () => ({
  ensureOrchestratorAgent: vi.fn(),
}))

vi.mock('@/lib/services/cli-session', () => ({
  invalidateAgentCliSessions: mocks.invalidateAgentCliSessions,
  invalidateCliSession: mocks.invalidateCliSession,
}))

import { POST as configPost } from '@/app/api/config/route'
import { GET as orchGet, POST as orchPost } from '@/app/api/config/orchestrator/route'
import { reviveBlockedTasksU14 } from '@/lib/execution/u14/pipeline-helpers'

describe('Batch D — Config API Hygiene Regressions (P2-7)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('POST /api/config blocks protected team_webhook_* keys to preserve SSRF & secret checks', async () => {
    const res = await configPost(new Request('http://localhost/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ team_webhook_url: 'http://169.254.169.254/latest' }),
    }))
    expect(res.status).toBe(400)
    expect(mocks.appConfigUpsert).not.toHaveBeenCalled()
  })

  it('GET /api/config/orchestrator is strictly read-only and POST preserves apiKey on empty string unless clearApiKey: true', async () => {
    mocks.agentFindFirst.mockResolvedValue(null)
    const getRes = await orchGet()
    expect(getRes.status).toBe(200)
    expect(mocks.agentUpdate).not.toHaveBeenCalled()

    // POST with apiKey: "" preserves saved key
    mocks.agentFindFirst.mockResolvedValue({
      id: 'orch-1',
      apiKey: 'sk-saved',
      model: 'm1',
      baseUrl: 'https://api.example.com/v1',
      platform: 'opencode',
    })
    const preserveRes = await orchPost(new Request('http://localhost/api/config/orchestrator', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: '', model: 'm2' }),
    }))
    expect(preserveRes.status).toBe(200)
    expect(mocks.agentUpdate).toHaveBeenCalledWith({
      where: { id: 'orch-1' },
      data: { model: 'm2' },
    })

    // POST with clearApiKey: true explicitly clears saved key
    mocks.agentUpdate.mockClear()
    const clearRes = await orchPost(new Request('http://localhost/api/config/orchestrator', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clearApiKey: true }),
    }))
    expect(clearRes.status).toBe(200)
    expect(mocks.agentUpdate).toHaveBeenCalledWith({
      where: { id: 'orch-1' },
      data: { apiKey: '' },
    })
  })

  it('P2-2: reviveBlockedTasksU14 forwards sessionId to invalidateCliSession with expectedFrom pending', async () => {
    mocks.taskUpdateMany.mockResolvedValue({ count: 1 })
    mocks.invalidateCliSession.mockResolvedValue({ applied: true })
    const events: unknown[] = []
    const tasks = [
      {
        id: 't1',
        description: 'upstream',
        status: 'completed',
        dependencies: '[]',
        declaredFiles: '[]',
        assignedAgentId: 'a1',
        cliSessionId: null,
        correctionCount: 0,
        trace: null,
        result: null,
        outputSchema: null,
      },
      {
        id: 't2',
        description: 'downstream',
        status: 'blocked',
        dependencies: '["t1"]',
        declaredFiles: '[]',
        assignedAgentId: 'a2',
        cliSessionId: 'stale-cli-session',
        correctionCount: 0,
        trace: null,
        result: null,
        outputSchema: null,
      },
    ]

    const revived = await reviveBlockedTasksU14({
      sessionId: 'sess-9',
      tasks,
      sendEvent: (ev) => { events.push(ev) },
    })

    expect(revived).toBe(1)
    expect(tasks[1].status).toBe('pending')
    expect(tasks[1].cliSessionId).toBeNull()
    expect(mocks.invalidateCliSession).toHaveBeenCalledWith({
      taskId: 't2',
      sessionId: 'sess-9',
      agentId: 'a2',
      expectedFrom: 'pending',
    })
    expect(events).toHaveLength(1)
  })
})
