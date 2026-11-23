import { afterEach, describe, expect, it } from 'vitest'
import type { ChildProcess } from 'child_process'
import { processRegistry } from '../src/lib/adapter/process-registry'

const keys: string[] = []

function fakeChild(): ChildProcess {
  return {
    pid: 0,
    exitCode: null,
    stdin: { end() {} },
    once() { return this },
  } as unknown as ChildProcess
}

afterEach(() => {
  for (const key of keys.splice(0)) {
    const entry = (processRegistry as unknown as { registry: Map<string, unknown> }).registry.get(key)
    if (entry) (processRegistry as unknown as { registry: Map<string, unknown> }).registry.delete(key)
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
})
