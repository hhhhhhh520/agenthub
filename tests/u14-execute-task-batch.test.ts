/**
 * U14: executeTaskBatch must route each task to its own isolated worktree.
 * This characterization test is deliberately narrow: it proves the batch entry
 * point forwards a per-task workDir to adapter.connect and MCP config, while
 * keeping the legacy single-projectDir call working.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const connect = vi.fn(async (_config: Record<string, unknown>) => {})
const send = vi.fn(async function* () {
  yield { type: 'text', content: 'ok' }
  yield { type: 'session', content: 'sess-1' }
})
const close = vi.fn(async () => {})

vi.mock('@/lib/db', () => ({
  prisma: {
    sessionMember: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  },
}))

vi.mock('@/lib/adapter', () => ({
  createAdapter: vi.fn(() => ({
    connect,
    send,
    close,
    getRegistryKey: () => 'key',
    getSpawnConfig: () => null,
  })),
}))

vi.mock('@/lib/adapter/process-registry', () => ({
  processRegistry: { send: vi.fn(), getOrCreate: vi.fn() },
}))

const buildMCPConfig = vi.fn((_sessionId?: unknown, _agent?: unknown, _dir?: unknown) => '{"mcpServers":{}}')
vi.mock('@/lib/mcp-config', () => ({
  buildMCPConfig: vi.fn((sessionId: unknown, agent: unknown, dir: unknown) => buildMCPConfig(sessionId, agent, dir)),
}))

import { executeTaskBatch } from '../src/lib/orchestrator'

describe('U14 executeTaskBatch per-task workDir', () => {
  beforeEach(() => {
    connect.mockClear()
    send.mockClear()
    close.mockClear()
    buildMCPConfig.mockClear()
  })

  it('uses workDirByTaskId for adapter.connect and MCP config', async () => {
    const tasks = [
      { id: 'task-a', description: 'a', assignedAgent: 'dev', dependencies: [], declaredFiles: [], batch: 0 },
      { id: 'task-b', description: 'b', assignedAgent: 'dev', dependencies: [], declaredFiles: [], batch: 0 },
    ]
    const agents = [{ name: 'dev', systemPrompt: '', platform: 'opencode' as const, tools: '' }]
    const workDirByTaskId = new Map([
      ['task-a', '/isolated/a'],
      ['task-b', '/isolated/b'],
    ])

    await executeTaskBatch(
      tasks,
      agents,
      () => {},
      'session-1',
      '/shared/project',
      undefined,
      undefined,
      workDirByTaskId,
    )

    expect(connect).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ workDir: '/isolated/a' }))
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ workDir: '/isolated/b' }))
    expect(buildMCPConfig).toHaveBeenCalledWith('session-1', 'dev', '/isolated/a')
    expect(buildMCPConfig).toHaveBeenCalledWith('session-1', 'dev', '/isolated/b')
  })

  it('falls back to the single projectDir when no per-task map is passed', async () => {
    const tasks = [
      { id: 'task-a', description: 'a', assignedAgent: 'dev', dependencies: [], declaredFiles: [], batch: 0 },
    ]
    const agents = [{ name: 'dev', systemPrompt: '', platform: 'opencode' as const, tools: '' }]

    await executeTaskBatch(tasks, agents, () => {}, 'session-1', '/shared/project')

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ workDir: '/shared/project' }))
  })

  it('forwards the session permission mode to the adapter', async () => {
    const tasks = [
      { id: 'task-a', description: 'a', assignedAgent: 'dev', dependencies: [], declaredFiles: [], batch: 0 },
    ]
    const agents = [{ name: 'dev', systemPrompt: '', platform: 'opencode' as const, permissionMode: 'auto', tools: '' }]

    await executeTaskBatch(tasks, agents, () => {}, 'session-1', '/shared/project')

    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'auto' }))
  })
})
