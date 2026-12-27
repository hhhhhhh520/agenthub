import { describe, expect, it } from 'vitest'
import { buildExecutionBroadcast } from '@/lib/batch-progress-summary'
import {
  buildTaskLiveActivityMap,
  formatToolCallSummary,
  type LiveActivitySnapshot,
} from '@/lib/live-task-activity'
import { summarizeLatestTraceEntry } from '@/components/agent-panel-parts'
import type { TaskBoardTask } from '@/lib/task-board'

function makeReviewTrace(status: 'pending' | 'accepted' | 'rejected') {
  return JSON.stringify([
    { ts: '2026-12-26T10:00:00Z', event: 'start' },
    { ts: '2026-12-26T10:05:00Z', event: 'review', status },
  ])
}

describe('Quiet Studio P1 — buildExecutionBroadcast', () => {
  it('hides broadcast card when task list is empty or idle without progress', () => {
    expect(buildExecutionBroadcast([], 'idle').shouldShow).toBe(false)

    const pendingOnly: TaskBoardTask[] = [
      { id: 't1', description: '设计接口契约', status: 'pending', dependencies: '[]' },
    ]
    const alignmentRes = buildExecutionBroadcast(pendingOnly, 'alignment')
    expect(alignmentRes.shouldShow).toBe(false)
    expect(alignmentRes.upcomingBatchCount).toBe(1)

    const execRes = buildExecutionBroadcast(pendingOnly, 'execution')
    expect(execRes.shouldShow).toBe(true)
    expect(execRes.activeMilestones).toHaveLength(0)
  })

  it('groups topological batches, tracks review statuses, and detects all-completed delivery', () => {
    const tasks: TaskBoardTask[] = [
      {
        id: 't1',
        description: '编写 docs/api-contract.md',
        status: 'completed',
        assignedAgentId: 'a-be',
        dependencies: '[]',
        trace: makeReviewTrace('accepted'),
      },
      {
        id: 't2',
        description: '实现后端推荐 API',
        status: 'completed',
        assignedAgentId: 'a-be',
        dependencies: JSON.stringify(['t1']),
        trace: makeReviewTrace('pending'),
      },
      {
        id: 't3',
        description: '实现前端选机页面',
        status: 'completed',
        assignedAgentId: 'a-fe',
        dependencies: JSON.stringify(['t1']),
        trace: makeReviewTrace('pending'),
      },
      {
        id: 'verify-1',
        description: '[系统验证任务]\n- 验证前后端联调',
        status: 'completed',
        assignedAgentId: 'a-qa',
        dependencies: JSON.stringify(['t2', 't3']),
      },
    ]

    const summary = buildExecutionBroadcast(tasks, 'done', {
      'a-be': '后端工程师',
      'a-fe': '前端工程师',
      'a-qa': 'QA',
    })

    expect(summary.shouldShow).toBe(true)
    expect(summary.totalUserTasks).toBe(3)
    expect(summary.doneUserTasks).toBe(3)
    expect(summary.acceptedCount).toBe(1)
    expect(summary.pendingAcceptCount).toBe(2)
    expect(summary.systemStatus).toBe('passed')
    expect(summary.allCompleted).toBe(true)
    expect(summary.upcomingBatchCount).toBe(0)
    expect(summary.activeMilestones.map(m => m.label)).toEqual(['第 1 批', '第 2 批', '系统校验'])
    expect(summary.activeMilestones[1].agentNames).toEqual(['后端工程师', '前端工程师'])
    expect(summary.activeMilestones[1].pendingAcceptCount).toBe(2)
  })

  it('surfaces running and attention batches while folding untouched downstream batches', () => {
    const tasks: TaskBoardTask[] = [
      { id: 't1', description: '契约', status: 'completed', dependencies: '[]' },
      { id: 't2', description: '后端', status: 'in_progress', dependencies: JSON.stringify(['t1']) },
      { id: 't3', description: '前端', status: 'failed', dependencies: JSON.stringify(['t1']) },
      { id: 't4', description: '联调', status: 'pending', dependencies: JSON.stringify(['t2', 't3']) },
    ]

    const summary = buildExecutionBroadcast(tasks, 'execution')
    expect(summary.allCompleted).toBe(false)
    expect(summary.runningCount).toBe(1)
    expect(summary.failedCount).toBe(1)
    expect(summary.activeMilestones).toHaveLength(2)
    expect(summary.activeMilestones[1].state).toBe('attention')
    expect(summary.upcomingBatchCount).toBe(1)
  })
})

describe('Quiet Studio P1 — live task activity & DAG inspector helpers', () => {
  it('formats high-signal tool call summaries from common input keys', () => {
    expect(formatToolCallSummary('Bash')).toBe('Bash')
    expect(formatToolCallSummary('Bash', { command: 'pytest -q backend/tests' })).toBe('Bash · pytest -q backend/tests')
    expect(formatToolCallSummary('Write', { file_path: 'frontend/src/App.tsx', content: 'long' })).toBe(
      'Write · frontend/src/App.tsx',
    )
    const clipped = formatToolCallSummary('Bash', { command: 'x'.repeat(120) }, 20)
    expect(clipped).toBe(`Bash · ${'x'.repeat(19)}…`)
  })

  it('binds SSE toolCalls/thinking/streaming accurately by taskId and unambiguous running agent name', () => {
    const tasks: TaskBoardTask[] = [
      { id: 'task-be', description: '后端接口', status: 'in_progress', assignedAgentId: 'a1' },
      { id: 'task-fe', description: '前端页面', status: 'in_progress', assignedAgentId: 'a2' },
      { id: 'task-qa', description: '验收', status: 'pending', assignedAgentId: 'a3' },
    ]
    const agentNames = new Map([
      ['a1', '后端工程师'],
      ['a2', '前端工程师'],
      ['a3', 'QA'],
    ])

    const snapshot: LiveActivitySnapshot = {
      toolCalls: [
        { id: 'tc-1', agentId: 'task-be', toolName: 'Read', toolInput: { path: 'EVAL_SPEC.md' }, status: 'completed', toolResult: 'ok' },
        { id: 'tc-2', agentId: 'task-be', toolName: 'Bash', toolInput: { command: 'pytest -q' }, status: 'running' },
        { id: 'tc-3', agentId: '前端工程师', toolName: 'Write', toolInput: { file_path: 'src/App.tsx' }, status: 'running' },
      ],
      thinking: { 'task-be': '正在检查推荐筛选边界条件' },
      streaming: { 'task-fe': '正在输出组件说明' },
    }

    const map = buildTaskLiveActivityMap(tasks, snapshot, agentNames)
    expect(map.get('task-be')?.runningTool?.id).toBe('tc-2')
    expect(map.get('task-be')?.recentTools.map(t => t.id)).toEqual(['tc-2', 'tc-1'])
    expect(map.get('task-be')?.thinkingTail).toContain('推荐筛选边界条件')
    expect(map.get('task-fe')?.runningTool?.id).toBe('tc-3')
    expect(map.get('task-fe')?.streamingTail).toContain('组件说明')
    expect(map.has('task-qa')).toBe(false)
  })

  it('does not misattribute agent-name events when the same agent runs multiple tasks concurrently', () => {
    const tasks: TaskBoardTask[] = [
      { id: 't1', description: '任务1', status: 'in_progress', assignedAgentId: 'a1' },
      { id: 't2', description: '任务2', status: 'in_progress', assignedAgentId: 'a1' },
    ]
    const agentNames = new Map([['a1', '后端工程师']])
    const map = buildTaskLiveActivityMap(
      tasks,
      {
        toolCalls: [{ id: 'tc-x', agentId: '后端工程师', toolName: 'Bash', status: 'running' }],
        thinking: {},
        streaming: {},
      },
      agentNames,
    )
    expect(map.size).toBe(0)
  })

  it('summarizes latest trace entry cleanly for DAG non-running fallback', () => {
    expect(summarizeLatestTraceEntry([])).toBe('')
    expect(
      summarizeLatestTraceEntry([
        { ts: '2026-12-26T10:00:00Z', event: 'start' },
        { ts: '2026-12-26T10:02:00Z', event: 'proof', message: 'pytest 480 passed' },
      ]),
    ).toBe('Proof 交付验收 · pytest 480 passed')
  })
})
