import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Deterministic parity harness for TODO-NEXT Phase 2.7.5.
 *
 * Both pipelines call `runCompletionQualityGates`; these tests exercise the
 * real helper and assert the required order:
 *   schema → structured monitor → correction / LLM review → preflight
 *
 * The same inputs are run once with a legacy-style project root and once with
 * a U14-style task-worktree root. The observable gate sequence must match.
 */

const calls: string[] = []
const monitorWrites: string[] = []
const roots: string[] = []

vi.mock('@/lib/db', () => ({
  prisma: {
    task: {
      updateMany: async ({ data }: { data: { trace?: string } }) => {
        if (typeof data.trace === 'string') {
          let entries: Array<{ event?: string }> = []
          try { entries = JSON.parse(data.trace) } catch { /* ignore */ }
          const last = entries[entries.length - 1]?.event
          if (last === 'monitor') {
            calls.push('monitor')
            monitorWrites.push(data.trace)
          }
          if (last === 'preflight') calls.push('preflight')
        }
        return { count: 1 }
      },
    },
    message: { create: async () => ({}) },
  },
}))

const schemaMockState = vi.hoisted(() => ({
  result: { valid: true, status: 'ok', missingFields: [] as string[], message: '' },
}))

vi.mock('@/lib/services/schema-validator', () => ({
  validateAgainstSchema: () => {
    calls.push('schema')
    return schemaMockState.result
  },
}))

vi.mock('@/lib/orchestrator', () => ({
  getOrchestratorAgent: async () => ({ platform: 'claude-code', model: 'test', baseUrl: '', apiKey: 'k', id: 'orch' }),
  executeSingleAgent: async (_agent: unknown, _prompt: string, _ctx: string, _cb: unknown, _sessionId: string, workDir: string) => {
    calls.push('llm')
    roots.push(workDir)
    return { result: '{"needsCorrection":false}' }
  },
}))

vi.mock('@/lib/orchestrator/prompts', () => ({
  buildMonitoringPrompt: () => 'monitor prompt',
}))

vi.mock('@/lib/services/preflight-verify', () => ({
  isPreflightVerifyOn: () => process.env.EXPERIMENT_PREFLIGHT_VERIFY === 'on',
  detectVerifyCommands: async (root: string) => {
    calls.push('preflight')
    roots.push(root)
    return ['test']
  },
  runVerifyCommands: async () => [{ key: 'test', status: 'pass', exitCode: 0, durationMs: 10 }],
}))

import { runCompletionQualityGates } from '../src/lib/execution/quality-gates'

function gateInput(mode: 'legacy' | 'u14', opts: { correction?: boolean } = {}) {
  const task = { status: 'completed', trace: '[]', outputSchema: null }
  return {
    input: {
      taskId: 'task-1',
      taskDescription: '实现页面',
      result: 'done',
      outputSchema: null,
      declaredFiles: ['index.html'],
      attributed: ['index.html'],
      batchUndeclared: [],
      changedFiles: opts.correction ? ['other.ts'] : ['index.html'],
      batchDeclared: ['index.html'],
      projectRoot: mode === 'legacy' ? '/project' : '/worktree/task-1',
      sessionId: 's1',
      sendEvent: vi.fn(),
      applyCorrection: async () => {
        calls.push('correction')
        task.status = 'pending'
      },
      taskForTrace: task,
    },
    task,
  }
}

beforeEach(() => {
  calls.length = 0
  monitorWrites.length = 0
  roots.length = 0
  schemaMockState.result = { valid: true, status: 'ok', missingFields: [], message: '' }
  delete process.env.EXPERIMENT_STRUCTURED_MONITOR
  delete process.env.EXPERIMENT_PREFLIGHT_VERIFY
})

afterEach(() => {
  delete process.env.EXPERIMENT_STRUCTURED_MONITOR
  delete process.env.EXPERIMENT_PREFLIGHT_VERIFY
})

describe('completion quality-gate parity harness', () => {
  it('uses schema → monitor → correction for a structured signal in both modes', async () => {
    const legacy = gateInput('legacy', { correction: true })
    await runCompletionQualityGates(legacy.input)
    const legacyCalls = [...calls]

    calls.length = 0
    monitorWrites.length = 0
    const u14 = gateInput('u14', { correction: true })
    await runCompletionQualityGates(u14.input)

    expect(legacyCalls).toEqual(['schema', 'monitor', 'correction'])
    expect(calls).toEqual(legacyCalls)
    expect(legacy.task.status).toBe('pending')
    expect(u14.task.status).toBe('pending')
  })

  it('uses schema → monitor → LLM review → preflight when correction is not triggered', async () => {
    process.env.EXPERIMENT_STRUCTURED_MONITOR = 'off'
    process.env.EXPERIMENT_PREFLIGHT_VERIFY = 'on'

    // A schema signal is recorded by the monitor, but the explicit monitor-off
    // escape hatch sends the task to LLM review instead of correction.
    const legacy = gateInput('legacy', { correction: true })
    await runCompletionQualityGates(legacy.input)
    const legacyCalls = [...calls]
    const legacyRoots = [...roots]

    calls.length = 0
    monitorWrites.length = 0
    roots.length = 0
    const u14 = gateInput('u14', { correction: true })
    await runCompletionQualityGates(u14.input)

    expect(legacyCalls).toEqual(['schema', 'monitor', 'llm', 'preflight', 'preflight'])
    expect(calls).toEqual(legacyCalls)
    expect(legacyRoots).toEqual(['/project', '/project'])
    expect(roots).toEqual(['/worktree/task-1', '/worktree/task-1'])
    expect(legacy.task.status).toBe('completed')
    expect(u14.task.status).toBe('completed')
  })

  it('does not run correction or LLM review for a read-only verification task', async () => {
    process.env.EXPERIMENT_STRUCTURED_MONITOR = 'on'
    for (const mode of ['legacy', 'u14'] as const) {
      calls.length = 0
      const { input } = gateInput(mode, { correction: true })
      input.taskId = 'verify-123'
      await runCompletionQualityGates(input)
      expect(calls).toEqual(['schema', 'monitor'])
    }
  })

  it('runs preflight only on a still-completed task', async () => {
    process.env.EXPERIMENT_PREFLIGHT_VERIFY = 'on'
    const legacy = gateInput('legacy', { correction: true })
    legacy.task.status = 'pending'
    await runCompletionQualityGates(legacy.input)

    expect(calls).not.toContain('preflight')
  })

  it('honors Phase 2.9 schemaMode=soft without escalating to correction and skips redundant LLM review when proofVerified', async () => {
    schemaMockState.result = {
      valid: false,
      status: 'missing-fields',
      missingFields: ['summary'],
      message: '[schema 警告] 缺少字段 summary',
    }
    const u14 = gateInput('u14')
    u14.task.status = 'reviewing'

    const res = await runCompletionQualityGates({
      ...u14.input,
      schemaMode: 'soft',
      proofVerified: true,
      workspaceKind: 'worktree',
    })

    expect(res.schemaCheck.valid).toBe(false)
    expect(res.structured.verdict).toBe('pass')
    expect(u14.input.sendEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'text',
      content: '[schema 警告] 缺少字段 summary',
    }))
    expect(calls).toEqual(['schema'])
    expect(u14.task.status).toBe('reviewing')
  })

  it('skips schema check when schemaMode=none and skips LLM review when proofVerified while keeping preflight optional', async () => {
    process.env.EXPERIMENT_PREFLIGHT_VERIFY = 'on'
    const u14 = gateInput('u14')
    u14.task.status = 'reviewing'

    const res = await runCompletionQualityGates({
      ...u14.input,
      schemaMode: 'none',
      proofVerified: true,
      workspaceKind: 'worktree',
    })

    expect(res.schemaCheck.status).toBe('no-schema')
    expect(calls).toEqual(['preflight', 'preflight'])
    expect(roots).toEqual(['/worktree/task-1'])
  })
})
