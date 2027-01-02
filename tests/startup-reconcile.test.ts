import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// §3.3 接线守卫：中断恢复 reconcile 与 U14 工作区恢复必须在 app 启动时执行（src/instrumentation.ts register()）。

const { mockSessionFindMany, mockReconcileU14, mockReconcile } = vi.hoisted(() => ({
  mockSessionFindMany: vi.fn(),
  mockReconcileU14: vi.fn(),
  mockReconcile: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    session: { findMany: mockSessionFindMany },
  },
}))

vi.mock('@/lib/u14/reconcile', () => ({
  reconcileU14Workspaces: mockReconcileU14,
}))

vi.mock('@/lib/services/reconcile', () => ({
  reconcileInterruptedSessions: mockReconcile,
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  mockReconcileU14.mockResolvedValue(undefined)
  mockReconcile.mockResolvedValue(0)
  mockSessionFindMany.mockResolvedValue([])
})

afterEach(() => {
  delete process.env.NEXT_RUNTIME
})

describe('instrumentation.register — 启动时中断恢复与 U14 回收接线（§3.3）', () => {
  it('nodejs runtime：register() 调用 reconcileInterruptedSessions 与 reconcileU14Workspaces', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'

    const { register } = await import('@/instrumentation')
    await register()

    expect(mockReconcile).toHaveBeenCalledTimes(1)
    expect(mockReconcileU14).toHaveBeenCalledTimes(1)
  })

  it('reconcile 抛错不阻塞启动（best-effort），U14 工作区恢复照常执行', async () => {
    process.env.NEXT_RUNTIME = 'nodejs'
    mockReconcile.mockRejectedValue(new Error('db not ready'))
    mockSessionFindMany.mockResolvedValue([{ id: 's1' }])

    const { register } = await import('@/instrumentation')
    await expect(register()).resolves.toBeUndefined()

    expect(mockReconcileU14).toHaveBeenCalledWith(new Set(['s1']))
  })

  it('非 nodejs runtime（edge）直接返回，不调 reconcile', async () => {
    process.env.NEXT_RUNTIME = 'edge'

    const { register } = await import('@/instrumentation')
    await register()

    expect(mockReconcile).not.toHaveBeenCalled()
    expect(mockReconcileU14).not.toHaveBeenCalled()
  })
})
