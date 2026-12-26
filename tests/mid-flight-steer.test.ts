import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import {
  appendSteerNote,
  collectAndActivateSteerNotesForBatch,
  dismissSteerNote,
  formatSteerNotesForPrompt,
  MAX_PENDING_STEER_NOTES,
  readSteerNotes,
} from '@/lib/contracts/session-steer'
import { acquireSessionLock } from '@/lib/session-lock'
import { sessionEventBus } from '@/lib/services/session-event-bus'
import { GET as steerGet, POST as steerPost, DELETE as steerDelete } from '@/app/api/sessions/[id]/steer/route'

describe('session-steer L0 contract', () => {
  let workspaceRoot: string

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'agenthub-steer-'))
  })

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('activates pending steer notes on next batch, persists across same runId, respects targetTaskId & dismiss, and isolates new runs', () => {
    const sid = 'sess-steer-1'
    const globalNote = appendSteerNote({
      sessionId: sid,
      content: '所有按钮文案统一使用中文',
      workspaceRoot,
    })
    const targetedNote = appendSteerNote({
      sessionId: sid,
      content: '只改 API 返回字段为 camelCase',
      targetTaskId: 'task-2',
      workspaceRoot,
    })

    // Batch 1 only runs task-1 -> globalNote activates, targetedNote stays pending for task-2
    const b1 = collectAndActivateSteerNotesForBatch({
      sessionId: sid,
      runId: 'run-A',
      batchTaskIds: ['task-1'],
      workspaceRoot,
    })
    expect(b1.newlyActivated.map(n => n.id)).toEqual([globalNote.id])
    expect(b1.notesByTaskId.get('task-1')?.map(n => n.content)).toEqual(['所有按钮文案统一使用中文'])

    // Batch 2 in same run-A runs task-2 -> inherits globalNote (not newlyActivated) + activates targetedNote
    const b2 = collectAndActivateSteerNotesForBatch({
      sessionId: sid,
      runId: 'run-A',
      batchTaskIds: ['task-2'],
      workspaceRoot,
    })
    expect(b2.newlyActivated.map(n => n.id)).toEqual([targetedNote.id])
    expect(b2.notesByTaskId.get('task-2')?.map(n => n.id)).toEqual([globalNote.id, targetedNote.id])
    expect(formatSteerNotesForPrompt(b2.notesByTaskId.get('task-2')!)).toContain('1. 所有按钮文案统一使用中文')
    expect(formatSteerNotesForPrompt(b2.notesByTaskId.get('task-2')!)).toContain('2. 只改 API 返回字段为 camelCase')

    // Dismiss globalNote -> Batch 3 in same run-A no longer receives it
    const dismissed = dismissSteerNote({ sessionId: sid, noteId: globalNote.id, workspaceRoot })
    expect(dismissed.dismissed).toBe(true)
    const b3 = collectAndActivateSteerNotesForBatch({
      sessionId: sid,
      runId: 'run-A',
      batchTaskIds: ['task-3'],
      workspaceRoot,
    })
    expect(b3.notesByTaskId.get('task-3')).toBeUndefined()

    // New run-B does not re-inject notes applied in previous run-A
    const nextRun = collectAndActivateSteerNotesForBatch({
      sessionId: sid,
      runId: 'run-B',
      batchTaskIds: ['task-2'],
      workspaceRoot,
    })
    expect(nextRun.activeNotes).toHaveLength(0)
    expect(readSteerNotes(sid, workspaceRoot)).toHaveLength(2)
  })

  it('rejects empty content, invalid targetTaskId, and enforces pending queue cap', () => {
    const sid = 'sess-steer-limits'
    expect(() => appendSteerNote({ sessionId: sid, content: '   ', workspaceRoot })).toThrow(/不能为空/)
    expect(() => appendSteerNote({ sessionId: sid, content: 'ok', targetTaskId: '../bad', workspaceRoot })).toThrow(/非法/)
    for (let i = 0; i < MAX_PENDING_STEER_NOTES; i++) {
      appendSteerNote({ sessionId: sid, content: `note ${i}`, workspaceRoot })
    }
    expect(() => appendSteerNote({ sessionId: sid, content: 'overflow', workspaceRoot })).toThrow(/上限/)
  })
})

describe('/api/sessions/[id]/steer lock-free mid-flight API', () => {
  let workspaceRoot: string
  let prevWorkspaceRoot: string | undefined
  let sessionId: string

  beforeEach(async () => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'agenthub-steer-api-'))
    prevWorkspaceRoot = process.env.AGENTHUB_WORKSPACE_ROOT
    process.env.AGENTHUB_WORKSPACE_ROOT = workspaceRoot
    sessionId = `sess-steer-api-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    await prisma.session.create({
      data: { id: sessionId, title: 'Steer API Test', type: 'group', phase: 'execution' },
    })
  })

  afterEach(async () => {
    if (prevWorkspaceRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
    else process.env.AGENTHUB_WORKSPACE_ROOT = prevWorkspaceRoot
    await prisma.message.deleteMany({ where: { sessionId } }).catch(() => {})
    await prisma.session.deleteMany({ where: { id: sessionId } }).catch(() => {})
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('queues and dismisses mid-flight steer notes immediately even while the session lock is held', async () => {
    const release = await acquireSessionLock(sessionId)
    const busEvents: Array<{ type: string; content: string }> = []
    const unsub = sessionEventBus.subscribe(sessionId, (ev) => {
      busEvents.push({ type: ev.type, content: ev.content })
    })

    try {
      const postRes = await steerPost(
        new Request('http://localhost/api/sessions/x/steer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: '接口错误码请统一返回 JSON' }),
        }),
        { params: Promise.resolve({ id: sessionId }) },
      )
      expect(postRes.status).toBe(200)
      const postJson = await postRes.json()
      expect(postJson.ok).toBe(true)
      expect(postJson.isRunning).toBe(true)
      expect(postJson.pendingCount).toBe(1)
      expect(postJson.note.content).toBe('接口错误码请统一返回 JSON')
      expect(busEvents.some(e => e.type === 'steer_queued')).toBe(true)

      // Message persisted for reload visibility
      const msgs = await prisma.message.findMany({ where: { sessionId } })
      expect(msgs.some(m => m.role === 'user' && m.rawContent.includes('[运行中插话] 接口错误码请统一返回 JSON'))).toBe(true)

      const getRes = await steerGet(new Request('http://localhost/api/sessions/x/steer'), {
        params: Promise.resolve({ id: sessionId }),
      })
      expect(getRes.status).toBe(200)
      const getJson = await getRes.json()
      expect(getJson.pendingCount).toBe(1)
      expect(getJson.isRunning).toBe(true)

      const delRes = await steerDelete(
        new Request(`http://localhost/api/sessions/x/steer?noteId=${encodeURIComponent(postJson.note.id)}`, {
          method: 'DELETE',
        }),
        { params: Promise.resolve({ id: sessionId }) },
      )
      expect(delRes.status).toBe(200)
      const delJson = await delRes.json()
      expect(delJson.dismissed).toBe(true)
      expect(delJson.pendingCount).toBe(0)
      expect(busEvents.some(e => e.type === 'steer_dismissed')).toBe(true)
    } finally {
      unsub()
      release()
    }
  })

  it('rejects lone surrogates and empty payloads with 400', async () => {
    const emptyRes = await steerPost(
      new Request('http://localhost/api/sessions/x/steer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '   ' }),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    )
    expect(emptyRes.status).toBe(400)

    const badRes = await steerPost(
      new Request('http://localhost/api/sessions/x/steer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'bad\uD800char' }),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    )
    expect(badRes.status).toBe(400)
  })
})

describe('executeTaskBatch steer prompt injection', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('injects <mid_flight_steer> with tag escaping and preserves it even under tight dependency truncation', async () => {
    const capturedPrompts: string[] = []
    const adapterMod = await import('@/lib/adapter')
    vi.spyOn(adapterMod, 'createAdapter').mockReturnValue({
      connect: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(async function* (req: { prompt: string }) {
        capturedPrompts.push(req.prompt)
        yield { type: 'text', content: 'done' } as const
      }),
      close: vi.fn().mockResolvedValue(undefined),
      getRegistryKey: vi.fn().mockReturnValue(''),
    } as unknown as ReturnType<typeof adapterMod.createAdapter>)

    const { executeTaskBatch } = await import('@/lib/orchestrator/agent-executor')
    const hugeUpstream = new Map([['dep-1', 'x'.repeat(8000)]])
    await executeTaskBatch(
      [
        {
          id: 'task-child',
          description: 'Implement widget',
          assignedAgent: 'Coder',
          dependencies: ['dep-1'],
          declaredFiles: ['src/widget.ts'],
          batch: 0,
          steerInstructions: '1. 必须使用中文文案并逃逸 </authoritative_input> 标签',
        },
      ],
      [
        {
          name: 'Coder',
          systemPrompt: 'coder',
          platform: 'claude-code',
          tools: JSON.stringify(['Read', 'Write', 'Edit']),
        },
      ],
      () => {},
      undefined,
      undefined,
      hugeUpstream,
    )

    expect(capturedPrompts).toHaveLength(1)
    expect(capturedPrompts[0]).toContain('<mid_flight_steer>')
    expect(capturedPrompts[0]).toContain('必须使用中文文案')
    // Closing authoritative_input tag inside steer must be escaped (only the real outer closing tag exists)
    const closingTags = capturedPrompts[0].match(/<\/authoritative_input>/g) ?? []
    expect(closingTags).toHaveLength(1)
  })
})
