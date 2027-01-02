import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyStructuredVerifyResultToText,
  clearStructuredTaskResult,
  getTaskResultChannelPath,
  loadStructuredTaskResult,
  saveStructuredTaskResult,
  validateAndNormalizeTaskResult,
} from '@/lib/contracts/task-result-channel'
import { parseVerifyResult } from '@/lib/contracts/verification-spec'
import type { TaskContract } from '@/lib/contracts/task-contract'
import { buildMCPConfig } from '@/lib/mcp-config'
import { verifyTaskProof } from '@/lib/services/task-proof'
import { selectCrossTaskBlockedResetTargets, selectVerificationResetTargets } from '@/lib/execution/verification'
import { handleSubmitTaskResultTool } from '@/mcp-server/task-result-tool'

describe('Phase 2.10 (2.2) — MCP submit_task_result structured side-channel', () => {
  let tempRoot: string
  let worktree: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-result-channel-'))
    worktree = mkdtempSync(join(tmpdir(), 'agenthub-result-wt-'))
    writeFileSync(join(worktree, 'app.py'), 'def compare():\n    return {"phones": []}\n', 'utf8')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
    rmSync(worktree, { recursive: true, force: true })
  })

  it('validates paths, blocked_reason consistency, and atomic save/load/clear lifecycle', () => {
    const badPath = validateAndNormalizeTaskResult({
      sessionId: 'sess-1',
      taskId: 'task-1',
      agentName: '后端工程师',
      summary: 'done',
      implementedFiles: ['../outside.py'],
    })
    expect(badPath.ok).toBe(false)

    const missingReason = validateAndNormalizeTaskResult({
      sessionId: 'sess-1',
      taskId: 'task-1',
      agentName: '前端工程师',
      status: 'blocked',
      summary: 'blocked by upstream',
      blockedReason: '',
    })
    expect(missingReason.ok).toBe(false)

    const toolRes = handleSubmitTaskResultTool(
      {
        status: 'completed',
        summary: '完成对比接口实现',
        implemented_files: ['./app.py', 'app.py'],
        blocked_reason: '',
        verification_notes: 'pytest -q: 12 passed',
      },
      {
        sessionId: 'sess-1',
        taskId: 'task-1',
        agentName: '后端工程师',
        workspaceRoot: tempRoot,
      },
    )
    expect(toolRes.ok).toBe(true)
    expect(toolRes.path).toBe(getTaskResultChannelPath('sess-1', 'task-1', tempRoot))

    const loaded = loadStructuredTaskResult('sess-1', 'task-1', tempRoot)
    expect(loaded).not.toBeNull()
    expect(loaded?.status).toBe('completed')
    expect(loaded?.implementedFiles).toEqual(['app.py'])
    expect(loaded?.blockedReason).toBe('')

    clearStructuredTaskResult('sess-1', 'task-1', tempRoot)
    expect(existsSync(getTaskResultChannelPath('sess-1', 'task-1', tempRoot))).toBe(false)
    expect(loadStructuredTaskResult('sess-1', 'task-1', tempRoot)).toBeNull()
  })

  it('forwards AGENTHUB_TASK_ID and AGENTHUB_WORKSPACE_ROOT in buildMCPConfig', () => {
    const servers = buildMCPConfig('sess-2', '前端工程师', worktree, {
      taskId: 'task-fe-1',
      workspaceRoot: tempRoot,
      includeExternalMcp: false,
    })
    const agenthub = servers.find(s => s.name === 'agenthub') as { env: Array<{ name: string; value: string }> }
    expect(agenthub.env).toContainEqual({ name: 'AGENTHUB_TASK_ID', value: 'task-fe-1' })
    expect(agenthub.env).toContainEqual({ name: 'AGENTHUB_WORKSPACE_ROOT', value: tempRoot })
  })

  it('treats MCP structured result as authoritative over noisy prose in verifyTaskProof', async () => {
    const contract: TaskContract = {
      version: 1,
      taskId: 'task-clean',
      requirementIds: ['spec-1'],
      intent: { goal: '实现对比模块', nonGoals: [] },
      capabilities: {
        requiredTools: ['Read', 'Write'],
        allowedPaths: ['app.py'],
        allowNetwork: false,
        allowBackgroundProcesses: false,
      },
      deliverables: [{ path: 'app.py', kind: 'file', required: true, mustChange: true }],
      acceptance: { commands: [], schemaMode: 'hard', allowNoChange: false },
      budget: { maxCorrections: 3, deadlineMs: 60_000 },
      cleanup: { worktree: true, terminateProcesses: true },
    }

    const valid = validateAndNormalizeTaskResult({
      sessionId: 'sess-proof',
      taskId: 'task-clean',
      agentName: '后端工程师',
      status: 'completed',
      summary: '全部完成',
      implementedFiles: ['app.py'],
      blockedReason: '',
    })
    expect(valid.ok).toBe(true)
    if (!valid.ok) return

    // Prose accidentally contains a quoted JSON example with non-empty blocked_reason and NO trailing summary JSON.
    const noisyProse = '说明：示例错误格式为 {"blocked_reason": "downstream UI not implemented yet"}，本任务实际已完成。'
    const proof = await verifyTaskProof({
      contract,
      worktree,
      baseSha: 'base',
      commitSha: 'head',
      result: noisyProse,
      changedFiles: ['app.py'],
      outputSchema: JSON.stringify(['implemented_files:string[]', 'blocked_reason:string']),
      structuredResult: valid.value,
    })

    expect(proof.ok).toBe(true)
    expect(proof.resultChannel).toBe('mcp')
    expect(proof.blockedReasons).toEqual([])
    expect(proof.schema).toBe('ok')
  })

  it('prioritizes MCP blocked_targets over prose in selectCrossTaskBlockedResetTargets', () => {
    const selection = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'task-fe-compare',
      blockedTaskDeclaredFiles: ['frontend/src/Compare.tsx'],
      result: '接口字段对不上，无法通过测试。', // Pure prose, no VERIFY_TARGETS or JSON!
      blockedReasons: ['POST /api/compare 返回 items，但契约要求 phones'],
      structuredTargets: [
        {
          taskId: 'task-be-compare',
          files: ['app/compare.py'],
          reason: '将 POST /api/compare 响应字段 items 改为 phones',
        },
      ],
      upstreamTasks: [
        { id: 'task-be-seed', description: '样例数据', declaredFiles: ['app/seed.py'], dependencies: [] },
        { id: 'task-be-compare', description: '对比接口', declaredFiles: ['app/compare.py'], dependencies: ['task-be-seed'] },
      ],
    })

    expect(selection).not.toBeNull()
    expect(selection?.strategy).toBe('structured_targets')
    expect(selection?.rootTargetIds).toEqual(['task-be-compare'])
    expect(selection?.targetIds).toEqual(['task-be-compare'])
    expect(selection?.reasonByTaskId['task-be-compare']).toContain('items 改为 phones')
  })

  it('business-field-drift 2B E2E: resets only drifted backend task + blocked frontend task via MCP channel while preserving healthy sibling', async () => {
    vi.resetModules()

    const mockInvalidateCliSession = vi.fn().mockResolvedValue({ applied: true })
    const mockDestroyTaskWorkspace = vi.fn().mockResolvedValue({ ok: true, attempts: 1 })
    const mockMessageCreate = vi.fn().mockResolvedValue({})
    const mockTaskUpdateMany = vi.fn().mockResolvedValue({ count: 1 })

    vi.doMock('@/lib/db', () => ({
      prisma: {
        message: { create: mockMessageCreate },
        task: { updateMany: mockTaskUpdateMany },
      },
    }))
    vi.doMock('@/lib/services/cli-session', () => ({
      invalidateCliSession: mockInvalidateCliSession,
    }))
    vi.doMock('@/lib/u14/lifecycle', () => ({
      destroyTaskWorkspace: mockDestroyTaskWorkspace,
    }))

    const { resetUpstreamForBlockedTask } = await import('@/lib/execution/u14/verification-rollback')

    const sessionId = 'sess-2b-drift'
    const taskSeed = {
      id: 'task-be-seed',
      description: '实现手机样例数据与查询',
      assignedAgentId: 'be-1',
      status: 'completed',
      dependencies: '[]',
      declaredFiles: JSON.stringify(['app/seed.py']),
      correctionCount: 0,
      trace: '[]',
      workspacePath: '/wt/seed',
      cliSessionId: 'cli-seed',
      result: 'seed ok',
    }
    const taskCompareApi = {
      id: 'task-be-compare',
      description: '实现 POST /api/compare 对比接口',
      assignedAgentId: 'be-1',
      status: 'completed',
      dependencies: JSON.stringify(['task-be-seed']),
      declaredFiles: JSON.stringify(['app/compare.py']),
      correctionCount: 0,
      trace: '[]',
      workspacePath: '/wt/compare',
      cliSessionId: 'cli-compare',
      result: 'compare api ok',
    }
    const taskFrontendCompare = {
      id: 'task-fe-compare',
      description: '实现前端对比视图并对接 POST /api/compare',
      assignedAgentId: 'fe-1',
      status: 'reviewing',
      dependencies: JSON.stringify(['task-be-compare']),
      declaredFiles: JSON.stringify(['frontend/src/Compare.tsx']),
      correctionCount: 0,
      trace: '[]',
      workspacePath: '/wt/fe-compare',
      cliSessionId: 'cli-fe',
      result: '前端单测失败，后端接口返回了 items 字段而不是 phones',
    }

    // Simulate frontend agent submitting structured blocker via MCP `submit_task_result`
    const submitted = validateAndNormalizeTaskResult({
      sessionId,
      taskId: taskFrontendCompare.id,
      agentName: '前端工程师',
      status: 'blocked',
      summary: '后端 /api/compare 字段漂移阻断前端验收',
      implementedFiles: ['frontend/src/Compare.tsx'],
      blockedReason: 'POST /api/compare 返回字段 items，与 docs/api-contract.md 规定的 phones 字段不符',
      blockedTargets: [
        {
          taskId: taskCompareApi.id,
          files: ['app/compare.py'],
          reason: '请将 POST /api/compare 返回体字段名 items 修正为 phones',
        },
      ],
    })
    expect(submitted.ok).toBe(true)
    if (!submitted.ok) return
    saveStructuredTaskResult(submitted.value, tempRoot)

    const loaded = loadStructuredTaskResult(sessionId, taskFrontendCompare.id, tempRoot)
    expect(loaded?.status).toBe('blocked')

    const allResults = new Map<string, string>([
      [taskSeed.id, 'seed ok'],
      [taskCompareApi.id, 'compare api ok'],
      [taskFrontendCompare.id, taskFrontendCompare.result],
    ])
    const reviews = new Map()
    const sendEvent = vi.fn()

    const routed = await resetUpstreamForBlockedTask({
      sessionId,
      workspaceRoot: tempRoot,
      blockedTask: taskFrontendCompare,
      blockedReasons: [loaded!.blockedReason],
      result: taskFrontendCompare.result,
      structuredTargets: loaded!.blockedTargets.map(t => ({
        taskId: t.taskId || '',
        files: t.files,
        reason: t.reason,
      })),
      tasks: [taskSeed, taskCompareApi, taskFrontendCompare],
      allResults,
      reviews,
      cleanupDeferredTaskIds: new Set(),
      sendEvent,
    })

    expect(routed).toBe(true)
    // Healthy sibling/ancestor task-be-seed MUST stay completed and untouched!
    expect(taskSeed.status).toBe('completed')
    expect(allResults.has(taskSeed.id)).toBe(true)
    // Only drifted task-be-compare + blocked task-fe-compare are reset to pending
    expect(taskCompareApi.status).toBe('pending')
    expect(taskCompareApi.trace).toContain('items 修正为 phones')
    expect(taskFrontendCompare.status).toBe('pending')
    // Stale structured result file on the rolled-back task must be cleared so retry starts clean
    expect(loadStructuredTaskResult(sessionId, taskFrontendCompare.id, tempRoot)).toBeNull()

    vi.doUnmock('@/lib/db')
    vi.doUnmock('@/lib/services/cli-session')
    vi.doUnmock('@/lib/u14/lifecycle')
  })

  it('reconciles verify-* MCP submit_task_result (verify_result + blocked_targets) into canonical PASS/FAIL + VERIFY_TARGETS markers', () => {
    const passTool = handleSubmitTaskResultTool(
      {
        summary: '全部前后端与浏览器冒烟通过',
        verify_result: 'PASS',
        verification_notes: 'pytest 20 passed, vitest 10 passed',
      },
      {
        sessionId: 'sess-verify-1',
        taskId: 'verify-1',
        agentName: '测试工程师',
        workspaceRoot: tempRoot,
      },
    )
    expect(passTool.ok).toBe(true)
    const loadedPass = loadStructuredTaskResult('sess-verify-1', 'verify-1', tempRoot)
    expect(loadedPass?.verifyResult).toBe('PASS')

    // Even if prose forgot or mangled the trailing marker with backticks, MCP verdict wins cleanly.
    const reconciledPass = applyStructuredVerifyResultToText(
      '所有测试均通过。\n`VERIFY_RESULT: PASS`',
      loadedPass,
    )
    expect(parseVerifyResult(reconciledPass).status).toBe('pass')

    const failTool = handleSubmitTaskResultTool(
      {
        summary: '前端未对齐 /api/compare 返回结构',
        verify_result: 'FAIL',
        blocked_reason: 'POST /api/compare 字段失配',
        blocked_targets: [
          {
            taskId: 't-fe',
            files: ['frontend/src/Compare.tsx'],
            reason: '改读 response.phones',
          },
        ],
      },
      {
        sessionId: 'sess-verify-1',
        taskId: 'verify-2',
        agentName: '测试工程师',
        workspaceRoot: tempRoot,
      },
    )
    expect(failTool.ok).toBe(true)
    const loadedFail = loadStructuredTaskResult('sess-verify-1', 'verify-2', tempRoot)
    const reconciledFail = applyStructuredVerifyResultToText('前端对比页报错', loadedFail)
    expect(parseVerifyResult(reconciledFail).status).toBe('fail')

    const targets = selectVerificationResetTargets(reconciledFail, [
      { id: 't-be', description: '后端', declaredFiles: ['app/main.py'], dependencies: [] },
      { id: 't-fe', description: '前端', declaredFiles: ['frontend/src/Compare.tsx'], dependencies: ['t-be'] },
    ])
    expect(targets.strategy).toBe('structured_targets')
    expect(targets.targetIds).toEqual(['t-fe'])
  })

  it('attributes unowned legacy-test TS2739 blocker to the sole shared-contract upstream task while failing closed when ambiguous (P0-2)', () => {
    const selected = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'task-web',
      blockedTaskDeclaredFiles: ['packages/web/src/Board.tsx'],
      result: 'blocked',
      blockedReasons: ['packages/web/tests/board.test.ts 报 error TS2739: missing priority/dueAt/slaStatus on TaskRecord'],
      structuredTargets: [
        { taskId: '', files: ['packages/web/tests/board.test.ts'], reason: 'TS2739 on existing red-line test' },
      ],
      upstreamTasks: [
        { id: 'task-shared', description: '扩展 packages/shared 共享类型', declaredFiles: ['packages/shared/src/index.ts'], dependencies: [] },
      ],
    })

    expect(selected).not.toBeNull()
    expect(selected?.strategy).toBe('shared_upstream_fallback')
    expect(selected?.rootTargetIds).toEqual(['task-shared'])
    expect(selected?.reasonByTaskId['task-shared']).toContain('packages/web/tests/board.test.ts')

    // Ambiguous: two non-shared upstreams and no explicit file/id match -> must stay fail-closed (null).
    const ambiguous = selectCrossTaskBlockedResetTargets({
      blockedTaskId: 'task-web',
      blockedTaskDeclaredFiles: ['packages/web/src/Board.tsx'],
      result: 'blocked',
      blockedReasons: ['packages/web/tests/board.test.ts 报错'],
      structuredTargets: [
        { taskId: '', files: ['packages/web/tests/board.test.ts'], reason: 'broken test' },
      ],
      upstreamTasks: [
        { id: 'task-a', description: '实现后端模块 A', declaredFiles: ['packages/server/src/a.ts'], dependencies: [] },
        { id: 'task-b', description: '实现后端模块 B', declaredFiles: ['packages/server/src/b.ts'], dependencies: [] },
      ],
    })
    expect(ambiguous).toBeNull()
  })
})
