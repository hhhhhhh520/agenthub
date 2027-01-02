import { describe, it, expect, afterEach } from 'vitest'
import { getExecutionDeadlineMs } from '@/lib/contracts/workspace-config'
import {
  DEFAULT_MAX_PARALLEL_TASKS,
  DEFAULT_U14_FAST_THRESHOLD,
  getMaxParallelTasks,
  getU14FastThreshold,
  getU14WorkspaceMode,
  getWorkspaceRoot,
} from '@/lib/u14/config'

const prevRoot = process.env.AGENTHUB_WORKSPACE_ROOT
const prevParallel = process.env.AGENTHUB_MAX_PARALLEL_TASKS
const prevDeadline = process.env.AGENTHUB_EXECUTION_DEADLINE_MS

afterEach(() => {
  if (prevRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
  else process.env.AGENTHUB_WORKSPACE_ROOT = prevRoot
  if (prevParallel === undefined) delete process.env.AGENTHUB_MAX_PARALLEL_TASKS
  else process.env.AGENTHUB_MAX_PARALLEL_TASKS = prevParallel
  if (prevDeadline === undefined) delete process.env.AGENTHUB_EXECUTION_DEADLINE_MS
  else process.env.AGENTHUB_EXECUTION_DEADLINE_MS = prevDeadline
})

describe('U14 workspace config helpers', () => {
  it('resolves workspace root and honors AGENTHUB_WORKSPACE_ROOT', () => {
    delete process.env.AGENTHUB_WORKSPACE_ROOT
    expect(getWorkspaceRoot()).toContain('agenthub-workspaces')
    process.env.AGENTHUB_WORKSPACE_ROOT = '/custom/ws'
    expect(getWorkspaceRoot()).toBe('/custom/ws')
  })

  it('clamps max parallel tasks and execution deadline safely', () => {
    delete process.env.AGENTHUB_MAX_PARALLEL_TASKS
    expect(getMaxParallelTasks()).toBe(DEFAULT_MAX_PARALLEL_TASKS)
    process.env.AGENTHUB_MAX_PARALLEL_TASKS = '999'
    expect(getMaxParallelTasks()).toBe(32)

    process.env.AGENTHUB_EXECUTION_DEADLINE_MS = '100'
    expect(getExecutionDeadlineMs()).toBe(60_000)
  })

  it('parses workspace mode and fast threshold with defaults', () => {
    expect(getU14WorkspaceMode({} as NodeJS.ProcessEnv)).toBe('auto')
    expect(getU14WorkspaceMode({ AGENTHUB_U14_WORKSPACE_MODE: 'fast' } as NodeJS.ProcessEnv)).toBe('fast')
    expect(getU14WorkspaceMode({ AGENTHUB_U14_WORKSPACE_MODE: 'copy' } as NodeJS.ProcessEnv)).toBe('copy')
    expect(getU14FastThreshold({} as NodeJS.ProcessEnv)).toBe(DEFAULT_U14_FAST_THRESHOLD)
    expect(getU14FastThreshold({ AGENTHUB_U14_FAST_THRESHOLD: '200' } as NodeJS.ProcessEnv)).toBe(200)
  })
})
