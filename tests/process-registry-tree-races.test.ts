import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'

/**
 * P2-08 Round 6 regression：并发终止与容量驱逐不能丢失 terminationUnconfirmed。
 * 只在 Windows 上跑：signalProcessTreeAndConfirm 的 taskkill /T 回执确认是 Windows 分支。
 */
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
let psScanCallbacks: Array<(err: Error | null, stdout: string) => void> = []

const mockSpawn = vi.fn((command: string) => {
  const proc = createFakeProcess()
  if (command === 'taskkill') {
    taskkillProcs.push(proc)
  }
  return proc
})

const mockExecFile = vi.fn((_file: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
  psScanCallbacks.push(cb)
})

vi.mock('child_process', () => ({
  spawn: (...args: any[]) => mockSpawn(...args),
  execFile: (...args: any[]) => mockExecFile(...(args as [string, string[], unknown, (err: Error | null, stdout: string) => void])),
}))

let processRegistry: any

beforeEach(async () => {
  vi.clearAllMocks()
  taskkillProcs = []
  psScanCallbacks = []
  delete (globalThis as any).__processRegistry
  delete (globalThis as any).__processRegistryCleanupTimer
  delete (globalThis as any).__processRegistryShutdownRegistered
  vi.resetModules()
  const mod = await import('@/lib/adapter/process-registry')
  processRegistry = mod.processRegistry
})

afterEach(() => {
  try { processRegistry.killAll() } catch {}
})

function registerFake(key: string, chatSessionId: string, workDir: string) {
  const proc = createFakeProcess()
  processRegistry.registerExternal(key, proc, { workDir, chatSessionId })
  const entry = (globalThis as any).__processRegistry.get(key)
  return { proc, entry }
}

async function waitForTaskkill(count: number): Promise<void> {
  for (let i = 0; i < 200 && taskkillProcs.length < count; i++) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  expect(taskkillProcs.length).toBeGreaterThanOrEqual(count)
}

async function waitForPsScan(count: number): Promise<void> {
  for (let i = 0; i < 200 && psScanCallbacks.length < count; i++) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  expect(psScanCallbacks.length).toBeGreaterThanOrEqual(count)
}

function releaseTaskkill(index: number, code: number): void {
  const proc = taskkillProcs[index]
  proc.exitCode = code
  proc.emit('exit', code)
}

describe('ProcessRegistry — P2-08 Round 6 tree races', () => {
  it.skipIf(process.platform !== 'win32')(
    '并发取消共享在途终止：第二次不能在第一轮树确认前报告成功',
    async () => {
      const { proc: parent } = registerFake('round6-overlap', 's1', '/tmp/round6-overlap')

      // grace 10ms 后进入 force 阶段启动 taskkill /T /F
      const firstOperation = processRegistry.cancelByOwnerSession('s1', { graceMs: 10, forceMs: 1000 })
      await waitForTaskkill(1)

      // 第一轮 taskkill /T /F 已启动但尚未回执；父进程此时退出。
      parent.exitCode = 0
      parent.emit('exit', 0)

      const secondOperation = processRegistry.cancelByOwnerSession('s1', { graceMs: 10, forceMs: 1000 })
      await new Promise(resolve => setTimeout(resolve, 10))

      releaseTaskkill(0, 1)
      const [first, second] = await Promise.all([firstOperation, secondOperation])

      expect(first.unconfirmed).toHaveLength(1)
      expect(second.unconfirmed).toHaveLength(1)
    },
  )

  it.skipIf(process.platform !== 'win32')(
    '容量驱逐不能删除未确认树记录',
    async () => {
      const { proc: parent } = registerFake('round6-capacity-target', 's1', '/tmp/round6-capacity')
      setTimeout(() => {
        parent.exitCode = 0
        parent.emit('exit', 0)
      }, 1)

      const firstOperation = processRegistry.cancelByOwnerSession('s1', { graceMs: 1000, forceMs: 1000 })
      // Parent exited during grace -> triggers orphan descendant scan; fail both grace & follow-up check.
      await waitForPsScan(1)
      psScanCallbacks[0](new Error('cim unavailable'), '')
      await waitForPsScan(2)
      psScanCallbacks[1](new Error('cim unavailable'), '')
      const first = await firstOperation
      expect(first.unconfirmed).toHaveLength(1)

      const target = [...(globalThis as any).__processRegistry.values()]
        .find((entry: any) => entry.ownerSessionId === 's1')
      expect(target).toBeDefined()
      const stamp = Date.now()
      target.lastActive = stamp - 60_000

      for (let i = 0; i < 10; i++) {
        const { entry: other } = registerFake(
          `round6-capacity-other-${i}`,
          's2',
          `/tmp/round6-capacity-other-${i}`,
        )
        other.lastActive = stamp + 10_000 + i
      }
      expect((globalThis as any).__processRegistry.size).toBe(11)

      processRegistry.cleanupIdle()

      const targetStillPresent = [...(globalThis as any).__processRegistry.values()]
        .some((entry: any) => entry.ownerSessionId === 's1')
      const secondOperation = processRegistry.cancelByOwnerSession('s1', { graceMs: 1000, forceMs: 1000 })

      if (targetStillPresent) {
        await waitForPsScan(3)
        psScanCallbacks[2](new Error('cim still unavailable'), '')
      }

      const second = await secondOperation

      expect(second.total).toBe(1)
      expect(second.unconfirmed).toHaveLength(1)
    },
  )
})
