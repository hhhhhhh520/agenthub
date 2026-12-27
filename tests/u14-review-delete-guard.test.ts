import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  acceptTask: vi.fn(),
  rejectTask: vi.fn(),
  rollbackTask: vi.fn(),
  acquireSessionLock: vi.fn(),
}))

vi.mock('@/lib/u14/actions', () => ({
  acceptTask: mocks.acceptTask,
  rejectTask: mocks.rejectTask,
  rollbackTask: mocks.rollbackTask,
  ReviewActionError: class ReviewActionError extends Error {
    constructor(public readonly code: string, message: string) {
      super(message)
      this.name = 'ReviewActionError'
    }
  },
}))

vi.mock('@/lib/session-lock', () => ({
  acquireSessionLock: mocks.acquireSessionLock,
}))

import { POST as accept } from '@/app/api/sessions/[id]/tasks/[taskId]/accept/route'
import { POST as reject } from '@/app/api/sessions/[id]/tasks/[taskId]/reject/route'
import { POST as rollback } from '@/app/api/sessions/[id]/tasks/[taskId]/rollback/route'
import { ReviewActionError } from '@/lib/u14/actions'
import { clearSessionDeleting, markSessionDeleting } from '@/lib/session-lifecycle'

const params = { params: Promise.resolve({ id: 's1', taskId: 't1' }) }

function request(path: string, body?: object) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    ...(body && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
  mocks.acquireSessionLock.mockResolvedValue(() => {})
  markSessionDeleting('s1')
})

afterEach(() => {
  clearSessionDeleting('s1')
  vi.unstubAllEnvs()
})

describe('U14 review routes refuse to start while the session is deleting', () => {
  it('accept returns 409 before acquiring the lock or touching the task', async () => {
    const res = await accept(request('/api/sessions/s1/tasks/t1/accept', {}), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'SESSION_DELETING' })
    expect(mocks.acquireSessionLock).not.toHaveBeenCalled()
    expect(mocks.acceptTask).not.toHaveBeenCalled()
  })

  it('reject returns 409 before acquiring the lock or touching the task', async () => {
    const res = await reject(request('/api/sessions/s1/tasks/t1/reject'), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'SESSION_DELETING' })
    expect(mocks.acquireSessionLock).not.toHaveBeenCalled()
    expect(mocks.rejectTask).not.toHaveBeenCalled()
  })

  it('rollback returns 409 before acquiring the lock or touching the task', async () => {
    const res = await rollback(request('/api/sessions/s1/tasks/t1/rollback', {}), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'SESSION_DELETING' })
    expect(mocks.acquireSessionLock).not.toHaveBeenCalled()
    expect(mocks.rollbackTask).not.toHaveBeenCalled()
  })

  it('accept rechecks deletion after a queued lock acquisition', async () => {
    clearSessionDeleting('s1')
    const release = vi.fn()
    mocks.acquireSessionLock.mockImplementationOnce(async () => {
      markSessionDeleting('s1')
      return release
    })

    const res = await accept(request('/api/sessions/s1/tasks/t1/accept', {}), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'SESSION_DELETING' })
    expect(mocks.acceptTask).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalled()
  })

  it('reject rechecks deletion after a queued lock acquisition', async () => {
    clearSessionDeleting('s1')
    const release = vi.fn()
    mocks.acquireSessionLock.mockImplementationOnce(async () => {
      markSessionDeleting('s1')
      return release
    })

    const res = await reject(request('/api/sessions/s1/tasks/t1/reject'), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'SESSION_DELETING' })
    expect(mocks.rejectTask).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalled()
  })

  it('rollback rechecks deletion after a queued lock acquisition', async () => {
    clearSessionDeleting('s1')
    const release = vi.fn()
    mocks.acquireSessionLock.mockImplementationOnce(async () => {
      markSessionDeleting('s1')
      return release
    })

    const res = await rollback(request('/api/sessions/s1/tasks/t1/rollback', {}), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'SESSION_DELETING' })
    expect(mocks.rollbackTask).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalled()
  })
})

describe('U14 accept route error mapping', () => {
  it('maps ACCEPT_FILE_LOCKED to 409 so the client can retry', async () => {
    clearSessionDeleting('s1')
    mocks.acceptTask.mockRejectedValueOnce(
      new ReviewActionError('ACCEPT_FILE_LOCKED', 'file_locked: src/a.ts (EBUSY)'),
    )

    const res = await accept(request('/api/sessions/s1/tasks/t1/accept', {}), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'ACCEPT_FILE_LOCKED' })
  })
})
