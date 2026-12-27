import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ terminateProcessTree: vi.fn() }))
vi.mock('../src/lib/adapter/process-tree', () => ({ terminateProcessTree: mocks.terminateProcessTree }))

import { AcpAdapter } from '../src/lib/adapter/acp-adapter'

describe('ACP close process-tree cleanup', () => {
  it('cleans descendants after the ACP root process has exited', async () => {
    mocks.terminateProcessTree.mockResolvedValue(undefined)
    const adapter = new AcpAdapter()
    ;(adapter as unknown as { child: unknown }).child = {
      pid: 4321,
      exitCode: 0,
      stdin: { end() {} },
    }

    await adapter.close()

    expect(mocks.terminateProcessTree).toHaveBeenCalledWith(4321)
  })
})
