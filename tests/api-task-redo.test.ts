import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  loadTaskContract,
  saveTaskContract,
  type TaskContract,
} from '@/lib/contracts/task-contract'
import { buildPlanId, formatPlanMessage, PLAN_APPROVAL_PREFIX } from '@/lib/services/alignment/plan-protocol'

const {
  mockTaskFindUnique, mockTaskUpdate, mockTaskFindMany, mockTaskUpdateMany,
  mockSessionFindUnique, mockSessionUpdate, mockSessionUpdateMany, mockMessageFindMany, mockAgentFindMany,
  mockSessionMemberUpdateMany, mockHandleExecution, mockAcquireSessionLock, mockRemoveTaskWorktree,
} = vi.hoisted(() => ({
  mockTaskFindUnique: vi.fn(),
  mockTaskUpdate: vi.fn(),
  mockTaskUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
  mockTaskFindMany: vi.fn(),
  mockSessionFindUnique: vi.fn(),
  mockSessionUpdate: vi.fn(),
  mockSessionUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
  mockMessageFindMany: vi.fn().mockResolvedValue([]),
  mockAgentFindMany: vi.fn().mockResolvedValue([]),
  mockSessionMemberUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  mockHandleExecution: vi.fn().mockResolvedValue(undefined),
  mockAcquireSessionLock: vi.fn(),
  mockRemoveTaskWorktree: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    task: { findUnique: mockTaskFindUnique, update: mockTaskUpdate, updateMany: mockTaskUpdateMany, findMany: mockTaskFindMany },
    session: { findUnique: mockSessionFindUnique, update: mockSessionUpdate, updateMany: mockSessionUpdateMany },
    message: { findMany: mockMessageFindMany },
    agent: { findMany: mockAgentFindMany },
    sessionMember: { updateMany: mockSessionMemberUpdateMany },
    // F3 修复:redo 用 $transaction 包两表更新
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  },
}))

// ❌-2 修复:redo 改调 handleExecution(不再调 executeSingleAgent)
vi.mock('@/lib/services/execution', () => ({
  handleExecution: mockHandleExecution,
}))

vi.mock('@/lib/session-lock', () => ({
  acquireSessionLock: mockAcquireSessionLock,
}))

vi.mock('@/lib/u14/workspace', () => ({
  readMeta: vi.fn(() => { throw new Error('no workspace') }),
  removeTaskWorktreeStrict: mockRemoveTaskWorktree,
}))

import { POST } from '@/app/api/sessions/[id]/tasks/[taskId]/redo/route'

function makeReq(body: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/sessions/s1/tasks/t1/redo', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  })
}

const params = { params: Promise.resolve({ id: 's1', taskId: 't1' }) }

const FAKE_AGENT = {
  id: 'a1', name: '前端', systemPrompt: 'sp', platform: 'claude-code',
  model: 'm', baseUrl: '', apiKey: 'k', tools: '[]',
}

afterEach(() => {
  vi.unstubAllEnvs()
})

beforeEach(() => {
  vi.clearAllMocks()
  // 锁默认立即放行；忙时用例用 mockRejectedValueOnce 覆盖（duck-type code，无需真实 SessionBusyError）
  mockAcquireSessionLock.mockResolvedValue(() => {})
  // 默认会话存在且 exec 态(镜像生产):闸门放行、transitionPhase 成功;对齐/异常态用例用 once 覆盖
  mockSessionFindUnique.mockResolvedValue({ phase: 'execution', phaseStep: '' })
  mockSessionUpdate.mockResolvedValue({})
  mockMessageFindMany.mockResolvedValue([])
  mockAgentFindMany.mockResolvedValue([{
    id: 'a1', name: '前端', systemPrompt: 'sp', platform: 'claude-code',
    model: 'm', baseUrl: '', apiKey: 'k', tools: '[]', expertise: 'ui',
  }])
  mockSessionMemberUpdateMany.mockResolvedValue({ count: 0 })
  mockHandleExecution.mockResolvedValue(undefined)
  // §3.2: invalidateCliSession / 下游解锁走 task.updateMany 条件写——转发记录到 mockTaskUpdate，复用调用形状断言
  mockTaskUpdateMany.mockImplementation(async ({ where, data }: { where: { id?: string }; data: Record<string, unknown> }) => {
    mockTaskUpdate({ where: { id: where?.id }, data })
    return { count: 1 }
  })
})

describe('POST /api/sessions/[id]/tasks/[taskId]/redo', () => {
  it('returns 404 when task not found', async () => {
    mockTaskFindUnique.mockResolvedValue(null)
    const res = await POST(makeReq(), params)
    expect(res.status).toBe(404)
  })

  it('returns 403 when task belongs to different session', async () => {
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 'other-session', status: 'failed',
    })
    const res = await POST(makeReq(), params)
    expect(res.status).toBe(403)
  })

  it('returns 400 when task status is not redoable', async () => {
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 's1', status: 'completed', assignedAgent: null,
    })
    const res = await POST(makeReq(), params)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Cannot redo')
  })

  it('cleans the stale U14 worktree before resetting and re-running a failed task', async () => {
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
    mockTaskFindUnique
      .mockResolvedValueOnce({
        id: 't1', sessionId: 's1', status: 'failed', description: '验证产出物',
        assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
        workspacePath: '/stale/worktree',
      })
      .mockResolvedValueOnce({ id: 't1', status: 'completed' })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)

    expect(res.status).toBe(200)
    expect(mockRemoveTaskWorktree).toHaveBeenCalledWith({
      sessionId: 's1',
      taskId: 't1',
      workspaceRoot: expect.any(String),
    })
    expect(mockHandleExecution).toHaveBeenCalled()
  })

  it('returns 409 WORKSPACE_CLEANUP_FAILED and preserves task state when cleanup leaves residue', async () => {
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
    mockTaskFindUnique.mockResolvedValueOnce({
      id: 't1', sessionId: 's1', status: 'failed', description: '验证产出物',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      workspacePath: '/stale/worktree',
    })
    mockRemoveTaskWorktree.mockRejectedValueOnce(Object.assign(new Error('task 分支仍存在'), {
      code: 'WORKSPACE_CLEANUP_FAILED',
      state: { directoryExists: false, registrationExists: false, branchExists: true },
    }))

    const res = await POST(makeReq(), params)

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('WORKSPACE_CLEANUP_FAILED')
    expect(body.details).toEqual({ directoryExists: false, registrationExists: false, branchExists: true })
    expect(mockTaskUpdate).not.toHaveBeenCalled()
    expect(mockTaskUpdateMany).not.toHaveBeenCalled()
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('[❌-2] resets failed task to pending and clears cliSessionId before calling handleExecution', async () => {
    mockTaskFindUnique
      .mockResolvedValueOnce({  // 首次:redo handler 内
        id: 't1', sessionId: 's1', status: 'failed', description: '实现页面',
        assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      })
      .mockResolvedValueOnce({  // 第二次:return 时查 final status
        id: 't1', status: 'completed',
      })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('completed')

    // ❌-2 关键断言 1:task 重置时 cliSessionId 清空
    const resetCall = mockTaskUpdate.mock.calls.find(
      c => c[0].where.id === 't1' && c[0].data.status === 'pending'
    )
    expect(resetCall).toBeDefined()
    expect(resetCall[0].data.cliSessionId).toBeNull()
    expect(resetCall[0].data.correctionCount).toBe(0)

    // ❌-2 关键断言 2:SessionMember.cliSessionId 也被清
    expect(mockSessionMemberUpdateMany).toHaveBeenCalledWith({
      where: { sessionId: 's1', agentId: 'a1' },
      data: { cliSessionId: null },
    })

    // ❌-2 关键断言 3:调了 handleExecution(走主链路,享受 contract 全部保护)
    expect(mockHandleExecution).toHaveBeenCalled()
    const [msg, sessId, agents] = mockHandleExecution.mock.calls[0]
    expect(sessId).toBe('s1')
    expect(Array.isArray(agents)).toBe(true)
  })

  it('P3 #16: 非字符串 description 在推进 phase 前返回 400，不更新任务', async () => {
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 's1', status: 'failed', description: '原始描述',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })

    const res = await POST(makeReq({ description: 123 }), params)

    expect(res.status).toBe(400)
    expect(mockSessionUpdateMany).not.toHaveBeenCalled()
    expect(mockTaskUpdate).not.toHaveBeenCalled()
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('[❌-2] allows updating task description on redo', async () => {
    mockTaskFindUnique
      .mockResolvedValueOnce({
        id: 't1', sessionId: 's1', status: 'blocked', description: '原始描述',
        assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      })
      .mockResolvedValueOnce({ id: 't1', status: 'completed' })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq({ description: '新描述' }), params)
    expect(res.status).toBe(200)

    // 验证 description 被更新
    const resetCall = mockTaskUpdate.mock.calls.find(
      c => c[0].where.id === 't1' && c[0].data.status === 'pending'
    )
    expect(resetCall[0].data.description).toBe('新描述')
  })

  it('[❌-2] returns 500 when handleExecution throws', async () => {
    mockTaskFindUnique.mockResolvedValueOnce({
      id: 't1', sessionId: 's1', status: 'failed', description: 'x',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})
    mockHandleExecution.mockRejectedValue(new Error('orchestrator 崩了'))

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.status).toBe('failed')
    expect(body.error).toContain('崩了')
  })

  it('[❌-2] no assignedAgent → 仅重置 pending,不调 handleExecution', async () => {
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 's1', status: 'failed', description: 'x',
      assignedAgent: null, assignedAgentId: null, dependencies: '[]',
    })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('pending')
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('[❌-2] unblocks downstream tasks whose deps now all complete', async () => {
    mockTaskFindUnique
      .mockResolvedValueOnce({
        id: 't1', sessionId: 's1', status: 'failed', description: 'x',
        assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      })
      .mockResolvedValueOnce({ id: 't1', status: 'completed' })
    // 下游 task t2 blocked,依赖 t1
    mockTaskFindMany.mockResolvedValue([
      { id: 't2', status: 'blocked', dependencies: '["t1"]' },
    ])
    mockTaskUpdate.mockResolvedValue({})

    await POST(makeReq(), params)

    // t2 应被解锁回 pending
    const unblock = mockTaskUpdate.mock.calls.find(
      c => c[0].where.id === 't2' && c[0].data.status === 'pending'
    )
    expect(unblock).toBeDefined()
  })

  it('§3.2 B7: 下游解锁走条件写 where status=blocked（变异锚点：去条件必红）', async () => {
    mockTaskFindUnique
      .mockResolvedValueOnce({
        id: 't1', sessionId: 's1', status: 'failed', description: 'x',
        assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      })
      .mockResolvedValueOnce({ id: 't1', status: 'completed' })
    mockTaskFindMany.mockResolvedValue([
      { id: 't2', status: 'blocked', dependencies: '["t1"]' },
    ])

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(200)

    // 解锁写必须是 updateMany 且 where 带 status 前置并同步失效 cliSessionId（P2-1）
    const unblockWrite = mockTaskUpdateMany.mock.calls.find(
      c => c[0].data?.status === 'pending' && c[0].where?.id === 't2'
    )
    expect(unblockWrite).toBeTruthy()
    expect(unblockWrite![0].where).toEqual({ id: 't2', status: { in: ['blocked'] } })
    expect(unblockWrite![0].data).toMatchObject({ status: 'pending', cliSessionId: null })
  })

  it('§3.2 B6: 任务状态已变化（invalidate applied=false）→ 409 不重做', async () => {
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 's1', status: 'failed', description: 'x',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })
    mockSessionFindUnique.mockResolvedValue({ phase: 'execution', phaseStep: '' })
    mockTaskFindMany.mockResolvedValue([])
    // invalidate 的条件写不匹配（任务已被其他写者推进）→ applied:false → 409
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 })

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(409)
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('P2 回归守卫 T4: redo 在 align_pm(需求确认)阶段 → 400 拒绝,不调 handleExecution', async () => {
    mockTaskFindUnique.mockResolvedValueOnce({
      id: 't1', sessionId: 's1', status: 'failed', description: 'x',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })
    mockSessionFindUnique.mockResolvedValueOnce({ phase: 'alignment', phaseStep: 'pm_confirm' })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('需求确认')
    // 旧代码: 不查 phase,直接跑 handleExecution;新代码: 闸门拒绝
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('P2 T4: redo 在合法 phase(exec) → 先 transitionPhase 进 exec,再调 handleExecution', async () => {    mockTaskFindUnique
      .mockResolvedValueOnce({
        id: 't1', sessionId: 's1', status: 'failed', description: 'x',
        assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      })
      .mockResolvedValueOnce({ id: 't1', status: 'completed' })
    // 持久 mock: gate 与 transitionPhase 各读一次 session
    mockSessionFindUnique.mockResolvedValue({ phase: 'execution', phaseStep: '' })
    mockSessionUpdate.mockResolvedValue({})
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(200)
    // transitionPhase('execute') 写了 exec 态,确保 handleExecution 结束的 done 转移合法
    // §3.2: transitionPhase 走 session.updateMany 快照条件写（无条件 update 退役）
    expect(mockSessionUpdateMany).toHaveBeenCalledWith({ where: { id: 's1', phase: 'execution', phaseStep: '' }, data: { phase: 'execution', phaseStep: '' } })
    expect(mockHandleExecution).toHaveBeenCalled()
  })

  it('P2 T4: transitionPhase 失败(fail-closed) → 500 拒绝,不调 handleExecution', async () => {
    mockTaskFindUnique.mockResolvedValueOnce({
      id: 't1', sessionId: 's1', status: 'failed', description: 'x',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })
    // gate 读到 exec 放行,transitionPhase 再读时 session 丢失(模拟并发窗口/DB 异常)
    mockSessionFindUnique
      .mockResolvedValueOnce({ phase: 'execution', phaseStep: '' })
      .mockResolvedValueOnce(null)
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(500)
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('P2 回归守卫 T4: 未知/脏 phase 不兜底放行 → 400 状态异常,不调 handleExecution', async () => {
    mockTaskFindUnique.mockResolvedValueOnce({
      id: 't1', sessionId: 's1', status: 'failed', description: 'x',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })
    // alignment + 未知 step(漂移,如尾部空白):旧代码 stateFromSession 兜底 idle 会放行
    mockSessionFindUnique.mockResolvedValueOnce({ phase: 'alignment', phaseStep: 'pm_confirm ' })
    mockTaskFindMany.mockResolvedValue([])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq(), params)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('状态异常')
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('P2 T4 + P1-6: idle/exec/done 及已批准的 align_arch/align_qa 放行，未批准的 align_arch/align_qa 拒绝 400', async () => {
    const directStates = [
      { phase: 'idle', phaseStep: '' },
      { phase: 'execution', phaseStep: '' },
      { phase: 'done', phaseStep: '' },
    ]
    for (const s of directStates) {
      mockHandleExecution.mockClear()
      mockTaskFindUnique
        .mockReset()
        .mockResolvedValueOnce({ id: 't1', sessionId: 's1', status: 'failed', description: 'x', assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]' })
        .mockResolvedValueOnce({ id: 't1', status: 'completed' })
      mockSessionFindUnique.mockReset().mockResolvedValue(s)
      mockSessionUpdate.mockReset()
      mockTaskFindMany.mockReset().mockResolvedValue([{ id: 't1' }])
      mockMessageFindMany.mockReset().mockResolvedValue([])
      mockTaskUpdate.mockReset().mockResolvedValue({})

      const res = await POST(makeReq(), params)
      expect(res.status).toBe(200)
      expect(mockHandleExecution).toHaveBeenCalledTimes(1)
    }

    const alignStates = [
      { phase: 'alignment', phaseStep: 'architect_plan' },
      { phase: 'alignment', phaseStep: 'agent_qa' },
    ]
    const planId = buildPlanId(['t1'])
    for (const s of alignStates) {
      // Unapproved plan in alignment -> 400 PLAN_NOT_APPROVED
      mockHandleExecution.mockClear()
      mockTaskFindUnique
        .mockReset()
        .mockResolvedValueOnce({ id: 't1', sessionId: 's1', status: 'failed', description: 'x', assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]' })
      mockSessionFindUnique.mockReset().mockResolvedValue(s)
      mockTaskFindMany.mockReset().mockResolvedValue([{ id: 't1' }])
      mockMessageFindMany.mockReset().mockResolvedValue([])
      const denied = await POST(makeReq(), params)
      expect(denied.status).toBe(400)
      expect((await denied.json()).error).toBe('PLAN_NOT_APPROVED')
      expect(mockHandleExecution).not.toHaveBeenCalled()

      // Explicitly approved plan -> 200 and executes
      mockTaskFindUnique
        .mockReset()
        .mockResolvedValueOnce({ id: 't1', sessionId: 's1', status: 'failed', description: 'x', assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]' })
        .mockResolvedValueOnce({ id: 't1', status: 'completed' })
      mockSessionFindUnique.mockReset().mockResolvedValue(s)
      mockTaskFindMany.mockReset().mockResolvedValue([{ id: 't1' }])
      mockMessageFindMany.mockReset().mockResolvedValue([
        { role: 'agent', agentId: '架构师', rawContent: formatPlanMessage('plan', planId) },
        { role: 'user', rawContent: '确认执行' },
        { role: 'system', rawContent: `${PLAN_APPROVAL_PREFIX}${planId}` },
      ])
      const allowed = await POST(makeReq(), params)
      expect(allowed.status).toBe(200)
      expect(mockHandleExecution).toHaveBeenCalledTimes(1)
    }
  })

  it('会话忙时回 429 且不执行（fail-closed，防 phase 并发写）', async () => {
    mockAcquireSessionLock.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'SESSION_BUSY' }))
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 's1', status: 'failed',
      description: 'x', assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
    })
    const res = await POST(makeReq(), params)
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('60')
    const body = await res.json()
    expect(body.error).toContain('正忙')
    expect(mockHandleExecution).not.toHaveBeenCalled()
    expect(mockTaskUpdate).not.toHaveBeenCalled()
  })

  it('allows completed task with acceptBlockedReason=no_declared_files to redo with declaredFiles', async () => {
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
    const blockedTrace = JSON.stringify([
      {
        ts: '2026-12-06T00:00:00.000Z',
        event: 'review',
        status: 'pending',
        baseSha: 'base',
        commitSha: 'c1',
        branch: 'task/t1',
        files: ['src/app.ts'],
        declaredFiles: [],
        undeclared: ['src/app.ts'],
        cleanedUndeclared: [],
        acceptBlockedReason: 'no_declared_files',
      },
    ])
    mockTaskFindUnique
      .mockResolvedValueOnce({
        id: 't1',
        sessionId: 's1',
        status: 'completed',
        description: '实现入口',
        assignedAgent: FAKE_AGENT,
        assignedAgentId: 'a1',
        dependencies: '[]',
        declaredFiles: '[]',
        trace: blockedTrace,
        workspacePath: '/stale/wt',
      })
      .mockResolvedValueOnce({ id: 't1', status: 'completed' })
    mockTaskFindMany.mockResolvedValue([
      { id: 't1', status: 'pending', dependencies: '[]' },
      { id: 't2', status: 'completed', dependencies: '["t1"]' },
    ])
    mockTaskUpdate.mockResolvedValue({})

    const res = await POST(makeReq({ declaredFiles: ['src/app.ts', './src/app.ts'] }), params)

    expect(res.status).toBe(200)
    expect(mockTaskUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 't1' },
      data: expect.objectContaining({
        status: 'pending',
        declaredFiles: JSON.stringify(['src/app.ts']),
      }),
    }))
    // Downstream dependent t2 is invalidated for re-run
    expect(mockTaskUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 't2' },
      data: expect.objectContaining({ status: 'pending', workspacePath: null }),
    }))
    expect(mockHandleExecution).toHaveBeenCalledTimes(1)
  })

  it('rejects completed no_declared_files redo when declaredFiles is missing or contains path traversal', async () => {
    const blockedTrace = JSON.stringify([
      { ts: '2026-12-06T00:00:00.000Z', event: 'review', status: 'pending', acceptBlockedReason: 'no_declared_files' },
    ])
    mockTaskFindUnique.mockResolvedValue({
      id: 't1', sessionId: 's1', status: 'completed', description: '实现入口',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      declaredFiles: '[]', trace: blockedTrace,
    })

    const resEmpty = await POST(makeReq({ declaredFiles: [] }), params)
    expect(resEmpty.status).toBe(400)

    const resTraversal = await POST(makeReq({ declaredFiles: ['../secret.env'] }), params)
    expect(resTraversal.status).toBe(400)
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })

  it('preserves stored contract acceptance.commands / requirementIds / schemaMode when redo patches declaredFiles', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-redo-contract-'))
    try {
      vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
      vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', tempRoot)
      const storedContract: TaskContract = {
        version: 1,
        taskId: 't1',
        requirementIds: ['req-1'],
        intent: { goal: '实现页面并跑测试', nonGoals: [] },
        capabilities: {
          requiredTools: ['Read', 'Write', 'Bash'],
          allowedPaths: ['src/a.ts'],
          allowedScopes: ['src/**'],
          allowNetwork: false,
          allowBackgroundProcesses: false,
        },
        deliverables: [
          { path: 'src/a.ts', kind: 'file', required: true, mustChange: true },
        ],
        acceptance: {
          commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          schemaMode: 'soft',
          allowNoChange: false,
        },
        budget: { maxCorrections: 3, deadlineMs: 900_000 },
        cleanup: { worktree: true, terminateProcesses: true },
      }
      const saved = saveTaskContract('s1', storedContract, tempRoot)
      const trace = JSON.stringify([
        { ts: '2026-12-25T00:00:00.000Z', event: 'contract', message: `v1 sha256:${saved.hash.slice(0, 12)}`, contract: { contractId: 't1', hash: saved.hash, version: 1, path: saved.path } },
        { ts: '2026-12-25T00:00:01.000Z', event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { hash: 'h', ok: false, diffState: 'changed', summary: 'FAIL' } },
      ])
      mockTaskFindUnique
        .mockResolvedValueOnce({
          id: 't1', sessionId: 's1', status: 'failed', description: '实现页面并跑测试',
          assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
          declaredFiles: '["src/a.ts"]', outputSchema: null, trace,
        })
        .mockResolvedValueOnce({ id: 't1', status: 'completed' })
      mockTaskFindMany.mockResolvedValue([])
      mockTaskUpdate.mockResolvedValue({})

      const res = await POST(makeReq({ declaredFiles: ['src/a.ts', 'src/a.test.ts'] }), params)
      expect(res.status).toBe(200)

      const updated = loadTaskContract('s1', 't1', tempRoot)
      expect(updated).not.toBeNull()
      expect(updated!.acceptance.commands).toEqual([
        { cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true },
      ])
      expect(updated!.acceptance.schemaMode).toBe('soft')
      expect(updated!.requirementIds).toEqual(['req-1'])
      expect(updated!.capabilities.allowedPaths).toEqual(['src/a.ts', 'src/a.test.ts'])
      expect(updated!.capabilities.allowedScopes).toEqual(['src/**'])
      expect(updated!.deliverables).toEqual([
        { path: 'src/a.ts', kind: 'file', required: true, mustChange: true },
        { path: 'src/a.test.ts', kind: 'test', required: true, mustChange: true },
      ])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('syncs allowNoChange=false and requiredTools += Write when no_declared_files redo adds files', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-redo-nodeclared-'))
    try {
      vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
      vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', tempRoot)
      const storedContract: TaskContract = {
        version: 1,
        taskId: 't1',
        requirementIds: ['req-1'],
        intent: { goal: '输出交付物', nonGoals: [] },
        capabilities: {
          requiredTools: ['Read'],
          allowedPaths: [],
          allowNetwork: false,
          allowBackgroundProcesses: false,
        },
        deliverables: [],
        acceptance: {
          commands: [{ cwd: '.', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
          schemaMode: 'soft',
          allowNoChange: true,
        },
        budget: { maxCorrections: 3, deadlineMs: 900_000 },
        cleanup: { worktree: true, terminateProcesses: true },
      }
      const saved = saveTaskContract('s1', storedContract, tempRoot)
      const trace = JSON.stringify([
        { ts: '2026-12-25T00:00:00.000Z', event: 'contract', message: `v1 sha256:${saved.hash.slice(0, 12)}`, contract: { contractId: 't1', hash: saved.hash, version: 1, path: saved.path } },
        {
          ts: '2026-12-25T00:00:01.000Z', event: 'review', status: 'pending',
          baseSha: 'b', commitSha: 'c', branch: 'task/t1', files: ['src/new.ts'], declaredFiles: [],
          undeclared: [], cleanedUndeclared: [], acceptBlockedReason: 'no_declared_files',
        },
      ])
      mockTaskFindUnique
        .mockResolvedValueOnce({
          id: 't1', sessionId: 's1', status: 'completed', description: '输出交付物',
          assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
          declaredFiles: '[]', outputSchema: null, trace,
        })
        .mockResolvedValueOnce({ id: 't1', status: 'completed' })
      mockTaskFindMany.mockResolvedValue([
        { id: 't1', status: 'pending', dependencies: '[]' },
        { id: 't2', status: 'completed', dependencies: '["t1"]' },
      ])
      mockTaskUpdate.mockResolvedValue({})

      const res = await POST(makeReq({ declaredFiles: ['src/new.ts'] }), params)
      expect(res.status).toBe(200)

      const updated = loadTaskContract('s1', 't1', tempRoot)
      expect(updated).not.toBeNull()
      expect(updated!.acceptance.allowNoChange).toBe(false)
      expect(updated!.acceptance.commands).toEqual([
        { cwd: '.', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true },
      ])
      expect(updated!.capabilities.requiredTools).toEqual(expect.arrayContaining(['Read', 'Write']))
      expect(updated!.capabilities.allowedPaths).toEqual(['src/new.ts'])
      expect(updated!.deliverables).toEqual([
        { path: 'src/new.ts', kind: 'file', required: true, mustChange: true },
      ])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('still rejects ordinary completed task redo even when declaredFiles is provided', async () => {
    mockTaskFindUnique.mockResolvedValueOnce({
      id: 't1', sessionId: 's1', status: 'completed', description: '普通已完成任务',
      assignedAgent: FAKE_AGENT, assignedAgentId: 'a1', dependencies: '[]',
      declaredFiles: '["a.ts"]', trace: '[]',
    })

    const res = await POST(makeReq({ declaredFiles: ['a.ts'] }), params)
    expect(res.status).toBe(400)
    expect(mockHandleExecution).not.toHaveBeenCalled()
  })
})
