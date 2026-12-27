import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import type { ChildProcess } from 'child_process'
import { processRegistry } from '../src/lib/adapter/process-registry'

const keys: string[] = []

function fakeChild(pid = 0): ChildProcess {
  const proc = new EventEmitter() as unknown as ChildProcess & {
    pid: number
    exitCode: number | null
    kill: ReturnType<typeof vi.fn>
  }
  proc.pid = pid
  proc.exitCode = null
  proc.kill = vi.fn()
  return proc
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const key of keys.splice(0)) {
    const reg = (processRegistry as unknown as { registry: Map<string, unknown> }).registry
    if (reg.has(key)) reg.delete(key)
  }
})

describe('ProcessRegistry external entries', () => {
  it('keeps an unconfirmed termination discoverable for a later stop', () => {
    const child = fakeChild()
    const key = processRegistry.registerExternal(
      `external-test-${Date.now()}-${Math.random()}`,
      child,
      { workDir: 'C:\\tmp', chatSessionId: 's1' },
    )
    keys.push(key)

    const entry = (processRegistry as unknown as {
      registry: Map<string, { terminationUnconfirmed: boolean }>
    }).registry.get(key)!
    entry.terminationUnconfirmed = true

    expect(processRegistry.isTerminationUnconfirmed(key)).toBe(true)
    expect(processRegistry.unregisterExternal(key, child)).toBe(false)
    expect((processRegistry as unknown as { registry: Map<string, unknown> }).registry.has(key)).toBe(true)

    entry.terminationUnconfirmed = false
    expect(processRegistry.unregisterExternal(key, child)).toBe(true)
    expect((processRegistry as unknown as { registry: Map<string, unknown> }).registry.has(key)).toBe(false)
  })

  it('P3 #6: respondPermissionByRequestId only accepts the owning chat session without consuming foreign mappings', () => {
    const childA = fakeChild()
    const childB = fakeChild()
    const handlerA = vi.fn(() => true)
    const handlerB = vi.fn(() => true)
    const keyA = processRegistry.registerExternal(
      `perm-owner-a-${Date.now()}-${Math.random()}`,
      childA,
      { workDir: 'C:\\tmp\\a', chatSessionId: 's1' },
      { permission: handlerA },
    )
    const keyB = processRegistry.registerExternal(
      `perm-owner-b-${Date.now()}-${Math.random()}`,
      childB,
      { workDir: 'C:\\tmp\\b', chatSessionId: 's2' },
      { permission: handlerB },
    )
    keys.push(keyA, keyB)

    processRegistry.registerExternalPermissionRequest('req-owner', keyA)

    expect(processRegistry.respondPermissionByRequestId('req-owner', { behavior: 'allow' }, 's2')).toBe(false)
    expect(handlerA).not.toHaveBeenCalled()
    expect(handlerB).not.toHaveBeenCalled()

    expect(processRegistry.respondPermissionByRequestId('req-owner', { behavior: 'allow' }, 's1')).toBe(true)
    expect(handlerA).toHaveBeenCalledTimes(1)
    expect(handlerA).toHaveBeenCalledWith('req-owner', { behavior: 'allow' })
    expect(processRegistry.respondPermissionByRequestId('req-owner', { behavior: 'allow' }, 's1')).toBe(false)
  })

  it('gracefulKillEntry invokes cancelHandler, removes entry after grace window, and warns on key miss', async () => {
    const child = fakeChild(0)
    const cancel = vi.fn()
    const key = processRegistry.registerExternal(
      `graceful-test-${Date.now()}-${Math.random()}`,
      child,
      { workDir: 'C:\\tmp\\g', chatSessionId: 's-g' },
      { cancel },
    )
    keys.push(key)

    await processRegistry.gracefulKillEntry(key, 10)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect((processRegistry as unknown as { registry: Map<string, unknown> }).registry.has(key)).toBe(false)

    await processRegistry.gracefulKillEntry('nonexistent-acp-key', 10)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('key miss'))
  })

  it('killEntry kills matching key and is idempotent on missing keys', () => {
    const child = fakeChild(0)
    const key = processRegistry.registerExternal(
      `kill-test-${Date.now()}-${Math.random()}`,
      child,
      { workDir: 'C:\\tmp\\k', chatSessionId: 's-k' },
    )
    keys.push(key)

    processRegistry.killEntry(key)
    expect((processRegistry as unknown as { registry: Map<string, unknown> }).registry.has(key)).toBe(false)
    expect(() => processRegistry.killEntry('nonexistent-key')).not.toThrow()
  })

  it('cancelByTaskWorkDir only terminates processes in the target session and worktree', async () => {
    const cTarget = fakeChild(0)
    const cOtherWt = fakeChild(0)
    const cOtherSess = fakeChild(0)
    const cancelTarget = vi.fn(() => {
      cTarget.exitCode = 0
      cTarget.emit('exit', 0)
    })
    const cancelOtherWt = vi.fn()
    const cancelOtherSess = vi.fn()

    const kTarget = processRegistry.registerExternal(
      `wt-target-${Date.now()}-${Math.random()}`,
      cTarget,
      { workDir: 'C:\\tmp\\ws\\s1\\tasks\\t1', chatSessionId: 's1' },
      { cancel: cancelTarget },
    )
    const kOtherWt = processRegistry.registerExternal(
      `wt-other-${Date.now()}-${Math.random()}`,
      cOtherWt,
      { workDir: 'C:\\tmp\\ws\\s1\\tasks\\t2', chatSessionId: 's1' },
      { cancel: cancelOtherWt },
    )
    const kOtherSess = processRegistry.registerExternal(
      `wt-sess-${Date.now()}-${Math.random()}`,
      cOtherSess,
      { workDir: 'C:\\tmp\\ws\\s1\\tasks\\t1', chatSessionId: 's2' },
      { cancel: cancelOtherSess },
    )
    keys.push(kTarget, kOtherWt, kOtherSess)

    const res = await processRegistry.cancelByTaskWorkDir('s1', 'C:/tmp/ws/s1/tasks/t1/', { graceMs: 50, forceMs: 50 })
    expect(res).toEqual({ total: 1, exited: 1, unconfirmed: [] })
    expect(cancelTarget).toHaveBeenCalledTimes(1)
    expect(cancelOtherWt).not.toHaveBeenCalled()
    expect(cancelOtherSess).not.toHaveBeenCalled()
  })
})
