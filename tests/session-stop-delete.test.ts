import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSessionDeleting, isSessionDeleting } from '@/lib/session-lifecycle'
import { getWorkspacePaths } from '@/lib/u14/workspace'

const mocks = vi.hoisted(() => ({
  sessionFindUnique: vi.fn(),
  sessionDelete: vi.fn(),
  attachmentFindMany: vi.fn(),
  cleanupAttachmentFiles: vi.fn(),
  cleanupShadowGit: vi.fn(),
  cancelByOwnerSession: vi.fn(),
  waitForSessionUnlock: vi.fn(),
  acquireSessionLock: vi.fn(),
  releaseLock: vi.fn(),
  requestSessionCancel: vi.fn(),
  clearSessionCancel: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    session: { findUnique: mocks.sessionFindUnique, delete: mocks.sessionDelete },
    attachment: { findMany: mocks.attachmentFindMany },
  },
}))

vi.mock('@/lib/adapter/process-registry', () => ({
  processRegistry: { cancelByOwnerSession: mocks.cancelByOwnerSession },
}))

vi.mock('@/lib/session-lock', () => ({
  waitForSessionUnlock: mocks.waitForSessionUnlock,
  acquireSessionLock: mocks.acquireSessionLock,
}))

vi.mock('@/lib/cancellation', () => ({
  requestSessionCancel: mocks.requestSessionCancel,
  clearSessionCancel: mocks.clearSessionCancel,
}))

vi.mock('@/lib/attachment-cleanup', () => ({
  cleanupAttachmentFiles: mocks.cleanupAttachmentFiles,
}))

vi.mock('@/lib/services/shadow-git', () => ({
  cleanupShadowGit: mocks.cleanupShadowGit,
}))

import { DELETE } from '@/app/api/sessions/[id]/route'
import { POST as stopPOST } from '@/app/api/sessions/[id]/stop/route'

const params = { params: Promise.resolve({ id: 's1' }) }
const tempRoots: string[] = []

function makeU14Workspace(withOperation: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'u14-delete-guard-'))
  tempRoots.push(root)
  vi.stubEnv('AGENTHUB_U14_ISOLATION', 'on')
  vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', root)
  const paths = getWorkspacePaths('s1', root)
  mkdirSync(paths.root, { recursive: true })
  writeFileSync(paths.metaPath, JSON.stringify({
    version: 1,
    sessionId: 's1',
    projectDir: '/tmp/project',
    operation: withOperation ? { type: 'accept', stage: 'prepared' } : null,
  }))
  return paths
}

function req() {
  return new Request('http://localhost/api/sessions/s1', { method: 'DELETE' })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timeout')
    await new Promise(r => setTimeout(r, 5))
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
  tempRoots.length = 0
})

beforeEach(() => {
  vi.clearAllMocks()
  clearSessionDeleting('s1')
  mocks.sessionFindUnique.mockResolvedValue({ projectDir: '/tmp/project' })
  mocks.sessionDelete.mockResolvedValue({})
  mocks.attachmentFindMany.mockResolvedValue([])
  mocks.cleanupAttachmentFiles.mockResolvedValue(undefined)
  mocks.cancelByOwnerSession.mockResolvedValue({ total: 1, exited: 1, unconfirmed: [] })
  mocks.waitForSessionUnlock.mockResolvedValue(true)
  mocks.acquireSessionLock.mockResolvedValue(mocks.releaseLock)
})

describe('DELETE /api/sessions/[id] — 取消 → 退出 → 锁释放 → 删除', () => {
  it('全部确认后才删除，并按顺序执行', async () => {
    const res = await DELETE(req(), params)
    expect(res.status).toBe(200)

    expect(mocks.requestSessionCancel).toHaveBeenCalledWith('s1')
    expect(mocks.cancelByOwnerSession).toHaveBeenCalledWith('s1', { graceMs: 5000, forceMs: 5000 })
    expect(mocks.waitForSessionUnlock).toHaveBeenCalledWith('s1', 30000)
    expect(mocks.sessionDelete).toHaveBeenCalledWith({ where: { id: 's1' } })
    expect(mocks.clearSessionCancel).toHaveBeenCalledWith('s1')

    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0]
    expect(order(mocks.requestSessionCancel)).toBeLessThan(order(mocks.cancelByOwnerSession))
    expect(order(mocks.cancelByOwnerSession)).toBeLessThan(order(mocks.waitForSessionUnlock))
    expect(order(mocks.waitForSessionUnlock)).toBeLessThan(order(mocks.acquireSessionLock))
    expect(order(mocks.acquireSessionLock)).toBeLessThan(order(mocks.cleanupAttachmentFiles))
    expect(order(mocks.sessionDelete)).toBeLessThan(order(mocks.releaseLock))
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('P2-03: DELETE 清理窗口内并发 stop 不清取消标记', async () => {
    const gate = deferred<void>()
    mocks.attachmentFindMany.mockImplementationOnce(async () => {
      await gate.promise
      return []
    })

    const deleting = DELETE(req(), params)
    await waitUntil(() => mocks.attachmentFindMany.mock.calls.length > 0)
    expect(isSessionDeleting('s1')).toBe(true)

    const stopRes = await stopPOST(new Request('http://localhost', { method: 'POST' }), params)
    expect(stopRes.status).toBe(202)
    expect(await stopRes.json()).toMatchObject({ stopped: false, deleting: true })
    expect(mocks.clearSessionCancel).not.toHaveBeenCalled()

    gate.resolve()
    const res = await deleting
    expect(res.status).toBe(200)
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('P2-03 F5: 并发 DELETE 只允许第一个持有 deleting，第二个拒绝且不破坏屏障', async () => {
    const gate = deferred<void>()
    mocks.attachmentFindMany.mockImplementationOnce(async () => {
      await gate.promise
      return []
    })

    const first = DELETE(req(), params)
    await waitUntil(() => mocks.attachmentFindMany.mock.calls.length > 0)
    expect(isSessionDeleting('s1')).toBe(true)

    const second = await DELETE(req(), params)
    expect(second.status).toBe(409)
    expect(await second.json()).toMatchObject({ error: expect.stringContaining('删除') })
    expect(isSessionDeleting('s1')).toBe(true)

    // 第二个 DELETE 不能清掉第一个的屏障；stop 仍须保留取消标记。
    const stopRes = await stopPOST(new Request('http://localhost', { method: 'POST' }), params)
    expect(stopRes.status).toBe(202)
    expect(await stopRes.json()).toMatchObject({ stopped: false, deleting: true })
    expect(mocks.clearSessionCancel).not.toHaveBeenCalled()

    gate.resolve()
    const firstRes = await first
    expect(firstRes.status).toBe(200)
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('P2-03: deleting 保持到 DB 删除完成', async () => {
    const gate = deferred<void>()
    mocks.sessionDelete.mockImplementationOnce(async () => {
      await gate.promise
      return {}
    })

    const deleting = DELETE(req(), params)
    await waitUntil(() => mocks.sessionDelete.mock.calls.length > 0)
    expect(isSessionDeleting('s1')).toBe(true)

    gate.resolve()
    const res = await deleting
    expect(res.status).toBe(200)
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('进程未确认退出 → 409，不删 DB、不清取消标记', async () => {
    mocks.cancelByOwnerSession.mockResolvedValue({ total: 1, exited: 0, unconfirmed: ['key-1'] })

    const res = await DELETE(req(), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ unconfirmed: ['key-1'] })
    expect(mocks.sessionDelete).not.toHaveBeenCalled()
    expect(mocks.clearSessionCancel).not.toHaveBeenCalled()
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('业务锁未释放 → 409，不删 DB', async () => {
    mocks.waitForSessionUnlock.mockResolvedValue(false)

    const res = await DELETE(req(), params)

    expect(res.status).toBe(409)
    expect(mocks.sessionDelete).not.toHaveBeenCalled()
    expect(mocks.clearSessionCancel).not.toHaveBeenCalled()
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('U14: 未完成审查操作存在时拒绝删除，保留日志与备份', async () => {
    const paths = makeU14Workspace(true)

    const res = await DELETE(req(), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'OPERATION_PENDING' })
    expect(mocks.cancelByOwnerSession).not.toHaveBeenCalled()
    expect(mocks.sessionDelete).not.toHaveBeenCalled()
    expect(existsSync(paths.metaPath)).toBe(true)
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('U14: 等锁期间出现未完成操作时，删除前二次检查仍拒绝并保留现场', async () => {
    const paths = makeU14Workspace(false)
    mocks.waitForSessionUnlock.mockImplementationOnce(async () => {
      writeFileSync(paths.metaPath, JSON.stringify({
        version: 1,
        sessionId: 's1',
        projectDir: '/tmp/project',
        operation: { type: 'accept', stage: 'prepared' },
      }))
      return true
    })

    const res = await DELETE(req(), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'OPERATION_PENDING' })
    expect(mocks.cleanupAttachmentFiles).not.toHaveBeenCalled()
    expect(mocks.sessionDelete).not.toHaveBeenCalled()
    expect(existsSync(paths.metaPath)).toBe(true)
    expect(isSessionDeleting('s1')).toBe(false)
  })

  it('U14: 关闭开关后仍拒绝删除带未完成日志的会话', async () => {
    const paths = makeU14Workspace(true)
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'off')

    const res = await DELETE(req(), params)

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'OPERATION_PENDING' })
    expect(mocks.sessionDelete).not.toHaveBeenCalled()
    expect(existsSync(paths.metaPath)).toBe(true)
  })

  it('U14: 关闭开关后仍清理无日志的旧工作区', async () => {
    const paths = makeU14Workspace(false)
    vi.stubEnv('AGENTHUB_U14_ISOLATION', 'off')

    const res = await DELETE(req(), params)

    expect(res.status).toBe(200)
    expect(mocks.sessionDelete).toHaveBeenCalledWith({ where: { id: 's1' } })
    expect(existsSync(paths.root)).toBe(false)
  })

  it('P2-03: DELETE 失败路径清理 deleting 标记，允许重试', async () => {
    const gate = deferred<void>()
    mocks.cancelByOwnerSession.mockImplementationOnce(async () => {
      await gate.promise
      return { total: 1, exited: 0, unconfirmed: ['key-1'] }
    })

    const first = DELETE(req(), params)
    await waitUntil(() => mocks.cancelByOwnerSession.mock.calls.length > 0)
    expect(isSessionDeleting('s1')).toBe(true)

    gate.resolve()
    const firstRes = await first
    expect(firstRes.status).toBe(409)
    expect(isSessionDeleting('s1')).toBe(false)

    const retryRes = await DELETE(req(), params)
    expect(retryRes.status).toBe(200)
    expect(isSessionDeleting('s1')).toBe(false)
  })
})

describe('POST /api/sessions/[id]/stop — 只停止不删除', () => {
  it('确认停止 → 200，清取消标记，不删会话', async () => {
    const res = await stopPOST(new Request('http://localhost', { method: 'POST' }), params)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ stopped: true, total: 1, exited: 1 })

    expect(mocks.requestSessionCancel).toHaveBeenCalledWith('s1')
    expect(mocks.cancelByOwnerSession).toHaveBeenCalledWith('s1', { graceMs: 5000, forceMs: 5000 })
    expect(mocks.clearSessionCancel).toHaveBeenCalledWith('s1')
    expect(mocks.sessionDelete).not.toHaveBeenCalled()
  })

  it('未确认退出 → 202，保留取消标记，防止被杀期间重建', async () => {
    mocks.cancelByOwnerSession.mockResolvedValue({ total: 1, exited: 0, unconfirmed: ['key-1'] })

    const res = await stopPOST(new Request('http://localhost', { method: 'POST' }), params)
    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ stopped: false, unconfirmed: ['key-1'] })
    expect(mocks.clearSessionCancel).not.toHaveBeenCalled()
  })

  it('会话不存在 → 404', async () => {
    mocks.sessionFindUnique.mockResolvedValue(null)
    const res = await stopPOST(new Request('http://localhost', { method: 'POST' }), params)
    expect(res.status).toBe(404)
  })
})
