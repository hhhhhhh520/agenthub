import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { resolveAlignmentWorkDir } from '@/lib/services/alignment/work-dir'
import { isNonRegenerableMessage, resolveRegenerateInput } from '@/lib/message-regenerate'
import { evaluateSessionReviewReadiness } from '@/lib/review-readiness'
import { processRegistry } from '@/lib/adapter/process-registry'

const readRepoFile = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')

describe('P0-1: quick-start session creation contract', () => {
  it('chat page uses valid group type instead of invalid orchestrator type, and useSessions checks res.ok', () => {
    const chatPage = readRepoFile('src/app/chat/page.tsx')
    const useSessions = readRepoFile('src/lib/hooks/use-sessions.ts')

    expect(chatPage).not.toContain("create('与 Orchestrator 对话', 'orchestrator')")
    expect(chatPage).toContain("create('与 Orchestrator 对话', 'group', undefined, undefined, { useDefaultWorkspace: true })")
    expect(useSessions).toContain('if (!res.ok)')
    expect(useSessions).toContain('if (!session?.id)')
  })
})

describe('P0-2: alignment workDir isolation & default project dir creation', () => {
  it('resolveAlignmentWorkDir never falls back to process.cwd() and creates isolated scratch dir when empty', () => {
    const sid = `test-align-workdir-${Date.now()}`
    const dir = resolveAlignmentWorkDir(sid, '')
    try {
      expect(resolve(dir)).not.toBe(resolve(process.cwd()))
      expect(existsSync(dir)).toBe(true)
      expect(dir).toContain('agenthub-scratch')
      expect(resolveAlignmentWorkDir(sid, '  D:\\projects\\demo  ')).toBe('D:\\projects\\demo')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('alignment handlers no longer contain process.cwd() fallbacks', () => {
    for (const file of [
      'src/lib/services/alignment/pm-confirm.ts',
      'src/lib/services/alignment/architect-plan.ts',
      'src/lib/services/alignment/agent-qa.ts',
    ]) {
      expect(readRepoFile(file)).not.toContain('process.cwd()')
    }
  })

  it('POST /api/sessions with useDefaultWorkspace=true allocates an isolated project directory on disk', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-ws-root-'))
    const prevWsRoot = process.env.AGENTHUB_WORKSPACE_ROOT
    process.env.AGENTHUB_WORKSPACE_ROOT = tempRoot

    const createdPayloads: Array<{ projectDir?: string }> = []
    vi.resetModules()
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          create: vi.fn(async ({ data }: { data: { projectDir?: string } }) => {
            createdPayloads.push(data)
            return { id: 's-auto-dir', ...data }
          }),
        },
        recentDir: { upsert: vi.fn(async () => ({})) },
        agent: { findMany: vi.fn(async () => []) },
        sessionMember: { createMany: vi.fn(async () => ({ count: 0 })) },
      },
    }))

    try {
      const { POST } = await import('@/app/api/sessions/route')
      const req = new Request('http://localhost/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '自动分配目录测试',
          type: 'group',
          projectDir: '',
          useDefaultWorkspace: true,
        }),
      })
      const res = await POST(req)
      expect(res.status).toBe(200)
      const body = await res.json() as { projectDir: string }
      expect(body.projectDir).toBeTruthy()
      expect(resolve(body.projectDir).startsWith(resolve(join(tempRoot, 'projects')))).toBe(true)
      expect(existsSync(body.projectDir)).toBe(true)
      expect(createdPayloads[0]?.projectDir).toBe(body.projectDir)
    } finally {
      vi.doUnmock('@/lib/db')
      vi.resetModules()
      if (prevWsRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
      else process.env.AGENTHUB_WORKSPACE_ROOT = prevWsRoot
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('P0-3: regenerate input resolution and state-machine message guard', () => {
  it('blocks plan and task-bound messages from in-place chat regeneration', () => {
    expect(isNonRegenerableMessage({ rawContent: '普通回复', taskId: null })).toBe(false)
    expect(isNonRegenerableMessage({ rawContent: '任务交付摘要', taskId: 'task-1' })).toBe(true)
    expect(isNonRegenerableMessage({ rawContent: '架构说明\n计划编号：plan-0123456789abcdef\n...', taskId: null })).toBe(true)
    expect(isNonRegenerableMessage({ rawContent: '[系统验证任务] 验证以下产出', taskId: null })).toBe(true)
  })

  it('resolves nearest preceding user prompt and prior context instead of echoing agent output', () => {
    const history = [
      { id: 'm1', role: 'user', rawContent: '先聊聊架构思路' },
      { id: 'm2', role: 'agent', agentId: '架构师', rawContent: '好的，建议分层设计' },
      { id: 'm3', role: 'user', rawContent: '帮我列出 REST 接口清单' },
      { id: 'm4', role: 'agent', agentId: '后端工程师', rawContent: '上次生成得很差的回答' },
    ]
    const resolved = resolveRegenerateInput(history[3], history)
    expect(resolved.prompt).toBe('帮我列出 REST 接口清单')
    expect(resolved.sourceMessageId).toBe('m3')
    expect(resolved.context).toContain('先聊聊架构思路')
    expect(resolved.context).toContain('建议分层设计')
    expect(resolved.context).not.toContain('上次生成得很差的回答')
  })

  it('falls back cleanly when history has no preceding user message', () => {
    const orig = { id: 'm1', role: 'agent', rawContent: '孤立消息' }
    const resolved = resolveRegenerateInput(orig, [])
    expect(resolved.prompt).toBe('孤立消息')
    expect(resolved.context).toBe('')
  })
})

describe('P1-4 & P1-5: live pendingPermissions lookup in ProcessRegistry', () => {
  const keyA = `acp:test-perm-hydrate-a-${Date.now()}`
  const keyB = `acp:test-perm-hydrate-b-${Date.now()}`
  let childA: ChildProcess
  let childB: ChildProcess

  beforeEach(() => {
    childA = Object.assign(new EventEmitter(), { pid: 999901, killed: false }) as unknown as ChildProcess
    childB = Object.assign(new EventEmitter(), { pid: 999902, killed: false }) as unknown as ChildProcess
  })

  afterEach(() => {
    processRegistry.unregisterExternal(keyA, childA)
    processRegistry.unregisterExternal(keyB, childB)
  })

  it('tracks live pending permissions per owner session and removes them once cleared or unregistered', () => {
    processRegistry.registerExternal(keyA, childA, { workDir: tmpdir(), chatSessionId: 'ses-A' })
    processRegistry.registerExternal(keyB, childB, { workDir: tmpdir(), chatSessionId: 'ses-B' })

    processRegistry.registerExternalPermissionRequest('req-a1', keyA, {
      agentId: '前端工程师',
      toolName: 'Write',
      toolInput: { file_path: 'src/App.tsx' },
    })
    processRegistry.registerExternalPermissionRequest('req-b1', keyB, {
      agentId: '后端工程师',
      toolName: 'Bash',
      toolInput: { command: 'pytest -q' },
    })

    const listA = processRegistry.getPendingPermissionsByOwnerSession('ses-A')
    expect(listA).toHaveLength(1)
    expect(listA[0]).toMatchObject({
      requestId: 'req-a1',
      agentId: '前端工程师',
      toolName: 'Write',
      toolInput: { file_path: 'src/App.tsx' },
      ownerSessionId: 'ses-A',
    })

    processRegistry.clearExternalPermissionRequest('req-a1')
    expect(processRegistry.getPendingPermissionsByOwnerSession('ses-A')).toEqual([])

    // Session B still retains its own pending permission until unregistered
    expect(processRegistry.getPendingPermissionsByOwnerSession('ses-B')).toHaveLength(1)
    processRegistry.unregisterExternal(keyB, childB)
    expect(processRegistry.getPendingPermissionsByOwnerSession('ses-B')).toEqual([])
  })
})

describe('P1-6: premature Accept / Accept-All readiness guard', () => {
  it('marks session ready when done with passing verify-* task', () => {
    const res = evaluateSessionReviewReadiness({
      phase: 'done',
      tasks: [
        { id: 't1', status: 'completed', result: 'ok' },
        { id: 'verify-1', status: 'completed', result: '检查全部通过\nVERIFY_RESULT: PASS' },
      ],
    })
    expect(res.isReadyToAccept).toBe(true)
    expect(res.verificationPassed).toBe(true)
    expect(res.warningMessage).toBeNull()
  })

  it('warns during execution when verify-* has not yet passed', () => {
    const res = evaluateSessionReviewReadiness({
      phase: 'execution',
      tasks: [
        { id: 't1', status: 'completed', result: 'ok' },
        { id: 't2', status: 'in_progress', result: null },
        { id: 'verify-1', status: 'pending', result: null },
      ],
    })
    expect(res.isReadyToAccept).toBe(false)
    expect(res.hasVerifyTask).toBe(true)
    expect(res.verificationPassed).toBe(false)
    expect(res.unfinishedTaskCount).toBe(2)
    expect(res.warningMessage).toContain('verify-*')
    expect(res.warningMessage).toContain('无法自动回退')
  })

  it('warns when verify-* ended with FAIL even if phase drifted', () => {
    const res = evaluateSessionReviewReadiness({
      phase: 'done',
      tasks: [
        { id: 't1', status: 'completed', result: 'ok' },
        { id: 'verify-1', status: 'completed', result: '发现字段不匹配\nVERIFY_RESULT: FAIL' },
      ],
    })
    expect(res.isReadyToAccept).toBe(false)
    expect(res.verificationPassed).toBe(false)
  })

  it('marks non-code session (no verify-* task) ready when done and all completed', () => {
    const res = evaluateSessionReviewReadiness({
      phase: 'done',
      tasks: [{ id: 'doc-1', status: 'completed', result: 'done' }],
    })
    expect(res.isReadyToAccept).toBe(true)
    expect(res.hasVerifyTask).toBe(false)
    expect(res.verificationPassed).toBeNull()
  })
})
