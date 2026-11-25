import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}))

vi.mock('child_process', () => ({
  execFile: mocks.execFile,
  spawn: mocks.spawn,
}))

import { terminateProcessesForTask, terminateProcessTree } from '../src/lib/adapter/process-tree'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
    callback(null, JSON.stringify([
      { ProcessId: 100, ParentProcessId: 1 },
      { ProcessId: 200, ParentProcessId: 100 },
      { ProcessId: 300, ParentProcessId: 200 },
      { ProcessId: 400, ParentProcessId: 1 },
    ]))
  })
  mocks.spawn.mockImplementation(() => {
    const child = new EventEmitter() as EventEmitter & { unref: () => void }
    child.unref = () => {}
    queueMicrotask(() => child.emit('exit', 0))
    return child
  })
})

describe.skipIf(process.platform !== 'win32')('Windows process-tree cleanup', () => {
  it('kills every descendant of an exited root and leaves unrelated processes alone', async () => {
    await terminateProcessTree(100)

    const killed = mocks.spawn.mock.calls
      .filter(([command]) => command === 'taskkill')
      .map(([, args]) => args)
    expect(killed).toEqual([
      ['/pid', '200', '/T', '/F'],
      ['/pid', '300', '/T', '/F'],
    ])
  })

  it('kills task-scoped residuals by worktree path or task id even after parent links are lost', async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      callback(null, JSON.stringify([
        { ProcessId: 100, ParentProcessId: 1, CommandLine: 'unrelated' },
        { ProcessId: 200, ParentProcessId: 1, CommandLine: 'mempalace mine task-123' },
        { ProcessId: 300, ParentProcessId: 1, CommandLine: 'node C:\\work\\task-123\\server.js' },
        { ProcessId: 400, ParentProcessId: 1, CommandLine: 'other task-999' },
      ]))
    })

    await terminateProcessesForTask('C:\\work\\task-123', 'task-123')

    const killed = mocks.spawn.mock.calls
      .filter(([command]) => command === 'taskkill')
      .map(([, args]) => args)
    expect(killed).toEqual([
      ['/pid', '200', '/T', '/F'],
      ['/pid', '300', '/T', '/F'],
    ])
  })
})
