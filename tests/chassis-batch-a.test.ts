import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { isSensitivePath, pickSensitive } from '@/lib/services/sensitive-paths'
import { buildMCPConfig, pickWindowsExecutable, toAcpMcpServers } from '@/lib/mcp-config'
import { compilePlan } from '@/lib/services/plan-compiler'
import { runContractAcceptanceCommand } from '@/lib/services/task-proof'
import { AcpAdapter } from '@/lib/adapter/acp-adapter'
import { AcpChildExitError } from '@/lib/adapter/acp-support'
import { buildOpenCodeGrants } from '@/lib/adapter/opencode-permissions'
import { buildOpenCodeAcpConfig } from '@/lib/adapter/acp-agents'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Chassis Batch A — P0-2 AcpAdapter spawn ENOENT handling', () => {
  it('converts spawn ENOENT into AcpChildExitError instead of crashing process with unhandled error', async () => {
    const workDir = makeTempDir('agenthub-p02-')
    vi.stubEnv('AGENTHUB_OPENCODE_PATH', join(workDir, 'nonexistent-binary-12345.exe'))
    const adapter = new AcpAdapter()
    // Bypass buildAcpLaunchSpec existsSync check via a temporary test hook pointing to missing executable
    vi.stubEnv('AGENTHUB_ACP_TEST_AGENT', '')
    const spy = vi.spyOn(await import('@/lib/adapter/acp-agents'), 'buildAcpLaunchSpec').mockReturnValue({
      platform: 'opencode',
      command: join(workDir, 'definitely-missing-executable-xyz'),
      args: [],
      env: {},
      preferredSystemPromptDelivery: 'user',
    })
    try {
      await expect(adapter.connect({
        platform: 'opencode',
        workDir,
        chatSessionId: 'p02-enoent-session',
        agentId: 'agent-p02',
      })).rejects.toBeInstanceOf(AcpChildExitError)
    } finally {
      spy.mockRestore()
      await adapter.close()
    }
  })
})

describe('Chassis Batch A — P0-3 Windows MCP Server & where.exe executable priority', () => {
  it('pickWindowsExecutable prefers .exe > .cmd > .bat over extensionless Unix shims', () => {
    expect(pickWindowsExecutable([
      'C:\\Program Files\\nodejs\\npx',
      'C:\\Program Files\\nodejs\\npx.cmd',
    ])).toBe('C:\\Program Files\\nodejs\\npx.cmd')

    expect(pickWindowsExecutable([
      'C:\\tools\\claude',
      'C:\\tools\\claude.cmd',
      'C:\\tools\\claude.exe',
    ])).toBe('C:\\tools\\claude.exe')

    expect(pickWindowsExecutable(['C:\\tools\\only-shim'])).toBe('C:\\tools\\only-shim')
    expect(pickWindowsExecutable([])).toBeNull()
  })

  it.skipIf(process.platform !== 'win32')('toAcpMcpServers still wraps absolute .cmd paths with cmd.exe on Windows', () => {
    const servers = toAcpMcpServers(JSON.stringify({
      mcpServers: {
        custom: { command: 'C:\\tools\\my-mcp.cmd', args: ['--flag'] },
      },
    }))
    expect(servers).toHaveLength(1)
    const server = servers[0] as { command: string; args: string[] }
    expect(server.command.toLowerCase()).toContain('cmd.exe')
    expect(server.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
  })

  it('buildMCPConfig uses node + bundled tsx/dist/cli.mjs directly (no npx)', () => {
    const parsed = JSON.parse(buildMCPConfig('s-p03', '后端工程师', 'D:\\work'))
    const server = parsed.mcpServers.agenthub
    expect(server.command).toBe(process.execPath)
    expect(server.args[0]).toBe(resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'))
    expect(server.args[1]).toBe(resolve(process.cwd(), 'src/mcp-server/index.ts'))
  })
})

describe('Chassis Batch A — P0-4 Windows acceptance command quoting & %VAR% safety', () => {
  it.skipIf(process.platform !== 'win32')('preserves spaces, quotes, and literal %USERNAME% via direct JS shim resolution', async () => {
    const wt = makeTempDir('agenthub-p04-')
    const binDir = join(wt, 'node_modules', '.bin')
    const pkgDir = join(wt, 'node_modules', 'echo-tool')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'cli.mjs'),
      'console.log(JSON.stringify(process.argv.slice(2)))\n',
      'utf8',
    )
    writeFileSync(
      join(binDir, 'vitest.cmd'),
      '@ECHO off\r\n"%dp0%\\..\\echo-tool\\cli.mjs" %*\r\n',
      'utf8',
    )

    const res = await runContractAcceptanceCommand(
      {
        cwd: '.',
        command: 'vitest',
        args: ['run', '-t', 'login flow "quoted"', '%USERNAME%'],
        timeoutMs: 10_000,
        required: true,
      },
      wt,
    )
    expect(res.exitCode).toBe(0)
    expect(JSON.parse(res.outputSummary)).toEqual(['run', '-t', 'login flow "quoted"', '%USERNAME%'])
  })

  it.skipIf(process.platform !== 'win32')('preserves spaces in fallback .cmd scripts via windowsVerbatimArguments and rejects % expansion', async () => {
    const wt = makeTempDir('agenthub-p04-cmd-')
    const script = join(wt, 'echo-args.cmd')
    writeFileSync(script, '@echo off\r\necho ARG1=%~1 ARG2=%~2\r\n', 'utf8')

    const ok = await runContractAcceptanceCommand(
      {
        cwd: '.',
        command: script,
        args: ['hello world', 'second arg'],
        timeoutMs: 10_000,
        required: true,
      },
      wt,
    )
    expect(ok.exitCode).toBe(0)
    expect(ok.outputSummary).toContain('ARG1=hello world')
    expect(ok.outputSummary).toContain('ARG2=second arg')

    const blocked = await runContractAcceptanceCommand(
      {
        cwd: '.',
        command: script,
        args: ['%USERNAME%'],
        timeoutMs: 10_000,
        required: true,
      },
      wt,
    )
    expect(blocked.exitCode).toBe(-1)
    expect(blocked.outputSummary).toContain('%')
  })

  it('plan-compiler rejects shell metacharacters inside object-form { command, args }', () => {
    const agents = [
      { id: 'be', name: '后端工程师', expertise: 'Python', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Bash']) },
    ]
    const res = compilePlan({
      requestText: '实现后端模块',
      agents,
      rawPlan: {
        techStack: 'Python',
        requirements: [{ id: 'r1', summary: '功能', kind: 'backend' }],
        tasks: [{
          id: 1,
          requirementIds: ['r1'],
          description: '实现功能',
          assignedAgent: '后端工程师',
          dependencies: [],
          declared_files: ['app/main.py', 'tests/test_main.py'],
          acceptance_commands: [
            { cwd: '.', command: 'pytest', args: ['-q', '&& whoami'], timeoutMs: 30_000, required: true },
          ],
        }],
      },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors.some(e => e.code === 'UNSAFE_ACCEPTANCE_COMMAND')).toBe(true)
    }
  })
})

describe('Chassis Batch A — P0-5 subdirectory & case-insensitive sensitive path guard', () => {
  it('blocks subdirectory config/lockfiles and mixed-case variants', () => {
    const sensitive = [
      'frontend/package.json',
      'frontend/package-lock.json',
      'frontend/vite.config.ts',
      'frontend/vitest.config.mts',
      'frontend/tsconfig.json',
      'frontend/tsconfig.app.json',
      'apps/web/next.config.mjs',
      'backend/prisma/schema.prisma',
      'frontend/node_modules/react/index.js',
      'sub/.git/HEAD',
      'sub/.next/cache/x',
      'Package.json',
      'FRONTEND/VITE.CONFIG.TS',
      'Frontend\\Package.JSON',
    ]
    for (const p of sensitive) {
      expect(isSensitivePath(p), p).toBe(true)
    }
    expect(pickSensitive([...sensitive, 'frontend/src/App.tsx', 'frontend/src/config.json'])).toEqual(sensitive)
  })
})

describe('Chassis Batch A — P0-6 permission & allowedScopes guardrails', () => {
  it('denies mutating tools in OpenCode when permissionMode is undefined (headless/discussion)', () => {
    const grants = buildOpenCodeGrants(undefined, undefined)
    expect(grants.permission.edit).toBe('deny')
    expect(grants.permission.bash).toBe('deny')
    expect(grants.permission.execute).toBe('deny')
    expect(grants.permission.read).toBe('allow')

    const acpCfg = buildOpenCodeAcpConfig({ systemPrompt: 'discussion role' })
    const perm = acpCfg.config.permission as Record<string, unknown>
    expect(perm).toBeDefined()
    expect(perm.edit).toBe('deny')
    expect(perm.bash).toBe('deny')
  })

  it('rejects empty declared_files + allowed_scopes assigned to a read-only agent or missing acceptance/contract', () => {
    const agents = [
      { id: 'pm', name: '产品经理', expertise: 'PRD', platform: 'opencode', tools: JSON.stringify(['Read', 'Glob', 'Grep']) },
      { id: 'fe', name: '前端工程师', expertise: 'React', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
      { id: 'be', name: '后端工程师', expertise: 'FastAPI', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
    ]
    const roRes = compilePlan({
      requestText: '实现前端组件',
      agents,
      rawPlan: {
        techStack: 'React + TypeScript',
        requirements: [{ id: 'r1', summary: '前端', kind: 'frontend' }],
        tasks: [{
          id: 1,
          requirementIds: ['r1'],
          description: '用目录范围绕过只读检查',
          assignedAgent: '产品经理',
          dependencies: [],
          declared_files: [],
          allowed_scopes: ['frontend/src/**'],
        }],
      },
    })
    expect(roRes.ok).toBe(false)
    if (!roRes.ok) {
      expect(roRes.errors.some(e => e.code === 'CAPABILITY_MISMATCH')).toBe(true)
      expect(roRes.errors.some(e => e.code === 'MISSING_ACCEPTANCE_COMMAND')).toBe(true)
    }

    const crossStack = compilePlan({
      requestText: '实现全栈应用',
      agents,
      rawPlan: {
        techStack: 'Python FastAPI + React TypeScript',
        requirements: [
          { id: 'r-be', summary: '后端', kind: 'backend' },
          { id: 'r-fe', summary: '前端', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['r-be'],
            description: '后端',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: [],
            allowed_scopes: ['backend/**'],
            tests: 'not-required',
            testsReason: 'test',
          },
          {
            id: 2,
            requirementIds: ['r-fe'],
            description: '前端',
            assignedAgent: '前端工程师',
            dependencies: [],
            declared_files: [],
            allowed_scopes: ['frontend/**'],
            tests: 'not-required',
            testsReason: 'test',
          },
        ],
      },
    })
    expect(crossStack.ok).toBe(false)
    if (!crossStack.ok) {
      expect(crossStack.errors.some(e => e.code === 'MISSING_CROSS_STACK_CONTRACT')).toBe(true)
    }
  })
})

describe('Chassis Batch A — P0-12 SSE cancel cleanup & reviewResult sessionId/retryResult', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('cancelling /events stream via reader.cancel() stops DB polling without needing request.signal abort', async () => {
    vi.resetModules()
    const findMany = vi.fn().mockResolvedValue([])
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: { findUnique: vi.fn().mockResolvedValue({ id: 's-cancel-poll' }) },
        agentProcessEvent: { findMany },
      },
    }))
    const { GET } = await import('@/app/api/sessions/[id]/events/route')
    const req = new Request('http://localhost/api/sessions/s-cancel-poll/events?pollMs=50')
    const res = await GET(req, { params: Promise.resolve({ id: 's-cancel-poll' }) })
    const reader = res.body!.getReader()
    await new Promise(r => setTimeout(r, 90))
    await reader.cancel()
    const callsAfterCancel = findMany.mock.calls.length
    await new Promise(r => setTimeout(r, 180))
    expect(findMany.mock.calls.length).toBe(callsAfterCancel)
  })

  it('delegateToAgent forwards tools without redundant reviewResult, while reviewResult still enforces sessionId & TIMEOUT.MONITORING', async () => {
    vi.resetModules()
    const executeSingleAgent = vi.fn()
      // 1. delegateToAgent single execution (no secondary 500-char reviewResult)
      .mockResolvedValueOnce({ result: 'design-ok', sessionId: 'acp:v1:opencode:h:s1' })
      // 2. direct reviewResult call: review of v1 -> needs correction
      .mockResolvedValueOnce({ result: JSON.stringify({ needsCorrection: true, correctionNote: '补充边界处理', quality: 'poor' }) })
      // 3. agent retry -> improved v2
      .mockResolvedValueOnce({ result: 'improved-v2' })
      // 4. review of v2 -> good
      .mockResolvedValueOnce({ result: JSON.stringify({ needsCorrection: false, quality: 'good' }) })

    const sessionMemberUpdate = vi.fn().mockResolvedValue({})
    vi.doMock('@/lib/orchestrator', () => ({
      executeSingleAgent,
      runDiscussion: vi.fn(),
      getOrchestratorAgent: vi.fn().mockResolvedValue({ id: 'orch-1', platform: 'opencode', model: 'm', baseUrl: '', apiKey: '' }),
    }))
    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: { findUnique: vi.fn().mockResolvedValue({ id: 's-rev', projectDir: 'D:\\proj', permissionMode: 'default' }) },
        sessionMember: { findUnique: vi.fn().mockResolvedValue(null), update: sessionMemberUpdate },
        message: { create: vi.fn().mockResolvedValue({ id: 'm-1' }) },
      },
    }))
    const { delegateToAgent, reviewResult } = await import('@/lib/services/review')
    const { TIMEOUT } = await import('@/lib/orchestrator/timeout')
    const events: Array<{ type: string; content: string; data?: Record<string, unknown> }> = []
    const sendEvent = (e: { agentId: string; type: string; content: string; data?: Record<string, unknown> }) => { events.push(e) }

    await delegateToAgent(
      '架构师',
      '审查设计',
      's-rev',
      [{ id: 'a1', name: '架构师', systemPrompt: 'sp', platform: 'opencode', expertise: 'arch', model: 'm', baseUrl: '', apiKey: '', tools: '["Read","Glob"]' }],
      sendEvent,
    )

    // Initial call forwards agent.tools (P0-6) and does NOT run a redundant second review call
    expect(executeSingleAgent).toHaveBeenCalledTimes(1)
    expect(executeSingleAgent.mock.calls[0][0].tools).toBe('["Read","Glob"]')
    expect(sessionMemberUpdate).toHaveBeenCalledWith({
      where: { sessionId_agentId: { sessionId: 's-rev', agentId: 'a1' } },
      data: { cliSessionId: 'acp:v1:opencode:h:s1' },
    })
    const doneEv = events.find(e => e.type === 'done')
    expect(doneEv?.content).toBe('design-ok')

    // Standalone reviewResult still passes TIMEOUT.MONITORING, sessionId, and invokes onRetryResult (P0-12)
    let retriedResult = ''
    const verdict = await reviewResult('draft-v1', '审查设计', 's-rev', sendEvent, {
      agent: { id: 'a1', name: '架构师', systemPrompt: 'sp', platform: 'opencode', model: 'm', baseUrl: '', apiKey: '', tools: '["Read","Glob"]' },
      currentRetry: 0,
      chatSessionId: 's-rev',
      projectDir: 'D:\\proj',
      onRetryResult: (r) => { retriedResult = r },
    })
    expect(verdict.quality).toBe('good')
    expect(retriedResult).toBe('improved-v2')
    expect(executeSingleAgent.mock.calls[1][0].timeoutMs).toBe(TIMEOUT.MONITORING)
    expect(executeSingleAgent.mock.calls[1][4]).toBe('s-rev')

    // Direct reviewResult without retryContext still passes sessionId as ownerChatSessionId
    executeSingleAgent.mockResolvedValueOnce({ result: JSON.stringify({ needsCorrection: false, quality: 'good' }) })
    await reviewResult('some text', 'topic', 's-direct', sendEvent)
    const lastCall = executeSingleAgent.mock.calls[executeSingleAgent.mock.calls.length - 1]
    expect(lastCall[4]).toBe('s-direct')
    expect(lastCall[0].timeoutMs).toBe(TIMEOUT.MONITORING)
  })
})
