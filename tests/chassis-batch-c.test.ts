import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'
import { scopeContainsPath } from '@/lib/contracts/file-scopes'
import { extractBlockedReasons, runContractAcceptanceCommand } from '@/lib/services/task-proof'
import { parseBlockedTargets } from '@/lib/execution/verification'
import { validateAgainstSchema } from '@/lib/services/schema-validator'
import { parseArchitectPlanOutput, stripBrokenJsonFences } from '@/lib/services/architect-plan-prompts'
import { compilePlan } from '@/lib/services/plan-compiler'
import { classifyAcceptanceCommand, isTestArtifactForEcosystem } from '@/lib/services/plan-satisfiability'
import { isCreateAgentIntent, resolveExplicitIntentAction } from '@/lib/services/explicit-intent'
import { isCodeTask, isExplicitPlanApproval } from '@/lib/services/alignment/plan-protocol'
import { sanitizeGatewayBody, callDecisionLLM } from '@/lib/orchestrator/decision-llm'
import { withTimeout, TimeoutError } from '@/lib/orchestrator/timeout'
import { enforceFileOverlap, type ScheduledTask } from '@/lib/orchestrator/scheduler'
import { composeDependencyPrefix } from '@/lib/orchestrator/dependency-budget'
import { listDirTree } from '@/lib/list-dir'
import { buildOpenCodeIsolationEnv } from '@/lib/adapter/acp-agents'
import { assertSafeBaseUrl } from '@/lib/adapter/claude-code-env'
import { AcpAdapter } from '@/lib/adapter/acp-adapter'
import { clearEventLogSession } from '@/lib/services/event-log'
import { getChangedFilesDetailed, getGitSnapshotDetailed } from '@/lib/services/shadow-git'
import { clearSessionCancel, requestSessionCancel, SessionCancelledError } from '@/lib/cancellation'
import { sessionEventBus } from '@/lib/services/session-event-bus'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.doUnmock('@/lib/db')
  vi.doUnmock('@/lib/services/cli-session')
  vi.doUnmock('@/lib/session-lock')
  vi.doUnmock('@/lib/adapter/process-registry')
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    } catch { /* best effort on slow Windows handle release */ }
  }
})

describe('Chassis Batch C — P1-1 Balanced JSON extraction for nested bare objects', () => {
  it('extracts blocked_reason, blocked_targets, and outputSchema from bare nested JSON objects', () => {
    const nestedReply = '任务因上游缺字段阻塞：\n{"blocked_reason":"缺少 /api/v1/phones 的 price 字段","blocked_targets":[{"taskId":"be-1","files":["app/main.py"],"reason":"missing price"}],"meta":{"nested":{"ok":true}}}'
    expect(extractBlockedReasons(nestedReply)).toEqual(['缺少 /api/v1/phones 的 price 字段'])
    expect(parseBlockedTargets(nestedReply)).toEqual([
      { taskId: 'be-1', files: ['app/main.py'], reason: 'missing price' },
    ])

    const schema = JSON.stringify(['blocked_reason:string', 'meta:object'])
    const res = validateAgainstSchema(nestedReply, schema)
    expect(res.valid).toBe(true)
    expect(res.status).toBe('ok')
  })
})

describe('Chassis Batch C — P1-2 & P1-3 Timeout process-tree termination & monotonic AcpAdapter disposal', () => {
  it('P1-2: runContractAcceptanceCommand settles promptly on timeout even if grandchild inherits stdio', async () => {
    const dir = makeTemp('agenthub-c-p12-')
    const res = await runContractAcceptanceCommand(
      {
        cwd: '.',
        command: process.execPath,
        args: ['-e', 'const { spawn } = require("child_process"); spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "inherit" }); setTimeout(()=>{}, 30000);'],
        timeoutMs: 400,
        required: true,
      },
      dir,
    )
    expect(res.timedOut).toBe(true)
    expect(res.exitCode).toBeNull()
  }, 15_000)

  it('P1-3: AcpAdapter disposal is monotonic once close() is called', async () => {
    const adapter = new AcpAdapter()
    await adapter.close()
    await expect(
      adapter.connect({ platform: 'opencode', workDir: tmpdir() }),
    ).rejects.toThrow(/disposed/i)
  })
})

describe('Chassis Batch C — P1-4 globalThis singletons & /events?live=1 terminal replay', () => {
  it('shares session-lock and cancellation state across vi.resetModules()', async () => {
    vi.resetModules()
    const lockA = await import('@/lib/session-lock')
    const cancelA = await import('@/lib/cancellation')
    const release = await lockA.acquireSessionLock('s-global-1')
    cancelA.requestSessionCancel('s-global-1')
    try {
      vi.resetModules()
      const lockB = await import('@/lib/session-lock')
      const cancelB = await import('@/lib/cancellation')
      expect(lockB.isSessionLocked('s-global-1')).toBe(true)
      expect(cancelB.isSessionCancelled('s-global-1')).toBe(true)
    } finally {
      clearSessionCancel('s-global-1')
      release()
    }
  })

  it('replays a recent terminal done frame on GET /api/sessions/[id]/events?live=1 when runner just finished', async () => {
    vi.resetModules()
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: { findUnique: async () => ({ id: 's-live-replay' }) },
        agentProcessEvent: { findMany: async () => [] },
      },
    }))
    sessionEventBus.clearRecentTerminal('s-live-replay')
    sessionEventBus.publish('s-live-replay', {
      agentId: 'orchestrator',
      type: 'done',
      content: 'all finished',
    })

    const { GET } = await import('@/app/api/sessions/[id]/events/route')
    const ac = new AbortController()
    const res = await GET(
      new Request('http://localhost/api/sessions/s-live-replay/events?live=1', { signal: ac.signal }),
      { params: Promise.resolve({ id: 's-live-replay' }) },
    )
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    ac.abort()
    await reader.cancel().catch(() => {})
    const text = new TextDecoder().decode(value)
    expect(text).toContain('"type":"done"')
    expect(text).toContain('all finished')
    sessionEventBus.clearRecentTerminal('s-live-replay')
  })
})

describe('Chassis Batch C — P1-5 Windows env dedup & shadow-git Chinese path / broken HEAD recovery', () => {
  it('deduplicates case-colliding override keys when caseInsensitive=true', () => {
    const env = buildSanitizedChildEnv(
      { TEMP: 'C:\\new-temp', NODE_ENV: undefined },
      { Temp: 'C:\\old-temp', PATH: 'C:\\bin', NODE_ENV: 'production' },
      true,
    )
    expect(env.TEMP).toBe('C:\\new-temp')
    expect('Temp' in env).toBe(false)
    expect('NODE_ENV' in env).toBe(false)
    expect(env.PATH).toBe('C:\\bin')
  })

  it('shadow-git handles Chinese filenames without octal escaping and recovers from bare HEAD without commits', () => {
    const projectDir = makeTemp('agenthub-c-shadow-')
    writeFileSync(join(projectDir, '说明文档.md'), 'init\n', 'utf8')

    // Simulate a half-initialized bare shadow repo: HEAD exists, but no commit/ref exists yet!
    const shadowDir = join(projectDir, '.agenthub', 'shadow-git', 's-zh')
    mkdirSync(shadowDir, { recursive: true })
    execFileSync('git', ['init', '--bare', shadowDir], { stdio: 'ignore', windowsHide: true })

    const snap1 = getGitSnapshotDetailed(projectDir, 's-zh')
    expect(snap1.ok).toBe(true)
    if (!snap1.ok) return

    writeFileSync(join(projectDir, '新功能模块.ts'), 'export const x = 1\n', 'utf8')
    const changed = getChangedFilesDetailed(projectDir, 's-zh', snap1.evidence)
    expect(changed.ok).toBe(true)
    if (!changed.ok) return
    expect(changed.files).toContain('新功能模块.ts')
  }, 15_000)
})

describe('Chassis Batch C — P1-9 CommonMark fences, last <plan_json>, and clean architecture.md fallback', () => {
  it('supports 4-backtick fences, parameterized info strings, ignores non-plan {"tasks":[]} API examples, and picks last <plan_json>', () => {
    const raw = [
      '# 架构设计',
      '```ts title="example.ts"',
      'export const sample = {"tasks": [{"title": "buy milk"}]}',
      '```',
      '````markdown',
      '```json',
      '{"tasks": [{"title": "nested example"}]}',
      '```',
      '````',
      '<plan_json>{"tasks":[{"id":1,"description":"old draft","assignedAgent":"后端工程师","declared_files":["old.py"]}]}</plan_json>',
      '<plan_json>{"techStack":"Python","requirements":[],"tasks":[{"id":1,"description":"final","assignedAgent":"后端工程师","declared_files":["app/main.py"]}]}</plan_json>',
    ].join('\n')

    const parsed = parseArchitectPlanOutput(raw)
    expect(parsed.rawPlan.tasks[0].description).toBe('final')
    expect(parsed.architectureMd).toContain('# 架构设计')
    expect(parsed.architectureMd).toContain('example.ts')
  })

  it('stripBrokenJsonFences removes malformed trailing plan JSON without losing prose', () => {
    const broken = '# 架构说明\n\n服务分层如下。\n\n```json\n{"techStack":"Python","tasks":[{"id":1, broken\n```'
    const clean = stripBrokenJsonFences(broken)
    expect(clean).toContain('# 架构说明')
    expect(clean).toContain('服务分层如下。')
    expect(clean).not.toContain('broken')
  })
})

describe('Chassis Batch C — P1-10 Satisfiability scoping, path traversal rejection in scopes & compiler', () => {
  const AGENTS = [
    { id: 'be', name: '后端工程师', expertise: 'Express TypeScript', platform: 'codex', tools: JSON.stringify(['Read', 'Write', 'Bash']) },
    { id: 'fe', name: '前端工程师', expertise: 'React Vite TypeScript', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Bash']) },
  ]

  it('does not force backend/index.html for a TS Express backend in a Vite full-stack project', () => {
    const res = compilePlan({
      requestText: '实现 Express + React 全栈应用',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Backend: Node.js + Express + TypeScript; Frontend: React + Vite + TypeScript',
        requirements: [
          { id: 'req-be', summary: 'Express 后端 API', kind: 'backend' },
          { id: 'req-fe', summary: 'React 前端界面', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-be'],
            description: '实现 Express 后端并构建',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['backend/package.json', 'backend/src/index.ts', 'backend/src/index.test.ts'],
            acceptance_commands: [
              { cwd: 'backend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
              { cwd: 'backend', command: 'npm', args: ['t'], timeoutMs: 60_000, required: true },
            ],
          },
          {
            id: 2,
            requirementIds: ['req-fe'],
            description: '实现 Vite React 前端并构建',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['frontend/package.json', 'frontend/index.html', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx'],
            acceptance_commands: [
              { cwd: 'frontend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })
    expect(res.ok, JSON.stringify(!res.ok ? res.errors : [])).toBe(true)
  })

  it('classifies uv run pytest, npm t, npm --prefix, *_test.py, and rejects conftest.py as sole test', () => {
    expect(classifyAcceptanceCommand({ cwd: '.', command: 'uv', args: ['run', 'pytest', '-q'], timeoutMs: 1000, required: true })).toMatchObject({ isTest: true, testEcosystem: 'python' })
    expect(classifyAcceptanceCommand({ cwd: '.', command: 'npm', args: ['--prefix', 'frontend', 't'], timeoutMs: 1000, required: true })).toMatchObject({ isTest: true, testEcosystem: 'js', prefixDir: 'frontend' })
    expect(isTestArtifactForEcosystem('tests/conftest.py', 'python')).toBe(false)
    expect(isTestArtifactForEcosystem('tests/__init__.py', 'python')).toBe(false)
    expect(isTestArtifactForEcosystem('api_test.py', 'python')).toBe(true)
  })

  it('rejects path traversal in scopeContainsPath and compilePlan declared_files', () => {
    expect(scopeContainsPath('tests/**', 'tests/../src/secret.ts')).toBe(false)
    expect(scopeContainsPath('tests/**', 'tests/./a.ts')).toBe(false)
    const bad = compilePlan({
      requestText: '实现后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Node.js TypeScript',
        requirements: [{ id: 'req-be', summary: 'API', kind: 'backend' }],
        tasks: [{
          id: 1,
          requirementIds: ['req-be'],
          description: '写接口',
          assignedAgent: '后端工程师',
          dependencies: [],
          declared_files: ['../outside.ts', 'tests/a.test.ts'],
          acceptance_commands: [{ cwd: '.', command: 'npm', args: ['test'], timeoutMs: 1000, required: true }],
        }],
      },
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.errors.some(e => e.code === 'INVALID_DECLARED_FILE')).toBe(true)
    }
  })
})

describe('Chassis Batch C — P1-11 Explicit intent, approval alignment & isCodeTask', () => {
  it('blocks RBAC role-management prompts from triggering create-agent and aligns approval phrases', () => {
    expect(isCreateAgentIntent('添加用户角色权限管理')).toBe(false)
    expect(isCreateAgentIntent('新增角色管理菜单和鉴权表')).toBe(false)
    expect(isCreateAgentIntent('帮我创建一个 Agent，负责代码审查')).toBe(true)
    expect(isCreateAgentIntent('帮我创建一个测试 Agent')).toBe(true)

    // Never override execute in idle state (must preserve idleExecuteGate)
    expect(resolveExplicitIntentAction('confirm_execution', {
      state: 'idle', pendingTasks: 2, executeTransitionAllowed: true,
    })).toBeNull()
    // Count recoverable transient-failed tasks in exec state
    expect(resolveExplicitIntentAction('resume_execution', {
      state: 'exec', pendingTasks: 0, recoverableFailedTasks: 1, executeTransitionAllowed: true,
    })).toMatchObject({ action: 'execute' })

    expect(isExplicitPlanApproval('确认执行!')).toBe(true)
    expect(isExplicitPlanApproval('确认无误')).toBe(true)
    expect(isExplicitPlanApproval('确认方案并执行')).toBe(true)
    expect(isExplicitPlanApproval('confirm execution')).toBe(true)

    expect(isCodeTask({ description: '实现 app.ts 的核心路由', declaredFiles: [] })).toBe(true)
  })
})

describe('Chassis Batch C — P1-12 Decision LLM redaction/cancel & withTimeout cleanup ordering', () => {
  it('redacts non-sk API keys and generic Bearer tokens, and cancels immediately when session is cancelled', async () => {
    const cleaned = sanitizeGatewayBody(
      'Invalid key AIzaSySecretKey999 with Authorization: Bearer eyJhbGciOi.payload.sig',
      'AIzaSySecretKey999',
    )
    expect(cleaned).not.toContain('AIzaSySecretKey999')
    expect(cleaned).not.toContain('eyJhbGciOi')
    expect(cleaned).toContain('Bearer ***')

    requestSessionCancel('s-cancel-llm')
    try {
      await expect(
        callDecisionLLM(
          { baseUrl: 'https://example.com', apiKey: 'AIzaSySecretKey999', model: 'fast' },
          'sys',
          'usr',
          's-cancel-llm',
        ),
      ).rejects.toBeInstanceOf(SessionCancelledError)
    } finally {
      clearSessionCancel('s-cancel-llm')
    }
  })

  it('withTimeout awaits onTimeout before returning and invokes iterator.return() on early break', async () => {
    let cleanupDone = false
    const neverEnding: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<string>>(() => {}),
          return: async () => ({ done: true, value: undefined }),
        }
      },
    }
    await expect((async () => {
      for await (const _ of withTimeout(neverEnding, 30, {
        onTimeout: async () => {
          await new Promise(r => setTimeout(r, 40))
          cleanupDone = true
        },
      })) {
        void _
      }
    })()).rejects.toBeInstanceOf(TimeoutError)
    expect(cleanupDone).toBe(true)

    let returnedOnBreak = false
    const multi: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        let i = 0
        return {
          next: async () => ({ done: false, value: ++i }),
          return: async () => {
            returnedOnBreak = true
            return { done: true, value: undefined }
          },
        }
      },
    }
    for await (const v of withTimeout(multi, 5_000)) {
      if (v === 1) break
    }
    expect(returnedOnBreak).toBe(true)
  })
})

describe('Chassis Batch C — P2-1..P2-5 API validation, list-dir, scheduler, budget, isolation, 2B trace cap', () => {
  it('P2-1: permission route rejects invalid behavior before consuming requestId; chat route returns 499 on AbortError', async () => {
    vi.resetModules()
    const respondSpy = vi.fn().mockReturnValue(true)
    vi.doMock('@/lib/db', () => ({
      prisma: { session: { findUnique: async () => ({ id: 's-p21' }) } },
    }))
    vi.doMock('@/lib/adapter/process-registry', () => ({
      processRegistry: { respondPermissionByRequestId: respondSpy },
    }))
    const { POST: permPost } = await import('@/app/api/sessions/[id]/permission/route')
    const badPerm = await permPost(
      new Request('http://localhost/api/sessions/s-p21/permission', {
        method: 'POST',
        body: JSON.stringify({ requestId: 'r1', behavior: 'maybe', agentId: 'a1' }),
        headers: { 'Content-Type': 'application/json' },
      }) as never,
      { params: Promise.resolve({ id: 's-p21' }) },
    )
    expect(badPerm.status).toBe(400)
    expect(respondSpy).not.toHaveBeenCalled()

    vi.resetModules()
    vi.doMock('@/lib/db', () => ({
      prisma: { session: { findUnique: async () => ({ id: 's-p21', type: 'group', phase: 'idle', phaseStep: '' }) } },
    }))
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' })
    vi.doMock('@/lib/session-lock', () => ({
      acquireSessionLock: async () => { throw abortErr },
    }))
    const { POST: chatPost } = await import('@/app/api/sessions/[id]/chat/route')
    const aborted = await chatPost(
      new Request('http://localhost/api/sessions/s-p21/chat', {
        method: 'POST',
        body: JSON.stringify({ message: 'hi' }),
        headers: { 'Content-Type': 'application/json' },
      }),
      { params: Promise.resolve({ id: 's-p21' }) },
    )
    expect(aborted.status).toBe(499)
  })

  it('P2-2: listDirTree skips node_modules/.git and respects maxEntries cap', () => {
    const dir = makeTemp('agenthub-c-listdir-')
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'pkg', 'a.js'), 'x')
    writeFileSync(join(dir, '.git', 'HEAD'), 'x')
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, `f${i}.txt`), 'x')

    const entries = listDirTree(dir, 3)
    expect(entries.some(e => e.includes('node_modules'))).toBe(false)
    expect(entries.some(e => e.includes('.git'))).toBe(false)
    expect(entries[entries.length - 1]).toContain('已截断')
  })

  it('P2-3: enforceFileOverlap normalizes ./ and casing after topological sort; dependency-budget preserves surrogate pairs & compact deps', () => {
    const tasks: ScheduledTask[] = [
      { id: 't2', description: 'second', assignedAgent: 'a', dependencies: ['t1'], declaredFiles: ['./src/App.tsx'], batch: 0 },
      { id: 't1', description: 'first', assignedAgent: 'a', dependencies: [], declaredFiles: ['src\\app.tsx'], batch: 0 },
      { id: 't3', description: 'third', assignedAgent: 'a', dependencies: [], declaredFiles: ['SRC/APP.TSX'], batch: 0 },
    ]
    const sorted = enforceFileOverlap(tasks)
    const t2 = sorted.find(t => t.id === 't2')!
    const t3 = sorted.find(t => t.id === 't3')!
    expect(t2.dependencies).toContain('t1')
    expect(t3.dependencies.length).toBeGreaterThan(0)

    const emojiText = '😀'.repeat(20)
    const budgeted = composeDependencyPrefix(
      [{ name: 'd1', schemaAttr: '', summary: emojiText }],
      180,
    )
    // Must not contain lone high surrogate
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(budgeted.prefix)).toBe(false)

    // Many deps where wrapper overhead exceeds budget still keep at least one compact snippet
    const manyDeps = Array.from({ length: 12 }, (_, i) => ({
      name: `dep-${i}-long-description`,
      schemaAttr: '',
      summary: `Summary payload ${i} `.repeat(10),
    }))
    const compact = composeDependencyPrefix(manyDeps, 400)
    expect(compact.prefix.length).toBeGreaterThan(0)
    expect(compact.prefix).toContain('<dependency')
  })

  it('P2-4: OpenCode isolation strips inherited OPENCODE_CONFIG* vars and Claude baseUrl enforces HTTPS/loopback', () => {
    vi.stubEnv('AGENTHUB_OPENCODE_INHERIT_USER_CONFIG', '')
    const iso = buildOpenCodeIsolationEnv()
    expect('OPENCODE_CONFIG' in iso && iso.OPENCODE_CONFIG === undefined).toBe(true)
    expect('OPENCODE_CONFIG_DIR' in iso && iso.OPENCODE_CONFIG_DIR === undefined).toBe(true)
    expect('OPENCODE_CONFIG_CONTENT' in iso && iso.OPENCODE_CONFIG_CONTENT === undefined).toBe(true)
    const childEnv = buildSanitizedChildEnv(iso, { OPENCODE_CONFIG: '/host/bad.json', PATH: 'x' })
    expect('OPENCODE_CONFIG' in childEnv).toBe(false)

    expect(() => assertSafeBaseUrl('http://evil.example.com/v1')).toThrow(/https/i)
    expect(() => assertSafeBaseUrl('https://api.anthropic.com')).not.toThrow()
    expect(() => assertSafeBaseUrl('http://127.0.0.1:8080')).not.toThrow()
    clearEventLogSession('s-p25-cleanup')
  })

  it('P2-5: 2B blocked rollback honors prior upstream rollbacks in trace even after correctionCount reset to 0', async () => {
    vi.resetModules()
    const wsRoot = makeTemp('agenthub-c-p25-')
    const invalidateSpy = vi.fn()
    vi.doMock('@/lib/services/cli-session', () => ({ invalidateCliSession: invalidateSpy }))
    vi.doMock('@/lib/db', () => ({ prisma: { task: { updateMany: vi.fn() }, message: { create: vi.fn() } } }))
    const { resetUpstreamForBlockedTask } = await import('@/lib/execution/u14/verification-rollback')

    const upstream = {
      id: 'be-1',
      description: 'Backend',
      status: 'completed',
      dependencies: '[]',
      declaredFiles: '["app/main.py"]',
      assignedAgentId: 'a1',
      // Reset to 0 upon completion, but trace already has 2 prior 2B rollbacks
      correctionCount: 0,
      result: 'done',
      workspacePath: null,
      trace: JSON.stringify([
        { ts: 't1', event: 'correction', message: '下游任务 fe-1 因上游缺陷阻塞（定向修复：r1）' },
        { ts: 't2', event: 'correction', message: '下游任务 fe-1 因上游缺陷阻塞（定向修复：r2）' },
      ]),
    }
    const downstream = {
      id: 'fe-1',
      description: 'Frontend',
      status: 'reviewing',
      dependencies: '["be-1"]',
      declaredFiles: '["ui.tsx"]',
      assignedAgentId: 'a2',
      correctionCount: 0,
      result: '{"blocked_reason":"still broken","blocked_targets":[{"taskId":"be-1"}]}',
      workspacePath: null,
      trace: '[]',
    }

    const routed = await resetUpstreamForBlockedTask({
      sessionId: 's-p25',
      workspaceRoot: wsRoot,
      blockedTask: downstream,
      blockedReasons: ['still broken'],
      result: downstream.result,
      maxCorrections: 2,
      tasks: [upstream, downstream],
      allResults: new Map(),
      reviews: new Map(),
      cleanupDeferredTaskIds: new Set(),
      sendEvent: vi.fn(),
    })
    expect(routed).toBe(false)
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
