import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { clearSessionCancel, isSessionCancelled, requestSessionCancel } from '@/lib/cancellation'
import { clearSessionDeleting, markSessionDeleting } from '@/lib/session-lifecycle'
import { acquireSessionLock } from '@/lib/session-lock'
import { startSessionRun } from '@/lib/services/session-runner'
import { runContractAcceptanceCommand } from '@/lib/services/task-proof'
import {
  buildArchitectRequestContext,
  findLastUserIndex,
  isSteerMessage,
  STEER_MESSAGE_PREFIX,
} from '@/lib/services/alignment/plan-protocol'
import {
  appendSteerNote,
  expirePendingSteerNotes,
  readSteerNotes,
} from '@/lib/contracts/session-steer'
import { POST as steerPost } from '@/app/api/sessions/[id]/steer/route'

const ROOT = process.cwd()

describe('Batch 1 cross-layer seam fixes (P0-1 ~ P0-8)', () => {
  describe('P0-1: empty awaiting_user_input must not flip execution loading to false', () => {
    it('execution-entry.ts does not emit empty awaiting_user_input before handleExecution and use-chat guards setLoading(false)', () => {
      const entrySrc = readFileSync(join(ROOT, 'src/lib/services/alignment/execution-entry.ts'), 'utf8')
      expect(entrySrc).not.toMatch(/type:\s*'awaiting_user_input',\s*content:\s*''/)

      const useChatSrc = readFileSync(join(ROOT, 'src/lib/hooks/use-chat.ts'), 'utf8')
      expect(useChatSrc).toContain("const nextAwaiting = event.content?.trim() ? event.content : null")
      expect(useChatSrc).toContain("if (nextAwaiting) {")
      expect(useChatSrc).toContain("(event.type === 'awaiting_user_input' && Boolean(event.content?.trim()))")
    })
  })

  describe('P0-2: cancel-aware proof command + session-runner sticky cancel recovery', () => {
    let worktree: string

    beforeEach(() => {
      worktree = mkdtempSync(join(tmpdir(), 'agenthub-p02-proof-'))
    })

    afterEach(() => {
      rmSync(worktree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    it('aborts a long-running acceptance command immediately when cancelSignal fires', async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 200)
      const started = Date.now()
      try {
        const res = await runContractAcceptanceCommand(
          {
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 30000)'],
            cwd: '.',
            timeoutMs: 30_000,
            required: true,
          },
          worktree,
          { cancelSignal: controller.signal },
        )
        const elapsed = Date.now() - started
        expect(res.exitCode).toBeNull()
        expect(res.outputSummary).toContain('取消')
        expect(elapsed).toBeLessThan(8_000)
      } finally {
        clearTimeout(timer)
      }
    })

    it('session-runner clears sticky cancel flag on exit when not deleting, and preserves it while deleting', async () => {
      const sid1 = `p02-cancel-clear-${Date.now()}`
      const sid2 = `p02-cancel-deleting-${Date.now()}`
      try {
        let released1 = false
        const run1 = startSessionRun({
          sessionId: sid1,
          releaseLock: () => { released1 = true },
          execute: async () => {
            requestSessionCancel(sid1)
          },
        })
        await run1.done
        expect(released1).toBe(true)
        expect(isSessionCancelled(sid1)).toBe(false)

        markSessionDeleting(sid2)
        const run2 = startSessionRun({
          sessionId: sid2,
          releaseLock: () => {},
          execute: async () => {
            requestSessionCancel(sid2)
          },
        })
        await run2.done
        expect(isSessionCancelled(sid2)).toBe(true)
      } finally {
        clearSessionCancel(sid1)
        clearSessionCancel(sid2)
        clearSessionDeleting(sid2)
      }
    })
  })

  describe('P0-3: buildArchitectRequestContext preserves PM Q&A, plan edits, and post-done new requests', () => {
    it('keeps single-turn initial prompt verbatim', () => {
      const out = buildArchitectRequestContext({
        history: [{ role: 'user', rawContent: '做一个任务看板应用' }],
        currentMessage: '做一个任务看板应用',
        isReplan: false,
        sourcePhase: 'idle',
      })
      expect(out).toBe('做一个任务看板应用')
    })

    it('includes PM summary and user follow-up answers on align_pm -> align_decompose', () => {
      const out = buildArchitectRequestContext({
        history: [
          { role: 'user', rawContent: '做一个记账应用' },
          { role: 'agent', agentId: '产品经理', rawContent: '需求整理：请确认存储方式和是否支持导出' },
          { role: 'user', rawContent: '使用 SQLite 存储，需要 CSV 导出' },
        ],
        currentMessage: '使用 SQLite 存储，需要 CSV 导出',
        isReplan: false,
        sourcePhase: 'alignment',
      })
      expect(out).toContain('做一个记账应用')
      expect(out).toContain('产品经理确认的需求整理')
      expect(out).toContain('使用 SQLite 存储，需要 CSV 导出')
    })

    it('includes user plan revision instructions on align_arch -> align_decompose', () => {
      const out = buildArchitectRequestContext({
        history: [
          { role: 'user', rawContent: '搭建博客系统' },
          { role: 'agent', agentId: '架构师', rawContent: '原方案使用 MongoDB\n\n> 计划编号：plan-1234567890abcdef' },
          { role: 'user', rawContent: '不要用 MongoDB，改用 SQLite 并加 RSS 订阅' },
        ],
        currentMessage: '不要用 MongoDB，改用 SQLite 并加 RSS 订阅',
        isReplan: false,
        sourcePhase: 'alignment',
      })
      expect(out).toContain('搭建博客系统')
      expect(out).toContain('改用 SQLite 并加 RSS 订阅')
    })

    it('uses new user message as primary request on done -> align_decompose', () => {
      const out = buildArchitectRequestContext({
        history: [
          { role: 'user', rawContent: '第一轮已完成的登录页面' },
          { role: 'user', rawContent: '现在新增一个深色模式切换按钮' },
        ],
        currentMessage: '现在新增一个深色模式切换按钮',
        isReplan: false,
        sourcePhase: 'done',
      })
      expect(out).toBe('现在新增一个深色模式切换按钮')
    })
  })

  describe('P0-4: steer gate rejects non-execution states and never breaks PLAN_APPROVED', () => {
    let workspaceRoot: string
    let prevWorkspaceRoot: string | undefined
    let alignSessionId: string
    let idleSessionId: string

    beforeEach(async () => {
      workspaceRoot = mkdtempSync(join(tmpdir(), 'agenthub-p04-steer-'))
      prevWorkspaceRoot = process.env.AGENTHUB_WORKSPACE_ROOT
      process.env.AGENTHUB_WORKSPACE_ROOT = workspaceRoot
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      alignSessionId = `p04-align-${suffix}`
      idleSessionId = `p04-idle-${suffix}`
      await prisma.session.create({
        data: { id: alignSessionId, title: 'Align Steer', type: 'group', phase: 'alignment', phaseStep: 'agent_qa' },
      })
      await prisma.session.create({
        data: { id: idleSessionId, title: 'Idle Steer', type: 'group', phase: 'execution' },
      })
    })

    afterEach(async () => {
      if (prevWorkspaceRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
      else process.env.AGENTHUB_WORKSPACE_ROOT = prevWorkspaceRoot
      await prisma.message.deleteMany({ where: { sessionId: { in: [alignSessionId, idleSessionId] } } }).catch(() => {})
      await prisma.session.deleteMany({ where: { id: { in: [alignSessionId, idleSessionId] } } }).catch(() => {})
      rmSync(workspaceRoot, { recursive: true, force: true })
    })

    it('rejects POST /steer during alignment (even if locked) and when execution is idle', async () => {
      const release = await acquireSessionLock(alignSessionId)
      try {
        const alignRes = await steerPost(
          new Request('http://localhost/api/sessions/x/steer', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: '别改布局' }),
          }),
          { params: Promise.resolve({ id: alignSessionId }) },
        )
        expect(alignRes.status).toBe(409)
        const alignJson = await alignRes.json()
        expect(alignJson.error).toBe('STEER_NOT_EXECUTION')
      } finally {
        release()
      }

      const idleRes = await steerPost(
        new Request('http://localhost/api/sessions/x/steer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: '未运行时的插话' }),
        }),
        { params: Promise.resolve({ id: idleSessionId }) },
      )
      expect(idleRes.status).toBe(409)
      const idleJson = await idleRes.json()
      expect(idleJson.error).toBe('STEER_NOT_EXECUTION')
    })

    it('findLastUserIndex skips [运行中插话] messages and expirePendingSteerNotes dismisses pending notes', () => {
      expect(isSteerMessage(`${STEER_MESSAGE_PREFIX} 补个日志`)).toBe(true)
      const idx = findLastUserIndex([
        { role: 'user', rawContent: '确认执行' },
        { role: 'system', rawContent: '[PLAN_APPROVED]plan-abc' },
        { role: 'user', rawContent: `${STEER_MESSAGE_PREFIX} 顺便加个注释` },
      ])
      expect(idx).toBe(0)

      appendSteerNote({ sessionId: idleSessionId, content: '待过期的插话', workspaceRoot })
      const expired = expirePendingSteerNotes(idleSessionId, workspaceRoot)
      expect(expired).toBe(1)
      expect(readSteerNotes(idleSessionId, workspaceRoot).every(n => n.status === 'dismissed')).toBe(true)
    })
  })

  describe('P0-5 / P0-7 / P0-8: client-server contracts stay aligned', () => {
    it('P0-5: CreateAgentDialog fetches full detail on edit and resets providerRef on reset & manual switch', () => {
      const src = readFileSync(join(ROOT, 'src/components/create-agent-dialog.tsx'), 'utf8')
      expect(src).toContain('fetch(`/api/agents/${editAgent.id}`')
      expect(src).toContain('disabled={loading || detailLoading || !!detailError}')
      // providerRef cleared in reset, open effect, manual select, baseUrl edit, apiKey edit
      expect((src.match(/setProviderRef\(null\)/g) ?? []).length).toBeGreaterThanOrEqual(5)
    })

    it('P0-7: use-chat-fab creates private sessions with agentIds in a single POST and checks res.ok', () => {
      const src = readFileSync(join(ROOT, 'src/lib/hooks/use-chat-fab.ts'), 'utf8')
      expect(src).toContain('agentIds: [agent.id]')
      expect(src).not.toContain('/members')
      expect(src).toContain('if (!createRes.ok || !created.id)')
      expect(src).toContain("agenthub:sessions-changed")
    })

    it('P0-8: chat route emits real user_message messageId and use-chat syncs optimistic tempId + done messageId', () => {
      const chatRouteSrc = readFileSync(join(ROOT, 'src/app/api/sessions/[id]/chat/route.ts'), 'utf8')
      expect(chatRouteSrc).toContain("type: 'user_message'")
      expect(chatRouteSrc).toContain('messageId: createdUserMessageId')

      const useChatSrc = readFileSync(join(ROOT, 'src/lib/hooks/use-chat.ts'), 'utf8')
      expect(useChatSrc).toContain("event.type === 'user_message' && event.messageId")
      expect(useChatSrc).toContain('pendingUserTempIdRef')
      expect(useChatSrc).toContain('if (prev.some(m => m.id === realId))')
    })
  })
})
