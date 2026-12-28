import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { RESERVED_WORKSPACE_DIRS } from '@/lib/u14/paths'
import { cleanupSessionExternalArtifacts } from '@/lib/u14/lifecycle'
import { markQueueRunStarted, readQueueState, reconcileStaleQueueRuns } from '@/lib/contracts/execution-queue'
import { startSessionRun } from '@/lib/services/session-runner'
import { sessionEventBus } from '@/lib/services/session-event-bus'
import { GET as getRuns } from '@/app/api/sessions/[id]/runs/route'
import { PUT as putAgent, DELETE as deleteAgent } from '@/app/api/agents/[id]/route'
import { DELETE as deleteMember } from '@/app/api/sessions/[id]/members/route'

const ROOT = process.cwd()

describe('Batch 2 cross-layer seam fixes (P1-1, P1-2, P1-4, P1-5, P1-6, P1-7)', () => {
  describe('P1-1: phase_transition on done/redo/reject/rollback & AgentPanel refreshTick', () => {
    it('u14-pipeline, legacy pipeline, redo, reject, rollback emit phase_transition and AgentPanel uses taskRefreshTick', () => {
      expect(readFileSync(join(ROOT, 'src/lib/execution/u14-pipeline.ts'), 'utf8'))
        .toContain("type: 'phase_transition', content: 'done'")
      expect(readFileSync(join(ROOT, 'src/lib/execution/pipeline.ts'), 'utf8'))
        .toContain("type: 'phase_transition', content: 'done'")
      expect(readFileSync(join(ROOT, 'src/app/api/sessions/[id]/tasks/[taskId]/redo/route.ts'), 'utf8'))
        .toContain("type: 'phase_transition', content: 'execution'")
      expect(readFileSync(join(ROOT, 'src/app/api/sessions/[id]/tasks/[taskId]/reject/route.ts'), 'utf8'))
        .toContain("type: 'phase_transition', content: 'execution'")
      expect(readFileSync(join(ROOT, 'src/app/api/sessions/[id]/tasks/[taskId]/rollback/route.ts'), 'utf8'))
        .toContain("type: 'phase_transition', content: 'execution'")

      const panelSrc = readFileSync(join(ROOT, 'src/components/agent-panel.tsx'), 'utf8')
      expect(panelSrc).not.toContain('setRedoPollFast(v => !v)')
      expect(panelSrc).toContain('setTaskRefreshTick(t => t + 1)')
      expect(panelSrc).toContain("agenthub:tasks-changed")

      const helperSrc = readFileSync(join(ROOT, 'src/lib/hooks/use-chat-session-helpers.ts'), 'utf8')
      expect(helperSrc).toContain("agenthub:tasks-changed")
    })
  })

  describe('P1-2: run_finished signal, replay dedupe, and seq gap preservation', () => {
    it('SessionRunner emits run_finished on bus when a run ends', async () => {
      const sid = `p12-run-finish-${Date.now()}`
      const seen: string[] = []
      const unsub = sessionEventBus.subscribe(sid, (ev) => seen.push(ev.type))
      try {
        const handle = startSessionRun({
          sessionId: sid,
          releaseLock: () => {},
          execute: async () => {},
        })
        await handle.done
        expect(seen).toContain('run_finished')
      } finally {
        unsub()
      }
    })

    it('use-chat handles run_finished and reconciles replay done/error via loadMessages without appending fake bubbles', () => {
      const src = readFileSync(join(ROOT, 'src/lib/hooks/use-chat.ts'), 'utf8')
      expect(src).toContain("if (event.type === 'run_finished')")
      expect(src).toContain('if (event.replay) {')
      expect(src).toContain('void loadMessages()')

      const eventsRouteSrc = readFileSync(join(ROOT, 'src/app/api/sessions/[id]/events/route.ts'), 'utf8')
      expect(eventsRouteSrc).toContain('deliveredAhead')
      expect(eventsRouteSrc).toContain('advanceContiguousCursor')
    })
  })

  describe('P1-4: preset/orchestrator rename lock, custom rename sync, and in-flight delete guards', () => {
    const createdAgentIds: string[] = []
    const createdSessionIds: string[] = []

    afterEach(async () => {
      for (const sid of createdSessionIds.splice(0)) {
        await prisma.task.deleteMany({ where: { sessionId: sid } }).catch(() => {})
        await prisma.message.deleteMany({ where: { sessionId: sid } }).catch(() => {})
        await prisma.sessionMember.deleteMany({ where: { sessionId: sid } }).catch(() => {})
        await prisma.session.deleteMany({ where: { id: sid } }).catch(() => {})
      }
      for (const aid of createdAgentIds.splice(0)) {
        await prisma.agent.deleteMany({ where: { id: aid } }).catch(() => {})
      }
    })

    it('rejects renaming preset agents (400), syncs Message.agentId on custom rename, and blocks deleting agents with active tasks or last private member', async () => {
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const preset = await prisma.agent.create({
        data: {
          name: `预设测试_${suffix}`,
          expertise: 'test',
          systemPrompt: 'sp',
          platform: 'claude-code',
          isPreset: true,
        },
      })
      createdAgentIds.push(preset.id)

      const renamePresetRes = await putAgent(
        new Request(`http://localhost/api/agents/${preset.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `改名预设_${suffix}` }),
        }),
        { params: Promise.resolve({ id: preset.id }) },
      )
      expect(renamePresetRes.status).toBe(400)
      expect((await renamePresetRes.json()).error).toBe('PRESET_NAME_LOCKED')

      const custom = await prisma.agent.create({
        data: {
          name: `自定义旧名_${suffix}`,
          expertise: 'custom',
          systemPrompt: 'sp',
          platform: 'claude-code',
          isPreset: false,
        },
      })
      createdAgentIds.push(custom.id)

      const privSession = await prisma.session.create({
        data: { title: 'Private Guard', type: 'private', phase: 'idle' },
      })
      createdSessionIds.push(privSession.id)
      await prisma.sessionMember.create({ data: { sessionId: privSession.id, agentId: custom.id } })
      const histMsg = await prisma.message.create({
        data: { sessionId: privSession.id, role: 'agent', agentId: custom.name, rawContent: 'hello' },
      })

      // Rename custom agent -> historical Message.agentId follows
      const renamedName = `自定义新名_${suffix}`
      const renameCustomRes = await putAgent(
        new Request(`http://localhost/api/agents/${custom.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: renamedName }),
        }),
        { params: Promise.resolve({ id: custom.id }) },
      )
      expect(renameCustomRes.status).toBe(200)
      const reloadedMsg = await prisma.message.findUnique({ where: { id: histMsg.id } })
      expect(reloadedMsg?.agentId).toBe(renamedName)

      // Cannot remove the only member of a private session
      const delLastPrivRes = await deleteMember(
        new Request(`http://localhost/api/sessions/${privSession.id}/members?agentId=${custom.id}`, { method: 'DELETE' }),
        { params: Promise.resolve({ id: privSession.id }) },
      )
      expect(delLastPrivRes.status).toBe(409)
      expect((await delLastPrivRes.json()).error).toBe('CANNOT_REMOVE_PRIVATE_AGENT')

      // Cannot delete custom agent while it owns a pending/in_progress task
      await prisma.task.create({
        data: {
          sessionId: privSession.id,
          description: 'in-flight work',
          status: 'in_progress',
          assignedAgentId: custom.id,
        },
      })
      const delBusyRes = await deleteAgent(
        new Request(`http://localhost/api/agents/${custom.id}`, { method: 'DELETE' }),
        { params: Promise.resolve({ id: custom.id }) },
      )
      expect(delBusyRes.status).toBe(409)
      expect((await delBusyRes.json()).error).toBe('AGENT_HAS_ACTIVE_TASKS')
    })
  })

  describe('P1-5: reserved workspace dirs, external artifact cleanup, and validSessionIds queue filter', () => {
    let root: string

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'agenthub-p15-'))
    })

    afterEach(() => {
      rmSync(root, { recursive: true, force: true })
    })

    it('includes all shared workspace subdirectories in RESERVED_WORKSPACE_DIRS and cleans session artifacts', () => {
      for (const name of ['contracts', 'proofs', 'runs', 'memory', 'projects', '.opencode-isolated-config']) {
        expect(RESERVED_WORKSPACE_DIRS.has(name)).toBe(true)
      }

      const sid = 'sess-cleanup-test'
      for (const bucket of ['contracts', 'proofs', 'runs']) {
        const dir = join(root, bucket, sid)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'sample.json'), '{}', 'utf8')
      }
      cleanupSessionExternalArtifacts(sid, root)
      for (const bucket of ['contracts', 'proofs', 'runs']) {
        expect(existsSync(join(root, bucket, sid))).toBe(false)
      }
    })

    it('reconcileStaleQueueRuns ignores deleted sessions when validSessionIds is supplied', () => {
      markQueueRunStarted({ sessionId: 'deleted-sess', runId: 'r1', totalCount: 1, completedCount: 0, workspaceRoot: root })
      markQueueRunStarted({ sessionId: 'live-sess', runId: 'r2', totalCount: 1, completedCount: 0, workspaceRoot: root })
      const res = reconcileStaleQueueRuns(root, {
        currentPid: process.pid + 99999,
        validSessionIds: new Set(['live-sess']),
      })
      expect(res.interruptedSessionIds).toEqual(['live-sess'])
      expect(readQueueState('live-sess', root)?.status).toBe('interrupted')
      expect(readQueueState('deleted-sess', root)?.status).toBe('running')
    })
  })

  describe('P1-6 & P1-7: planner permissionMode, process.cwd elimination, and /runs stale running synthesis', () => {
    let workspaceRoot: string
    let prevWorkspaceRoot: string | undefined
    let sessionId: string

    beforeEach(async () => {
      workspaceRoot = mkdtempSync(join(tmpdir(), 'agenthub-p17-runs-'))
      prevWorkspaceRoot = process.env.AGENTHUB_WORKSPACE_ROOT
      process.env.AGENTHUB_WORKSPACE_ROOT = workspaceRoot
      sessionId = `p17-runs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      await prisma.session.create({ data: { id: sessionId, title: 'Stale Runs', type: 'group', phase: 'execution' } })
    })

    afterEach(async () => {
      if (prevWorkspaceRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
      else process.env.AGENTHUB_WORKSPACE_ROOT = prevWorkspaceRoot
      await prisma.session.deleteMany({ where: { id: sessionId } }).catch(() => {})
      rmSync(workspaceRoot, { recursive: true, force: true })
    })

    it('GET /api/sessions/[id]/runs synthesizes interrupted + resumable when queue-state is running but session is inactive', async () => {
      markQueueRunStarted({ sessionId, runId: 'run-crashed', totalCount: 3, completedCount: 1, workspaceRoot })
      const res = await getRuns(new Request(`http://localhost/api/sessions/${sessionId}/runs`), {
        params: Promise.resolve({ id: sessionId }),
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.queueState.status).toBe('interrupted')
      expect(json.resumable).toBe(true)
    })

    it('removes process.cwd() fallbacks from review/chat-router/pipeline and sets planner permissionMode to undefined', () => {
      expect(readFileSync(join(ROOT, 'src/lib/orchestrator/planner.ts'), 'utf8')).toContain('permissionMode: undefined')
      expect(readFileSync(join(ROOT, 'src/lib/services/review.ts'), 'utf8')).not.toContain('process.cwd()')
      expect(readFileSync(join(ROOT, 'src/lib/services/chat-router.ts'), 'utf8')).not.toContain('process.cwd()')
      expect(readFileSync(join(ROOT, 'src/lib/execution/pipeline.ts'), 'utf8')).not.toContain('process.cwd()')
      expect(readFileSync(join(ROOT, 'src/lib/execution/u14-pipeline.ts'), 'utf8')).toContain('reviveBlockedTasksU14')
      expect(readFileSync(join(ROOT, 'src/lib/execution/u14/task-review-stage.ts'), 'utf8')).toContain("if (!task || task.status !== 'in_progress') continue")
    })
  })
})
