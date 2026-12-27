import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  updates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    task: {
      updateMany: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        state.updates.push(args)
        return { count: 1 }
      },
    },
  },
}))

import { enforceSystemVerification } from '../src/lib/execution/verification-gate'

function verifyTask(status: string, result: string | null = null) {
  return {
    id: 'verify-1',
    description: '[系统验证任务] 验证产出物',
    status,
    result,
    trace: '[]',
  }
}

function events() {
  const out: Array<{ type?: string; content?: string }> = []
  return { out, sendEvent: (event: { type?: string; content?: string }) => out.push(event) }
}

beforeEach(() => {
  state.updates.length = 0
})

describe('enforceSystemVerification status handling', () => {
  it('leaves a pending verification task pending and does not emit a failure', async () => {
    const task = verifyTask('pending')
    const { out, sendEvent } = events()
    const gate = await enforceSystemVerification({ sessionId: 's1', tasks: [task], sendEvent })

    expect(gate.status).toBe('waiting')
    expect(gate.ok).toBe(false)
    expect(task.status).toBe('pending')
    expect(state.updates).toHaveLength(0)
    expect(out).toHaveLength(0)
  })

  it('treats a blocked verification task as waiting, not failed', async () => {
    const task = verifyTask('blocked')
    const { out, sendEvent } = events()
    const gate = await enforceSystemVerification({ sessionId: 's1', tasks: [task], sendEvent })

    expect(gate.status).toBe('waiting')
    expect(gate.waitingTaskIds).toEqual(['verify-1'])
    expect(task.status).toBe('blocked')
    expect(state.updates).toHaveLength(0)
    expect(out).toHaveLength(0)
  })

  it('marks a completed verification task with FAIL as failed and emits the failure events', async () => {
    const task = verifyTask('completed', '页面不可用\nVERIFY_RESULT: FAIL')
    const { out, sendEvent } = events()
    const gate = await enforceSystemVerification({ sessionId: 's1', tasks: [task], sendEvent })

    expect(gate.status).toBe('fail')
    expect(task.status).toBe('failed')
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0].data.status).toBe('failed')
    expect(String(state.updates[0].data.trace)).toContain('"event":"verification"')
    expect(String(state.updates[0].data.trace)).toContain('"event":"error"')
    expect(out.some(e => e.type === 'awaiting_user_input' && e.content === 'system_verification_failed')).toBe(true)
  })

  it('records PASS without changing the completed status', async () => {
    const task = verifyTask('completed', '检查完成\nVERIFY_RESULT: PASS')
    const { out, sendEvent } = events()
    const gate = await enforceSystemVerification({ sessionId: 's1', tasks: [task], sendEvent })

    expect(gate.status).toBe('pass')
    expect(task.status).toBe('completed')
    expect(state.updates).toHaveLength(1)
    expect(state.updates[0].data.status).toBeUndefined()
    expect(String(state.updates[0].data.trace)).toContain('"status":"pass"')
    expect(out).toHaveLength(0)
  })
})
