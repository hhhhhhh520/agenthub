import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'

function createFakeProcess() {
  const proc: any = new EventEmitter()
  proc.pid = Math.floor(Math.random() * 90000) + 1000
  proc.stdin = new PassThrough()
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()
  proc.exitCode = null
  proc.kill = vi.fn()
  proc.unref = vi.fn()
  return proc
}

let taskkillProcs: any[] = []
let taskkillExitCode = 0

const mockSpawn = vi.fn((command: string) => {
  const proc = createFakeProcess()
  if (command === 'taskkill') {
    taskkillProcs.push(proc)
    // 模拟 taskkill 自身很快退出；P2-08 的确认逻辑会等待这个 exit code。
    setTimeout(() => {
      if (proc.exitCode !== null) return
      proc.exitCode = taskkillExitCode
      proc.emit('exit', taskkillExitCode)
    }, 5)
  }
  return proc
})

vi.mock('child_process', () => ({
  spawn: (...args: any[]) => mockSpawn(...args),
}))

let processRegistry: any
let cancellation: typeof import('@/lib/cancellation')

beforeEach(async () => {
  vi.clearAllMocks()
  taskkillProcs = []
  taskkillExitCode = 0

  delete (globalThis as any).__processRegistry
  delete (globalThis as any).__processRegistryCleanupTimer
  delete (globalThis as any).__processRegistryShutdownRegistered

  vi.resetModules()
  cancellation = await import('@/lib/cancellation')
  const mod = await import('@/lib/adapter/process-registry')
  processRegistry = mod.processRegistry
})

afterEach(() => {
  try { processRegistry.killAll() } catch {}
  for (const id of ['s1', 's2', 's-cancel']) cancellation.clearSessionCancel(id)
})

function registerFake(key: string, chatSessionId: string, workDir: string) {
  const proc = createFakeProcess()
  processRegistry.registerExternal(key, proc, { workDir, chatSessionId })
  return proc
}

describe('ProcessRegistry — 会话取消与真实退出', () => {
  it('取消后的 session 拒绝 registerExternal（不登记进程）', () => {
    cancellation.requestSessionCancel('s-cancel')
    expect(() => registerFake('cancel-key', 's-cancel', '/tmp/cancel'))
      .toThrow(cancellation.SessionCancelledError)
  })

  it('cancelByOwnerSession 只终止归属会话，另一个会话的进程保留', async () => {
    const p1 = registerFake('key-s1', 's1', '/tmp/s1')
    const p2 = registerFake('key-s2', 's2', '/tmp/s2')

    setTimeout(() => p1.emit('exit', 0), 5)

    const result = await processRegistry.cancelByOwnerSession('s1', { graceMs: 50, forceMs: 100 })

    expect(result).toMatchObject({ total: 1, exited: 1, unconfirmed: [] })
    expect((processRegistry as any).registry.size).toBe(1)
    expect([...(processRegistry as any).registry.values()].some(e => e.process === p2)).toBe(true)
  })

  it('优雅窗口不退出 → 强制 taskkill /F，并等待真实 exit', async () => {
    const p = registerFake('force-key', 's1', '/tmp/force')
    setTimeout(() => p.emit('exit', 0), 30)

    const result = await processRegistry.cancelByOwnerSession('s1', { graceMs: 10, forceMs: 100 })

    expect(result).toMatchObject({ total: 1, exited: 1, unconfirmed: [] })
    const taskkills = mockSpawn.mock.calls.filter(c => c[0] === 'taskkill')
    expect(taskkills.length).toBeGreaterThanOrEqual(2)
    expect(taskkills.some(c => Array.isArray(c[1]) && c[1].includes('/F'))).toBe(true)
  })

  it('P2-08: 父进程退出但 taskkill 树确认失败 → unconfirmed', async () => {
    taskkillExitCode = 1
    const p = registerFake('tree-unconfirmed', 's1', '/tmp/tree')
    setTimeout(() => p.emit('exit', 0), 5)

    const result = await processRegistry.cancelByOwnerSession('s1', { graceMs: 50, forceMs: 50 })

    expect(result.total).toBe(1)
    expect(result.exited).toBe(0)
    expect(result.unconfirmed).toHaveLength(1)
  })

  it('P2-08: 树确认失败后二次取消仍保留 unconfirmed，不因父进程退出丢失状态', async () => {
    taskkillExitCode = 1
    const p = registerFake('tree-retention', 's1', '/tmp/tree-retention')
    setTimeout(() => p.emit('exit', 0), 5)

    const first = await processRegistry.cancelByOwnerSession('s1', { graceMs: 50, forceMs: 50 })
    expect(first.total).toBe(1)
    expect(first.exited).toBe(0)
    expect(first.unconfirmed).toHaveLength(1)

    // idle 清扫也不能把“已取消但树未确认”的 entry 当成普通死进程删掉。
    processRegistry.cleanupIdle()

    const second = await processRegistry.cancelByOwnerSession('s1', { graceMs: 50, forceMs: 50 })
    expect(second.total).toBe(1)
    expect(second.exited).toBe(0)
    expect(second.unconfirmed).toHaveLength(1)

    taskkillExitCode = 0
    const recovered = await processRegistry.cancelByOwnerSession('s1', { graceMs: 50, forceMs: 50 })
    expect(recovered).toMatchObject({ total: 1, exited: 1, unconfirmed: [] })
  })

  it('强制后仍不退出 → unconfirmed，registry 保留 entry，不假报成功', async () => {
    registerFake('stuck-key', 's1', '/tmp/stuck')

    const result = await processRegistry.cancelByOwnerSession('s1', { graceMs: 10, forceMs: 20 })

    expect(result.total).toBe(1)
    expect(result.exited).toBe(0)
    expect(result.unconfirmed).toHaveLength(1)
    const entry = [...(processRegistry as any).registry.values()][0]
    expect(entry.cancelled).toBe(true)
  })
})
