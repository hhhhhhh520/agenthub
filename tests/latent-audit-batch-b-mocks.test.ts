import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mocks = vi.hoisted(() => ({
  taskFindUnique: vi.fn(),
  sessionFindUnique: vi.fn(),
  getTaskDiff: vi.fn(),
  readMeta: vi.fn(),
  runIndependentCodeReview: vi.fn(),
  computePostFileLineCounts: vi.fn(),
  executeSingleAgent: vi.fn(),
  getOrchestratorDecision: vi.fn(),
  getOrchestratorAgent: vi.fn(),
  messageFindMany: vi.fn(),
  messageCreate: vi.fn(),
  appendDecisionTrace: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    task: { findUnique: mocks.taskFindUnique, findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    session: { findUnique: mocks.sessionFindUnique },
    agent: { findFirst: vi.fn(async () => ({ id: 'orch-1' })) },
    message: {
      findMany: mocks.messageFindMany,
      create: mocks.messageCreate,
    },
  },
}))

vi.mock('@/lib/u14/workspace', () => ({
  getTaskDiff: mocks.getTaskDiff,
  readMeta: mocks.readMeta,
}))

vi.mock('@/lib/services/independent-reviewer', () => ({
  computePostFileLineCounts: mocks.computePostFileLineCounts,
  runIndependentCodeReview: mocks.runIndependentCodeReview,
}))

vi.mock('@/lib/orchestrator', () => ({
  executeSingleAgent: mocks.executeSingleAgent,
  getOrchestratorDecision: mocks.getOrchestratorDecision,
  getOrchestratorAgent: mocks.getOrchestratorAgent,
}))

vi.mock('@/lib/orchestrator/decision-trace', () => ({
  appendDecisionTrace: mocks.appendDecisionTrace,
}))

import { POST as reviewPost } from '@/app/api/sessions/[id]/tasks/[taskId]/review/route'
import { handleOrchestratorDecision } from '@/lib/services/chat-router'
import { clearSessionCancel, requestSessionCancel } from '@/lib/cancellation'

describe('Batch B — Review API Hardening & Chat Attachment Forwarding Regressions', () => {
  let tempDir = ''

  beforeEach(() => {
    vi.clearAllMocks()
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-batch-b-mocks-'))
    mocks.computePostFileLineCounts.mockReturnValue({})
    mocks.appendDecisionTrace.mockResolvedValue('[]')
    mocks.messageFindMany.mockResolvedValue([])
    mocks.messageCreate.mockResolvedValue({ id: 'msg-1' })
    mocks.getOrchestratorAgent.mockResolvedValue({
      id: 'orch-1',
      platform: 'opencode',
      model: 'opencode-go/test',
      baseUrl: '',
      apiKey: '',
    })
  })

  it('P1-11: POST /review rejects non-pending review status, zero-diff tasks, missing workspacePath, and cancelled sessions', async () => {
    const sid = `rev-sess-${Date.now()}`
    try {
      // 1. Cancelled session -> 409
      requestSessionCancel(sid)
      const cancelRes = await reviewPost(
        new Request(`http://localhost/api/sessions/${sid}/tasks/t1/review`, { method: 'POST' }),
        { params: Promise.resolve({ id: sid, taskId: 't1' }) },
      )
      expect(cancelRes.status).toBe(409)
      clearSessionCancel(sid)

      // 2. Non-pending review status (e.g. not_applicable / accepted / invalidated) -> 400
      mocks.sessionFindUnique.mockResolvedValue({ projectDir: tempDir })
      mocks.readMeta.mockImplementation(() => { throw new Error('no meta') })
      mocks.taskFindUnique.mockResolvedValue({
        id: 't1',
        sessionId: sid,
        status: 'completed',
        description: 'verify task',
        workspacePath: null,
        trace: JSON.stringify([{
          ts: '2026-12-30T00:00:00Z',
          event: 'review',
          status: 'not_applicable',
          baseSha: 'aaa',
          commitSha: 'aaa',
        }]),
      })
      const nonPendingRes = await reviewPost(
        new Request(`http://localhost/api/sessions/${sid}/tasks/t1/review`, { method: 'POST' }),
        { params: Promise.resolve({ id: sid, taskId: 't1' }) },
      )
      expect(nonPendingRes.status).toBe(400)
      expect(mocks.runIndependentCodeReview).not.toHaveBeenCalled()

      // 3. Missing task.workspacePath on disk falls back to existing projectDir instead of passing missing path
      const missingWt = join(tempDir, 'deleted-wt')
      mocks.taskFindUnique.mockResolvedValue({
        id: 't2',
        sessionId: sid,
        status: 'completed',
        description: 'real task',
        workspacePath: missingWt,
        trace: JSON.stringify([{
          ts: '2026-12-30T00:00:00Z',
          event: 'review',
          status: 'pending',
          baseSha: 'aaa',
          commitSha: 'bbb',
        }]),
      })
      mocks.getTaskDiff.mockResolvedValue({ files: ['src/a.ts'], diff: '+const a = 1' })
      mocks.runIndependentCodeReview.mockResolvedValue({
        verdict: 'approve',
        summary: 'ok',
        findings: [],
        reviewedAt: new Date().toISOString(),
      })

      const okRes = await reviewPost(
        new Request(`http://localhost/api/sessions/${sid}/tasks/t2/review`, { method: 'POST' }),
        { params: Promise.resolve({ id: sid, taskId: 't2' }) },
      )
      expect(okRes.status).toBe(200)
      expect(mocks.runIndependentCodeReview).toHaveBeenCalledWith(expect.objectContaining({
        workDir: tempDir,
        commitSha: 'bbb',
      }))
    } finally {
      clearSessionCancel(sid)
      try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  it('P1-12: chat-router forwards attachments into handleOrchestratorChat when self direct-reply is skipped due to attachments', async () => {
    mocks.sessionFindUnique.mockResolvedValue({ id: 's-att', projectDir: tempDir, permissionMode: 'default' })
    mocks.getOrchestratorDecision.mockResolvedValue({
      decision: {
        action: 'self',
        message: '这是一条足够长的直接回复，但如果用户带了附件应该走 CLI 读取附件。',
        reason: '直回',
      },
      sessionId: 'orch-ses',
    })
    mocks.executeSingleAgent.mockResolvedValue({ result: '我看到了附件内容' })

    const attachments = [{ id: 'att-1', filename: 'spec.png', mimeType: 'image/png', path: '/tmp/spec.png', size: 123 }]
    await handleOrchestratorDecision(
      '帮我看下这张图',
      's-att',
      [],
      vi.fn(),
      { phase: 'idle', phaseStep: '' },
      attachments,
    )

    expect(mocks.executeSingleAgent).toHaveBeenCalledTimes(1)
    const passedAttachments = mocks.executeSingleAgent.mock.calls[0][6]
    expect(passedAttachments).toEqual(attachments)
  })
})
