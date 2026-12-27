import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mocks = vi.hoisted(() => ({
  taskFindUnique: vi.fn(),
  taskFindMany: vi.fn(),
  taskUpdate: vi.fn(),
  taskUpdateMany: vi.fn(),
  sessionFindUnique: vi.fn(),
  terminateProcessesForTask: vi.fn(),
}))

vi.mock('@/lib/adapter/process-tree', () => ({
  terminateProcessesForTask: mocks.terminateProcessesForTask,
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    task: {
      findUnique: mocks.taskFindUnique,
      findMany: mocks.taskFindMany,
      update: mocks.taskUpdate,
      updateMany: mocks.taskUpdateMany,
    },
    session: { findUnique: mocks.sessionFindUnique },
  },
}))

import { rejectTask } from '../src/lib/u14/actions'
import {
  createTaskWorktree,
  ensureSessionWorkspace,
  getWorkspacePaths,
  git,
  readMeta,
} from '../src/lib/u14/workspace'

let root: string
let projectDir: string
let workspaceRoot: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agenthub-u14-reject-orphan-'))
  projectDir = join(root, 'project')
  workspaceRoot = join(root, 'workspaces')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  writeFileSync(join(projectDir, 'README.md'), '# baseline\n', 'utf8')
  vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', workspaceRoot)
  mocks.taskUpdate.mockResolvedValue({ id: 'updated' })
  mocks.taskUpdateMany.mockResolvedValue({ count: 1 })
  mocks.sessionFindUnique.mockResolvedValue({ phase: 'execution', projectDir })
  mocks.terminateProcessesForTask.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('U14 reject orphan cleanup', () => {
  it('does not report recoveryPending after strict cleanup removes an orphan descendant', async () => {
    const sessionId = 'session-1'
    const paths = await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })
    const target = await createTaskWorktree({ sessionId, taskId: 'target', projectDir, workspaceRoot, dependencies: [] })
    const descendant = await createTaskWorktree({
      sessionId,
      taskId: 'descendant',
      projectDir,
      workspaceRoot,
      dependencies: [{ taskId: 'target', commitSha: target.baseSha }],
    })

    // Simulate the real failure shape: Git registration is already gone, but
    // the task directory survived. The first worktree-remove fails; strict
    // cleanup must be allowed to recover the result.
    git(['-C', paths.integration, 'worktree', 'remove', '--force', descendant.path])
    mkdirSync(descendant.path, { recursive: true })
    writeFileSync(join(descendant.path, 'orphan.txt'), 'orphan\n', 'utf8')

    const targetTask = {
      id: 'target',
      sessionId,
      status: 'completed',
      workspacePath: target.path,
      dependencies: '[]',
      trace: JSON.stringify([{
        ts: '1',
        event: 'review',
        status: 'pending',
        baseSha: target.baseSha,
        commitSha: target.baseSha,
        branch: 'task/target',
        files: ['app.js'],
        declaredFiles: ['app.js'],
        undeclared: [],
        cleanedUndeclared: [],
      }]),
    }
    const descendantTask = {
      id: 'descendant',
      sessionId,
      status: 'completed',
      workspacePath: descendant.path,
      dependencies: JSON.stringify(['target']),
      trace: '[]',
    }
    mocks.taskFindUnique.mockResolvedValue(targetTask)
    mocks.taskFindMany.mockResolvedValue([targetTask, descendantTask])

    const result = await rejectTask(sessionId, 'target')

    expect(result.recoveryPending).toBe(false)
    expect(mocks.terminateProcessesForTask).toHaveBeenCalledWith(target.path, 'target')
    expect(mocks.terminateProcessesForTask).toHaveBeenCalledWith(descendant.path, 'descendant')
    expect(existsSync(descendant.path)).toBe(false)
    expect(readMeta(sessionId, workspaceRoot).operation).toBeNull()
    expect(getWorkspacePaths(sessionId, workspaceRoot).tasksDir).toBe(paths.tasksDir)
  }, 15_000)
})
