import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import { evaluateAccessRequest } from '@/lib/contracts/access-auth'
import { assertOkResponse } from '@/lib/http-error'
import { parseTeamConfigBundle } from '@/lib/contracts/team-config'
import { dispatchWebhook } from '@/lib/services/webhook-dispatch'
import { POST as teamConfigPost } from '@/app/api/team/config/route'
import { GET as detectPlatformGet } from '@/app/api/config/detect-platform/route'
import { PUT as putDbProvider } from '@/app/api/providers/db/[id]/route'
import { PUT as putAgentById } from '@/app/api/agents/[id]/route'
import { invalidateCliSessionsBatch } from '@/lib/services/cli-session'
import { warnIfPendingU14Review } from '@/lib/services/u14-review-notice'

const ROOT = process.cwd()

describe('Batch 3 cross-layer seam fixes (P1-3, P1-8, P1-9, P1-10, P2)', () => {
  describe('P1-3: SetupWizard & config routes align with ACP-only', () => {
    it('detect-platform exposes GET handler and SetupWizard prioritizes acpAvailable without clearing saved credentials', async () => {
      expect(typeof detectPlatformGet).toBe('function')
      const wizardSrc = readFileSync(join(ROOT, 'src/components/setup-wizard.tsx'), 'utf8')
      expect(wizardSrc).toContain('list.find(p => p.acpAvailable)')
      expect(wizardSrc).toContain('...(imported ? { useSaved: true } : {})')
      expect(wizardSrc).not.toContain('将使用 LLM API 模式')
      expect(wizardSrc).not.toContain("apiKey: detectedPlatform ? '' : apiKey")

      const orchRouteSrc = readFileSync(join(ROOT, 'src/app/api/config/orchestrator/route.ts'), 'utf8')
      expect(orchRouteSrc).toContain('ensureOrchestratorAgent')
      expect(orchRouteSrc).toContain('updateData.platform = body.platform')
      expect(orchRouteSrc).toContain('invalidateAgentCliSessions')
      expect(orchRouteSrc).not.toContain('$executeRaw')

      const testConnSrc = readFileSync(join(ROOT, 'src/app/api/config/test-connection/route.ts'), 'utf8')
      expect(testConnSrc).toContain('useSaved')
      expect(testConnSrc).toContain('acpAvailable === false')
    })
  })

  describe('P1-8: readonly access gate allows /icon.svg and assertOkResponse prefers Chinese message', () => {
    it('allows /icon.svg without auth even when AGENTHUB_ACCESS_TOKEN is set', () => {
      const decision = evaluateAccessRequest({
        pathname: '/icon.svg',
        method: 'GET',
        env: { AGENTHUB_ACCESS_TOKEN: 'secret-token' } as NodeJS.ProcessEnv,
      })
      expect(decision.allowed).toBe(true)
      const proxySrc = readFileSync(join(ROOT, 'src/proxy.ts'), 'utf8')
      expect(proxySrc).toContain('icon.svg')
    })

    it('assertOkResponse prefers backend Chinese message over English error code', async () => {
      const res = new Response(
        JSON.stringify({ error: 'READ_ONLY_ACCESS', message: '当前为只读访问模式，仅允许查看' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )
      await expect(assertOkResponse(res, '操作失败')).rejects.toThrow('当前为只读访问模式，仅允许查看 (403)')
    })

    it('GET /api/sessions/[id] guards 5-minute DB recovery behind !isReadOnlyViewer', () => {
      const src = readFileSync(join(ROOT, 'src/app/api/sessions/[id]/route.ts'), 'utf8')
      expect(src).toContain('!isReadOnlyViewer && !isSessionLocked(id) && !isSessionRunning(id)')
    })
  })

  describe('P1-9 & P2-4 & P2-5: legacy page redirect, DAG/Broadcast gates, respondPermission, ChatFab cleanup', () => {
    it('unifies /projects/[id] onto /chat, aligns TaskDagGraph & BatchBroadcastCard gates, and removes OpencodeReadOnlyHint from ChatFab', () => {
      const projDetailSrc = readFileSync(join(ROOT, 'src/app/(dashboard)/projects/[id]/page.tsx'), 'utf8')
      expect(projDetailSrc).toContain('router.replace(`/chat?session=')

      const dagSrc = readFileSync(join(ROOT, 'src/components/task-dag-graph.tsx'), 'utf8')
      expect(dagSrc).toContain("const canRedo = (node.status === 'failed' || node.status === 'blocked') && !!onRedo")
      expect(dagSrc).toContain("node.reviewStatus === 'pending' || node.reviewStatus === 'accepted'")

      const bcSrc = readFileSync(join(ROOT, 'src/components/chat/batch-broadcast-card.tsx'), 'utf8')
      expect(bcSrc).toContain("t.reviewStatus === 'pending' || t.reviewStatus === 'accepted'")

      const fabSrc = readFileSync(join(ROOT, 'src/components/chat-fab.tsx'), 'utf8')
      expect(fabSrc).not.toContain('OpencodeReadOnlyHint')

      const useChatSrc = readFileSync(join(ROOT, 'src/lib/hooks/use-chat.ts'), 'utf8')
      expect(useChatSrc).toContain("if (!res.ok) {")
      expect(useChatSrc).toContain("提交审批失败")
    })
  })

  describe('P1-10: Windows scripts UTF-8 BOM + multi-port/auth guards & Unicode team skills / local platform preservation', () => {
    it('keeps UTF-8 BOM on Windows PowerShell scripts and checks port/auth/host reuse', () => {
      for (const rel of ['scripts/windows/start-agenthub.ps1', 'scripts/windows/stop-agenthub.ps1']) {
        const buf = readFileSync(join(ROOT, rel))
        expect(buf[0]).toBe(0xef)
        expect(buf[1]).toBe(0xbb)
        expect(buf[2]).toBe(0xbf)
      }
      const startSrc = readFileSync(join(ROOT, 'scripts/windows/start-agenthub.ps1'), 'utf8')
      expect(startSrc).toContain('authMismatch')
      expect(startSrc).toContain('hostMismatch')
      expect(startSrc).toContain('prisma/seed.ts')
      expect(startSrc).toContain('$ProbeHost')

      const stopSrc = readFileSync(join(ROOT, 'scripts/windows/stop-agenthub.ps1'), 'utf8')
      expect(stopSrc).toContain('$recordedPort -eq $Port')
    })

    it('accepts Chinese skill filenames and preserves local platform on team import by default', async () => {
      const parsed = parseTeamConfigBundle({
        version: 1,
        agents: [],
        skills: [{ name: '代码审查规范', content: '提交前必须跑单测' }],
      })
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.bundle.skills).toHaveLength(1)
        expect(parsed.bundle.skills[0].name).toBe('代码审查规范')
      }

      // Still rejects traversal
      expect(parseTeamConfigBundle({
        version: 1,
        agents: [],
        skills: [{ name: '..\\secret', content: 'bad' }],
      }).ok).toBe(false)

      const name = `TeamPlatKeep-${Date.now().toString(36)}`
      const created = await prisma.agent.create({
        data: {
          name,
          expertise: 'old',
          systemPrompt: 'old prompt',
          platform: 'opencode',
          model: 'opencode-go/deepseek-v4.1-flash',
          tools: JSON.stringify(['Read']),
          capabilities: '[]',
        },
      })
      try {
        const res = await teamConfigPost(new Request('http://localhost/api/team/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'import_bundle',
            bundle: {
              version: 1,
              agents: [{
                name,
                expertise: 'new',
                systemPrompt: 'new prompt',
                platform: 'claude-code',
                tools: ['Read', 'Write'],
                capabilities: ['TS'],
              }],
            },
          }),
        }))
        expect(res.status).toBe(200)
        const refreshed = await prisma.agent.findUnique({ where: { id: created.id } })
        expect(refreshed?.platform).toBe('opencode')
        expect(refreshed?.systemPrompt).toBe('new prompt')
      } finally {
        await prisma.agent.deleteMany({ where: { id: created.id } }).catch(() => {})
      }
    })
  })

  describe('P2-3 & P2-5: Webhook Feishu/DingTalk 200 error detection, redirect:error, and Provider PUT P2002 -> 409', () => {
    let tempDir: string

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'agenthub-p2-'))
    })

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true })
      vi.restoreAllMocks()
    })

    it('dispatchWebhook sends redirect:error and rejects Feishu/DingTalk HTTP 200 error codes', async () => {
      let seenInit: RequestInit | undefined
      const feishuFailFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        seenInit = init
        return new Response(JSON.stringify({ code: 19021, msg: 'sign match fail' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as unknown as typeof fetch

      const res = await dispatchWebhook(
        { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-id', format: 'feishu', secret: '' },
        { event: 'test', sessionId: 's1', sessionTitle: 't', summary: 'hi' },
        feishuFailFetch,
      )
      expect(seenInit?.redirect).toBe('error')
      expect(res.ok).toBe(false)
      expect(res.error).toContain('19021')

      const dingFailFetch = vi.fn(async () => new Response(JSON.stringify({ errcode: 310000, errmsg: 'keywords not in content' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch
      const dingRes = await dispatchWebhook(
        { url: 'https://oapi.dingtalk.com/robot/send?access_token=abc', format: 'dingtalk', secret: '' },
        { event: 'test', sessionId: 's1', sessionTitle: 't', summary: 'hi' },
        dingFailFetch,
      )
      expect(dingRes.ok).toBe(false)
      expect(dingRes.error).toContain('310000')
    })

    it('PUT /api/providers/db/[id] maps duplicate name P2002 to 409 instead of 500', async () => {
      const suffix = Date.now().toString(36)
      const p1 = await prisma.provider.create({
        data: { name: `dup-prov-1-${suffix}`, baseUrl: 'https://a.example', apiKey: 'k1', model: 'm1', category: 'custom' },
      })
      const p2 = await prisma.provider.create({
        data: { name: `dup-prov-2-${suffix}`, baseUrl: 'https://b.example', apiKey: 'k2', model: 'm2', category: 'custom' },
      })
      try {
        const res = await putDbProvider(
          new Request(`http://localhost/api/providers/db/${p2.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: p1.name }),
          }),
          { params: Promise.resolve({ id: p2.id }) },
        )
        expect(res.status).toBe(409)
        expect((await res.json()).error).toBe('DUPLICATE_NAME')
      } finally {
        await prisma.provider.deleteMany({ where: { id: { in: [p1.id, p2.id] } } }).catch(() => {})
      }
    })

    it('P2-5a: PUT /api/agents/[id] supports explicit clearBaseUrl/clearApiKey while empty strings alone keep old credentials', async () => {
      const suffix = Date.now().toString(36)
      const created = await prisma.agent.create({
        data: {
          name: `ClearCred-${suffix}`,
          expertise: 'backend',
          systemPrompt: 'prompt',
          platform: 'claude-code',
          baseUrl: 'https://custom.example',
          apiKey: 'secret-key-val',
          tools: '[]',
          capabilities: '[]',
        },
      })
      try {
        // Plain empty strings must NOT overwrite stored baseUrl / apiKey
        const keepRes = await putAgentById(
          new Request(`http://localhost/api/agents/${created.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ baseUrl: '', apiKey: '' }),
          }),
          { params: Promise.resolve({ id: created.id }) },
        )
        expect(keepRes.status).toBe(200)
        const kept = await prisma.agent.findUnique({ where: { id: created.id } })
        expect(kept?.baseUrl).toBe('https://custom.example')
        expect(kept?.apiKey).toBe('secret-key-val')

        // Explicit clear flags MUST wipe baseUrl and apiKey
        const clearRes = await putAgentById(
          new Request(`http://localhost/api/agents/${created.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clearBaseUrl: true, clearApiKey: true }),
          }),
          { params: Promise.resolve({ id: created.id }) },
        )
        expect(clearRes.status).toBe(200)
        const cleared = await prisma.agent.findUnique({ where: { id: created.id } })
        expect(cleared?.baseUrl).toBe('')
        expect(cleared?.apiKey).toBe('')

        const dialogSrc = readFileSync(join(ROOT, 'src/components/create-agent-dialog.tsx'), 'utf8')
        expect(dialogSrc).toContain('clearBaseUrl')
        expect(dialogSrc).toContain('clearApiKey')
      } finally {
        await prisma.agent.deleteMany({ where: { id: created.id } }).catch(() => {})
      }
    })

    it('P2-5b: invalidateCliSessionsBatch rolls back all tasks atomically when any CAS check fails in SQLite', async () => {
      const suffix = Date.now().toString(36)
      const agent = await prisma.agent.create({
        data: {
          name: `AtomicRollbackAgent-${suffix}`,
          expertise: 'fullstack',
          systemPrompt: 'p',
          platform: 'opencode',
          tools: '[]',
          capabilities: '[]',
        },
      })
      const session = await prisma.session.create({
        data: { title: `AtomicRollback-${suffix}`, type: 'group', phase: 'execution' },
      })
      await prisma.sessionMember.create({
        data: { sessionId: session.id, agentId: agent.id, cliSessionId: 'member-cli-1' },
      })
      const t1 = await prisma.task.create({
        data: {
          sessionId: session.id,
          description: 'upstream task 1',
          assignedAgentId: agent.id,
          status: 'completed',
          cliSessionId: 'task-cli-1',
          trace: '[{"event":"orig"}]',
        },
      })
      const t2 = await prisma.task.create({
        data: {
          sessionId: session.id,
          description: 'upstream task 2 (already moved)',
          assignedAgentId: agent.id,
          status: 'in_progress',
          cliSessionId: 'task-cli-2',
          trace: '[{"event":"orig2"}]',
        },
      })
      try {
        // t1 matches expectedFrom='completed', t2 fails expectedFrom='completed' -> entire transaction MUST roll back!
        const failed = await invalidateCliSessionsBatch([
          {
            taskId: t1.id,
            sessionId: session.id,
            agentId: agent.id,
            expectedFrom: 'completed',
            taskData: { status: 'pending', trace: '[{"event":"reset"}]' },
          },
          {
            taskId: t2.id,
            sessionId: session.id,
            agentId: agent.id,
            expectedFrom: 'completed',
            taskData: { status: 'pending', trace: '[{"event":"reset2"}]' },
          },
        ])
        expect(failed.applied).toBe(false)

        const t1AfterFail = await prisma.task.findUnique({ where: { id: t1.id } })
        const memberAfterFail = await prisma.sessionMember.findUnique({
          where: { sessionId_agentId: { sessionId: session.id, agentId: agent.id } },
        })
        expect(t1AfterFail?.status).toBe('completed')
        expect(t1AfterFail?.cliSessionId).toBe('task-cli-1')
        expect(t1AfterFail?.trace).toBe('[{"event":"orig"}]')
        expect(memberAfterFail?.cliSessionId).toBe('member-cli-1')

        // When all expectedFrom conditions match, both tasks and SessionMember clear together
        const ok = await invalidateCliSessionsBatch([
          {
            taskId: t1.id,
            sessionId: session.id,
            agentId: agent.id,
            expectedFrom: 'completed',
            taskData: { status: 'pending' },
          },
          {
            taskId: t2.id,
            sessionId: session.id,
            agentId: agent.id,
            expectedFrom: ['completed', 'in_progress'],
            taskData: { status: 'pending' },
          },
        ])
        expect(ok.applied).toBe(true)
        const [t1AfterOk, t2AfterOk, memberAfterOk] = await Promise.all([
          prisma.task.findUnique({ where: { id: t1.id } }),
          prisma.task.findUnique({ where: { id: t2.id } }),
          prisma.sessionMember.findUnique({
            where: { sessionId_agentId: { sessionId: session.id, agentId: agent.id } },
          }),
        ])
        expect(t1AfterOk?.status).toBe('pending')
        expect(t1AfterOk?.cliSessionId).toBeNull()
        expect(t2AfterOk?.status).toBe('pending')
        expect(t2AfterOk?.cliSessionId).toBeNull()
        expect(memberAfterOk?.cliSessionId).toBeNull()
      } finally {
        await prisma.session.deleteMany({ where: { id: session.id } }).catch(() => {})
        await prisma.agent.deleteMany({ where: { id: agent.id } }).catch(() => {})
      }
    })

    it('P2-5c: warnIfPendingU14Review warns on unaccepted U14 tasks and stays silent once accepted or U14 disabled', async () => {
      const suffix = Date.now().toString(36)
      const session = await prisma.session.create({
        data: { title: `U14Notice-${suffix}`, type: 'group', phase: 'done' },
      })
      const pendingTask = await prisma.task.create({
        data: {
          sessionId: session.id,
          description: 'pending diff task',
          status: 'completed',
          workspacePath: '/tmp/wt-1',
          trace: JSON.stringify([{ ts: '2026-12-27T00:00:00Z', event: 'review', status: 'pending' }]),
        },
      })
      try {
        const events: Array<{ agentId: string; type: string; content: string }> = []
        const warned = await warnIfPendingU14Review(session.id, e => events.push(e))
        expect(warned).toBe(true)
        expect(events).toHaveLength(1)
        expect(events[0].content).toContain('1 个已完成任务待在右侧栏 Accept')

        // Disabled via escape hatch -> silent
        vi.stubEnv('AGENTHUB_U14_ISOLATION', 'off')
        const eventsOff: Array<{ agentId: string; type: string; content: string }> = []
        expect(await warnIfPendingU14Review(session.id, e => eventsOff.push(e))).toBe(false)
        expect(eventsOff).toHaveLength(0)
        vi.unstubAllEnvs()

        // Once accepted -> silent
        await prisma.task.update({
          where: { id: pendingTask.id },
          data: {
            trace: JSON.stringify([{ ts: '2026-12-27T00:00:00Z', event: 'review', status: 'accepted' }]),
          },
        })
        const eventsAcc: Array<{ agentId: string; type: string; content: string }> = []
        expect(await warnIfPendingU14Review(session.id, e => eventsAcc.push(e))).toBe(false)
        expect(eventsAcc).toHaveLength(0)

        // Wired into both handleDirectAgentChat and delegateToAgent
        expect(readFileSync(join(ROOT, 'src/lib/services/chat-router.ts'), 'utf8')).toContain('warnIfPendingU14Review')
        expect(readFileSync(join(ROOT, 'src/lib/services/review.ts'), 'utf8')).toContain('warnIfPendingU14Review')
      } finally {
        await prisma.session.deleteMany({ where: { id: session.id } }).catch(() => {})
      }
    })
  })
})
