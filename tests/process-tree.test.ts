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

import { buildTaskProcessNeedles, isSpecificTaskIdNeedle, terminateProcessesForTask, terminateProcessTree, terminateProcessTreeConfirmed } from '../src/lib/adapter/process-tree'

function taskkillArgLists(): string[][] {
  return mocks.spawn.mock.calls
    .filter(([command]) => command === 'taskkill')
    .map(([, args]) => args)
}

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

  it('kills task-scoped residuals by worktree path or specific task id even after parent links are lost', async () => {
    const taskId = 'task-123-4f2a8b6c'
    const wt = `C:\\work\\${taskId}`
    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      callback(null, JSON.stringify([
        { ProcessId: 100, ParentProcessId: 1, CommandLine: 'unrelated' },
        { ProcessId: 200, ParentProcessId: 1, CommandLine: `mempalace mine ${taskId}` },
        { ProcessId: 300, ParentProcessId: 1, CommandLine: `node ${wt}\\server.js` },
        { ProcessId: 400, ParentProcessId: 1, CommandLine: 'other task-999' },
      ]))
    })

    await terminateProcessesForTask(wt, taskId)

    expect(taskkillArgLists()).toEqual([
      ['/pid', '200', '/T', '/F'],
      ['/pid', '300', '/T', '/F'],
    ])
  })

  it('never matches short generic task ids like "code" or "frontend" against host/unrelated processes', async () => {
    expect(isSpecificTaskIdNeedle('code')).toBe(false)
    expect(isSpecificTaskIdNeedle('frontend')).toBe(false)
    expect(isSpecificTaskIdNeedle('verify-1')).toBe(false)
    expect(isSpecificTaskIdNeedle('6e36a35d-3a08-4d0f-9d0e-1a2b3c4d5e6f')).toBe(true)
    expect(isSpecificTaskIdNeedle('verify-6e36a35d-3a08-4d0f-9d0e-1a2b3c4d5e6f')).toBe(true)
    expect(isSpecificTaskIdNeedle('task-123-4f2a8b6c')).toBe(true)
    expect(buildTaskProcessNeedles('C:\\work\\wt-short', 'code')).not.toContain('code')
    expect(buildTaskProcessNeedles('C:\\work\\wt-short', 'frontend')).not.toContain('frontend')

    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      callback(null, JSON.stringify([
        { ProcessId: 500, ParentProcessId: 1, CommandLine: 'opencode.exe --title code-agent' },
        { ProcessId: 501, ParentProcessId: 1, CommandLine: 'node C:\\other\\project\\code\\index.js' },
        { ProcessId: 502, ParentProcessId: 1, CommandLine: 'frontend-tool.exe --watch' },
      ]))
    })

    await terminateProcessesForTask('C:\\work\\wt-short', 'code')
    await terminateProcessesForTask('C:\\work\\wt-short', 'frontend')

    expect(taskkillArgLists()).toEqual([])
  })

  it('protects the current process and its ancestor chain even when their command lines match the worktree path', async () => {
    const taskId = 'task-123-4f2a8b6c'
    const wt = `C:\\work\\${taskId}`
    const simulatedParentPid = 9100
    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      callback(null, JSON.stringify([
        { ProcessId: process.pid, ParentProcessId: simulatedParentPid, CommandLine: `node vitest ${wt}` },
        { ProcessId: simulatedParentPid, ParentProcessId: 1, CommandLine: `opencode.exe ${wt} ${taskId}` },
        { ProcessId: 600, ParentProcessId: 1, CommandLine: `node ${wt}\\server.js` },
        { ProcessId: 601, ParentProcessId: 600, CommandLine: 'node child-worker.js' },
      ]))
    })

    await terminateProcessesForTask(wt, taskId)

    expect(taskkillArgLists()).toEqual([
      ['/pid', '600', '/T', '/F'],
      ['/pid', '601', '/T', '/F'],
    ])
  })

  it('terminateProcessTree also skips protected ancestor pids', async () => {
    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      callback(null, JSON.stringify([
        { ProcessId: process.pid, ParentProcessId: 9200 },
        { ProcessId: 9200, ParentProcessId: 1 },
        { ProcessId: 700, ParentProcessId: 9200 },
        { ProcessId: 701, ParentProcessId: 700 },
      ]))
    })

    await terminateProcessTree(9200)

    expect(taskkillArgLists()).toEqual([['/pid', '700', '/T', '/F'], ['/pid', '701', '/T', '/F']])
  })

  it('P0-1: terminateProcessTreeConfirmed ignores direct children created after root exited (Windows PID reuse guard)', async () => {
    const spawnedAt = 1_700_000_000_000
    const exitedAt = spawnedAt + 10_000
    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      callback(null, JSON.stringify([
        // Genuine descendant spawned during root lifetime
        { ProcessId: 801, ParentProcessId: 500, CreationMs: spawnedAt + 2_000 },
        // Unrelated child of a recycled PID 500 spawned well after root exited
        { ProcessId: 802, ParentProcessId: 500, CreationMs: exitedAt + 30_000 },
        // Unrelated child spawned before our root even started
        { ProcessId: 803, ParentProcessId: 500, CreationMs: spawnedAt - 30_000 },
      ]))
    })

    const confirmed = await terminateProcessTreeConfirmed(500, { spawnedAt, exitedAt })
    expect(confirmed).toBe(true)
    expect(taskkillArgLists()).toEqual([['/pid', '801', '/T', '/F']])
  })
})
