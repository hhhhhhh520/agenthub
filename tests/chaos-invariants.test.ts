/**
 * Zero-Mock Chaos Matrix & Global Invariants Suite (S1–S12).
 *
 * Exercises REAL isolated Prisma SQLite (private temp `chaos.db` — zero lock
 * contention with parallel Vitest workers), REAL Git repositories, REAL U14
 * worktrees (`copy` & `git-shared`), REAL concurrent-pool / task-review-stage /
 * verification-rollback / workspace-sync / actions / accept-all / reconcile /
 * independent-reviewer / stop / redo / diff routes, driven by the programmable
 * ACP v1 child process (`tests/fixtures/chaos-acp-agent.mjs`).
 *
 * ZERO production modules are mocked. Every scenario finishes with a global
 * invariant sweep verifying no wedged tasks, no leaked settled worktrees, no
 * lingering locks/cancel flags, no activeBatch/operation residue, and 0 active
 * ProcessRegistry entries.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentConfig } from '@/lib/adapter/types'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FAKE_AGENT_PATH = fileURLToPath(new URL('./fixtures/chaos-acp-agent.mjs', import.meta.url))
const PRISMA_CLI_PATH = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url))
const RUN_TAG = `chaos-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function gitRun(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe('Zero-Mock Chaos Matrix & Global Invariants (S1–S12)', () => {
  let rootDir: string
  let wsRoot: string
  let rulesFile: string
  let logFile: string
  let counterFile: string
  const agents: AgentConfig[] = []
  let backendId = ''
  let frontendId = ''
  let testerId = ''

  // Dynamically imported AFTER DATABASE_URL points at the private temp SQLite DB.
  let prisma: typeof import('@/lib/db').prisma
  let handleExecutionU14: typeof import('@/lib/execution/u14-pipeline').handleExecutionU14
  let acceptTask: typeof import('@/lib/u14/actions').acceptTask
  let rejectTask: typeof import('@/lib/u14/actions').rejectTask
  let rollbackTask: typeof import('@/lib/u14/actions').rollbackTask
  let acceptAllTasks: typeof import('@/lib/u14/accept-all').acceptAllTasks
  let previewAcceptAll: typeof import('@/lib/u14/accept-all').previewAcceptAll
  let readMeta: typeof import('@/lib/u14/workspace').readMeta
  let writeMeta: typeof import('@/lib/u14/workspace').writeMeta
  let writeOperation: typeof import('@/lib/u14/workspace').writeOperation
  let getWorkspacePaths: typeof import('@/lib/u14/paths').getWorkspacePaths
  let parseReviewState: typeof import('@/lib/u14/review').parseReviewState
  let reconcileU14Workspaces: typeof import('@/lib/u14/reconcile').reconcileU14Workspaces
  let processRegistry: typeof import('@/lib/adapter/process-registry').processRegistry
  let acquireSessionLock: typeof import('@/lib/session-lock').acquireSessionLock
  let isSessionLocked: typeof import('@/lib/session-lock').isSessionLocked
  let isSessionCancelled: typeof import('@/lib/cancellation').isSessionCancelled
  let appendSteerNote: typeof import('@/lib/contracts/session-steer').appendSteerNote
  let readSteerNotes: typeof import('@/lib/contracts/session-steer').readSteerNotes
  let deriveTaskContractFromTask: typeof import('@/lib/contracts/task-contract').deriveTaskContractFromTask
  let saveTaskContract: typeof import('@/lib/contracts/task-contract').saveTaskContract
  let appendTrace: typeof import('@/lib/contracts/task-trace').appendTrace
  let stopRoutePost: typeof import('@/app/api/sessions/[id]/stop/route').POST
  let reviewRoutePost: typeof import('@/app/api/sessions/[id]/tasks/[taskId]/review/route').POST
  let diffRouteGet: typeof import('@/app/api/sessions/[id]/tasks/[taskId]/diff/route').GET
  let redoRoutePost: typeof import('@/app/api/sessions/[id]/tasks/[taskId]/redo/route').POST

  const createdSessionIds: string[] = []
  const savedEnv: Record<string, string | undefined> = {}
  let prevGlobalPrisma: unknown

  const ENV_KEYS = [
    'DATABASE_URL',
    'AGENTHUB_WORKSPACE_ROOT',
    'AGENTHUB_ACP_TEST_AGENT',
    'AGENTHUB_ACP_IDLE_TIMEOUT_MS',
    'AGENTHUB_AGENT_TASK_TIMEOUT_MS',
    'AGENTHUB_PROJECT_LINT_GATE',
    'AGENTHUB_U14_WORKSPACE_MODE',
    'CHAOS_ACP_RULES_FILE',
    'CHAOS_ACP_LOG_FILE',
    'CHAOS_ACP_COUNTER_FILE',
    'CHAOS_RESULT_DIR',
  ] as const

  function setRules(rules: Record<string, unknown>) {
    writeFileSync(rulesFile, JSON.stringify(rules, null, 2), 'utf8')
    writeFileSync(counterFile, '{}', 'utf8')
  }

  function clearAcpLogs() {
    writeFileSync(logFile, '', 'utf8')
  }

  function readAcpLogs(): Array<Record<string, any>> {
    if (!existsSync(logFile)) return []
    return readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => {
        try { return JSON.parse(line) } catch { return null }
      })
      .filter(Boolean)
  }

  function createSampleRepo(name: string, extraFiles: Record<string, string> = {}): string {
    const dir = join(rootDir, 'repos', name)
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '1.0.0',
      private: true,
      type: 'module',
    }, null, 2), 'utf8')
    writeFileSync(join(dir, 'src', 'shared.ts'), 'export const VERSION = 1\nexport interface Item { id: string; name: string }\n', 'utf8')
    writeFileSync(join(dir, 'src', 'backend.ts'), 'import { VERSION } from "./shared.js"\nexport function getVersion() { return VERSION }\n', 'utf8')
    writeFileSync(join(dir, 'src', 'frontend.ts'), 'export function renderTitle(t: string) { return `<h1>${t}</h1>` }\n', 'utf8')
    writeFileSync(join(dir, 'src', 'legacy.ts'), 'export const LEGACY = true\n', 'utf8')
    for (const [rel, content] of Object.entries(extraFiles)) {
      const abs = join(dir, rel)
      mkdirSync(join(abs, '..'), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
    gitRun(dir, ['init', '-b', 'main'])
    gitRun(dir, ['config', 'user.email', 'chaos@agenthub.local'])
    gitRun(dir, ['config', 'user.name', 'Chaos'])
    gitRun(dir, ['config', 'core.autocrlf', 'false'])
    gitRun(dir, ['add', '.'])
    gitRun(dir, ['commit', '-m', 'init'])
    return dir
  }

  async function createSession(title: string, projectDir: string): Promise<string> {
    const sess = await prisma.session.create({
      data: {
        title: `${RUN_TAG} ${title}`,
        type: 'group',
        projectDir,
        permissionMode: 'auto',
        phase: 'execution',
        members: {
          create: agents.map(a => ({ agentId: a.id, role: 'member' })),
        },
      },
    })
    createdSessionIds.push(sess.id)
    return sess.id
  }

  async function addTask(opts: {
    id: string
    sessionId: string
    description: string
    agentId: string
    dependencies?: string[]
    declaredFiles?: string[]
    acceptanceCommands?: Array<{ cwd: string; command: string; args: string[]; timeoutMs: number; required: boolean }>
    allowNoChange?: boolean
  }) {
    const declared = opts.declaredFiles ?? []
    const deps = opts.dependencies ?? []
    const row = await prisma.task.create({
      data: {
        id: opts.id,
        sessionId: opts.sessionId,
        description: opts.description,
        assignedAgentId: opts.agentId,
        status: 'pending',
        dependencies: JSON.stringify(deps),
        declaredFiles: JSON.stringify(declared),
      },
    })
    const contract = deriveTaskContractFromTask({
      id: row.id,
      description: row.description,
      dependencies: row.dependencies,
      declaredFiles: row.declaredFiles,
      outputSchema: null,
    })
    if (opts.acceptanceCommands) contract.acceptance.commands = opts.acceptanceCommands
    if (opts.allowNoChange !== undefined) contract.acceptance.allowNoChange = opts.allowNoChange
    const saved = saveTaskContract(opts.sessionId, contract, wsRoot)
    const trace = appendTrace(null, {
      event: 'contract',
      message: `v1 sha256:${saved.hash.slice(0, 12)}`,
      contract: { contractId: row.id, hash: saved.hash, version: 1, path: saved.path },
    })
    await prisma.task.update({ where: { id: row.id }, data: { trace } })
    return row
  }

  async function runLockedExecution(sessionId: string, globalDeadline?: number) {
    const release = await acquireSessionLock(sessionId)
    const events: Array<{ agentId: string; type: string; content: string }> = []
    try {
      await handleExecutionU14('execute', sessionId, agents, ev => { events.push(ev) }, undefined, globalDeadline)
    } finally {
      release()
    }
    return events
  }

  async function assertGlobalInvariants(sessionId: string, opts: { allowPendingReviews?: boolean } = {}) {
    const tasks = await prisma.task.findMany({ where: { sessionId } })
    const wedged = tasks.filter(t => t.status === 'in_progress' || t.status === 'reviewing')
    expect(wedged, 'INV-1 no wedged in_progress/reviewing tasks').toEqual([])
    expect(isSessionLocked(sessionId), 'INV-1b session lock cleared').toBe(false)
    expect(isSessionCancelled(sessionId), 'INV-1b cancel flag cleared').toBe(false)

    const paths = getWorkspacePaths(sessionId, wsRoot)
    const meta = readMeta(sessionId, wsRoot)
    expect(meta.activeBatch, 'INV-3 activeBatch null').toBeNull()
    expect(meta.operation, 'INV-3 operation null').toBeNull()

    const leakedSettled = []
    for (const t of tasks) {
      const rev = parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })
      const settled = rev?.status && ['accepted', 'rejected', 'rolled_back', 'not_applicable'].includes(rev.status)
      if (settled) {
        const dirExists = existsSync(join(paths.tasksDir, t.id))
        if (dirExists || t.workspacePath !== null) {
          leakedSettled.push({ id: t.id, status: t.status, reviewStatus: rev.status, dirExists, ws: t.workspacePath })
        }
      }
    }
    expect(leakedSettled, 'INV-2 no leaked worktrees on settled tasks').toEqual([])

    if (!opts.allowPendingReviews && existsSync(paths.tasksDir)) {
      const remaining = readdirSync(paths.tasksDir, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name)
      expect(remaining, 'INV-2b tasksDir empty when all tasks settled').toEqual([])
    }

    const activeCount = processRegistry.getActiveCountForSession?.(sessionId) ?? 0
    expect(activeCount, 'INV-2c 0 lingering ProcessRegistry entries').toBe(0)
  }

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    prevGlobalPrisma = (globalThis as { prisma?: unknown }).prisma

    rootDir = mkdtempSync(join(tmpdir(), 'agenthub-chaos-inv-'))
    wsRoot = join(rootDir, 'workspaces')
    rulesFile = join(rootDir, 'rules.json')
    logFile = join(rootDir, 'acp-log.jsonl')
    counterFile = join(rootDir, 'acp-counters.json')
    mkdirSync(wsRoot, { recursive: true })

    const dbUrl = `file:${join(rootDir, 'chaos.db').replace(/\\/g, '/')}`
    execFileSync(process.execPath, [PRISMA_CLI_PATH, 'db', 'push', '--url', dbUrl], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: dbUrl },
      stdio: 'pipe',
    })

    process.env.DATABASE_URL = dbUrl
    process.env.AGENTHUB_WORKSPACE_ROOT = wsRoot
    process.env.AGENTHUB_ACP_TEST_AGENT = FAKE_AGENT_PATH
    process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = '20000'
    process.env.AGENTHUB_AGENT_TASK_TIMEOUT_MS = '60000'
    process.env.AGENTHUB_PROJECT_LINT_GATE = 'off'
    delete process.env.AGENTHUB_U14_WORKSPACE_MODE
    process.env.CHAOS_ACP_RULES_FILE = rulesFile
    process.env.CHAOS_ACP_LOG_FILE = logFile
    process.env.CHAOS_ACP_COUNTER_FILE = counterFile
    process.env.CHAOS_RESULT_DIR = join(wsRoot, 'proofs')

    delete (globalThis as { prisma?: unknown }).prisma
    vi.resetModules()

    const [
      dbMod,
      pipelineMod,
      actionsMod,
      acceptAllMod,
      workspaceMod,
      pathsMod,
      reviewMod,
      reconcileMod,
      registryMod,
      lockMod,
      cancelMod,
      steerMod,
      contractMod,
      traceMod,
      stopRouteMod,
      reviewRouteMod,
      diffRouteMod,
      redoRouteMod,
    ] = await Promise.all([
      import('@/lib/db'),
      import('@/lib/execution/u14-pipeline'),
      import('@/lib/u14/actions'),
      import('@/lib/u14/accept-all'),
      import('@/lib/u14/workspace'),
      import('@/lib/u14/paths'),
      import('@/lib/u14/review'),
      import('@/lib/u14/reconcile'),
      import('@/lib/adapter/process-registry'),
      import('@/lib/session-lock'),
      import('@/lib/cancellation'),
      import('@/lib/contracts/session-steer'),
      import('@/lib/contracts/task-contract'),
      import('@/lib/contracts/task-trace'),
      import('@/app/api/sessions/[id]/stop/route'),
      import('@/app/api/sessions/[id]/tasks/[taskId]/review/route'),
      import('@/app/api/sessions/[id]/tasks/[taskId]/diff/route'),
      import('@/app/api/sessions/[id]/tasks/[taskId]/redo/route'),
    ])

    prisma = dbMod.prisma
    handleExecutionU14 = pipelineMod.handleExecutionU14
    acceptTask = actionsMod.acceptTask
    rejectTask = actionsMod.rejectTask
    rollbackTask = actionsMod.rollbackTask
    acceptAllTasks = acceptAllMod.acceptAllTasks
    previewAcceptAll = acceptAllMod.previewAcceptAll
    readMeta = workspaceMod.readMeta
    writeMeta = workspaceMod.writeMeta
    writeOperation = workspaceMod.writeOperation
    getWorkspacePaths = pathsMod.getWorkspacePaths
    parseReviewState = reviewMod.parseReviewState
    reconcileU14Workspaces = reconcileMod.reconcileU14Workspaces
    processRegistry = registryMod.processRegistry
    acquireSessionLock = lockMod.acquireSessionLock
    isSessionLocked = lockMod.isSessionLocked
    isSessionCancelled = cancelMod.isSessionCancelled
    appendSteerNote = steerMod.appendSteerNote
    readSteerNotes = steerMod.readSteerNotes
    deriveTaskContractFromTask = contractMod.deriveTaskContractFromTask
    saveTaskContract = contractMod.saveTaskContract
    appendTrace = traceMod.appendTrace
    stopRoutePost = stopRouteMod.POST
    reviewRoutePost = reviewRouteMod.POST
    diffRouteGet = diffRouteMod.GET
    redoRoutePost = redoRouteMod.POST

    const defs = [
      { key: 'backend', name: `${RUN_TAG}-backend`, platform: 'claude-code' as const },
      { key: 'frontend', name: `${RUN_TAG}-frontend`, platform: 'opencode' as const },
      { key: 'tester', name: `${RUN_TAG}-tester`, platform: 'opencode' as const },
    ]
    const tools = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']
    for (const d of defs) {
      const row = await prisma.agent.create({
        data: {
          name: d.name,
          platform: d.platform,
          model: 'fake/chaos',
          systemPrompt: `You are ${d.name}.`,
          tools: JSON.stringify(tools),
          isPreset: false,
          isOrchestrator: false,
          expertise: d.key,
        },
      })
      const cfg: AgentConfig = {
        id: row.id,
        name: row.name,
        platform: d.platform,
        model: 'fake/chaos',
        systemPrompt: row.systemPrompt,
        tools,
        permissionMode: 'auto',
      }
      agents.push(cfg)
      if (d.key === 'backend') backendId = row.id
      if (d.key === 'frontend') frontendId = row.id
      if (d.key === 'tester') testerId = row.id
    }
  }, 30_000)

  afterAll(async () => {
    try { await prisma?.$disconnect() } catch { /* best effort */ }
    await sleep(150)
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    if (prevGlobalPrisma === undefined) delete (globalThis as { prisma?: unknown }).prisma
    else (globalThis as { prisma?: unknown }).prisma = prevGlobalPrisma
    if (rootDir) {
      try {
        rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
      } catch {
        // Windows libsql WAL handle may linger briefly after $disconnect(); temp OS dir cleanup is best-effort.
      }
    }
  })

  it('S1: multi-round copy mode with verify-* RAII cleanup syncs human dirty edits without ACCEPT_CONFLICT and rolls back cleanly', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s1-copy')
    const sid = await createSession('S1', repo)
    const t1 = `${RUN_TAG}-s1-r1-t1`
    const v1 = `verify-${RUN_TAG}-s1-r1`
    await addTask({ id: t1, sessionId: sid, description: 'R1 edit shared', agentId: backendId, declaredFiles: ['src/shared.ts'] })
    await addTask({ id: v1, sessionId: sid, description: 'R1 verify', agentId: testerId, dependencies: [t1], declaredFiles: [], allowNoChange: true })

    setRules({
      byTaskId: {
        [t1]: { writeFiles: [{ path: 'src/shared.ts', append: true, content: 'export const R1 = true\n' }] },
        [v1]: { replyText: 'Verified.\nVERIFY_RESULT: PASS' },
      },
    })
    await runLockedExecution(sid)
    const acc1 = await acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot })
    expect(acc1.ok).toBe(true)

    writeFileSync(join(repo, 'src', 'shared.ts'), readFileSync(join(repo, 'src', 'shared.ts'), 'utf8') + '// HUMAN_EDIT\n', 'utf8')
    writeFileSync(join(repo, 'src', 'HUMAN_SENTINEL.ts'), 'export const KEEP = true\n', 'utf8')

    await prisma.session.update({ where: { id: sid }, data: { phase: 'execution' } })
    const t2 = `${RUN_TAG}-s1-r2-t1`
    const v2 = `verify-${RUN_TAG}-s1-r2`
    await addTask({ id: t2, sessionId: sid, description: 'R2 edit shared', agentId: backendId, declaredFiles: ['src/shared.ts'] })
    await addTask({ id: v2, sessionId: sid, description: 'R2 verify', agentId: testerId, dependencies: [t2], declaredFiles: [], allowNoChange: true })

    clearAcpLogs()
    setRules({
      byTaskId: {
        [t2]: {
          inspectFiles: ['src/shared.ts', 'src/HUMAN_SENTINEL.ts'],
          writeFiles: [{ path: 'src/shared.ts', append: true, content: 'export const R2 = true\n' }],
        },
        [v2]: { replyText: 'R2 ok.\nVERIFY_RESULT: PASS' },
      },
    })
    await runLockedExecution(sid)

    const r2Start = readAcpLogs().find(l => l.event === 'prompt_start' && l.key === t2)
    expect(r2Start?.observedFiles?.['src/shared.ts']).toContain('HUMAN_EDIT')
    expect(r2Start?.observedFiles?.['src/HUMAN_SENTINEL.ts']).toContain('KEEP')

    await acceptTask(sid, t2, { workspaceRoot: wsRoot })
    const afterAcc = readFileSync(join(repo, 'src', 'shared.ts'), 'utf8')
    expect(afterAcc).toContain('R1')
    expect(afterAcc).toContain('HUMAN_EDIT')
    expect(afterAcc).toContain('R2')

    await rollbackTask(sid, t2)
    const afterRb = readFileSync(join(repo, 'src', 'shared.ts'), 'utf8')
    expect(afterRb).toContain('R1')
    expect(afterRb).toContain('HUMAN_EDIT')
    expect(afterRb).not.toContain('R2')
    expect(existsSync(join(repo, 'src', 'HUMAN_SENTINEL.ts'))).toBe(true)

    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S2: multi-round git-shared fast mode syncs human commits & file deletions without ACCEPT_CONFLICT', async () => {
    process.env.AGENTHUB_U14_WORKSPACE_MODE = 'fast'
    try {
      clearAcpLogs()
      const repo = createSampleRepo('s2-fast')
      const sid = await createSession('S2', repo)
      const t1 = `${RUN_TAG}-s2-r1-t1`
      const v1 = `verify-${RUN_TAG}-s2-r1`
      await addTask({ id: t1, sessionId: sid, description: 'R1 backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
      await addTask({ id: v1, sessionId: sid, description: 'R1 verify', agentId: testerId, dependencies: [t1], declaredFiles: [], allowNoChange: true })

      setRules({
        byTaskId: {
          [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const R1_FAST = 1\n' }] },
          [v1]: { replyText: 'OK\nVERIFY_RESULT: PASS' },
        },
      })
      await runLockedExecution(sid)
      expect(readMeta(sid, wsRoot).workspaceMode).toBe('git-shared')
      await acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot })

      writeFileSync(join(repo, 'src', 'backend.ts'), readFileSync(join(repo, 'src', 'backend.ts'), 'utf8') + '// HUMAN_COMMITTED\n', 'utf8')
      rmSync(join(repo, 'src', 'legacy.ts'), { force: true })
      writeFileSync(join(repo, 'src', 'new-human.ts'), 'export const NEW_HUMAN = true\n', 'utf8')
      gitRun(repo, ['add', '-A'])
      gitRun(repo, ['commit', '-m', 'human commit'])

      await prisma.session.update({ where: { id: sid }, data: { phase: 'execution' } })
      const t2 = `${RUN_TAG}-s2-r2-t1`
      await addTask({ id: t2, sessionId: sid, description: 'R2 backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
      clearAcpLogs()
      setRules({
        byTaskId: {
          [t2]: {
            inspectFiles: ['src/backend.ts', 'src/legacy.ts', 'src/new-human.ts'],
            writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const R2_FAST = 2\n' }],
          },
        },
      })
      await runLockedExecution(sid)

      const r2Start = readAcpLogs().find(l => l.event === 'prompt_start' && l.key === t2)
      expect(r2Start?.observedFiles?.['src/backend.ts']).toContain('HUMAN_COMMITTED')
      expect(r2Start?.observedFiles?.['src/legacy.ts']).toBeNull()
      expect(r2Start?.observedFiles?.['src/new-human.ts']).toContain('NEW_HUMAN')

      await acceptTask(sid, t2, { workspaceRoot: wsRoot })
      await assertGlobalInvariants(sid)
    } finally {
      delete process.env.AGENTHUB_U14_WORKSPACE_MODE
    }
  }, 120_000)

  it('S3: Hard Stop during reviewing/Proof kills acceptance command cleanly, resets task to pending, and allows Resume', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s3-stop-proof')
    const sid = await createSession('S3', repo)
    const t1 = `${RUN_TAG}-s3-t1`
    await addTask({
      id: t1,
      sessionId: sid,
      description: 'Slow proof command',
      agentId: backendId,
      declaredFiles: ['src/backend.ts'],
      acceptanceCommands: [
        { cwd: '.', command: 'node', args: ['-e', 'setTimeout(() => process.exit(0), 10000)'], timeoutMs: 20000, required: true },
      ],
    })
    setRules({
      byTaskId: { [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const S3 = 1\n' }] } },
    })

    let enteredReviewing = false
    const execProm = (async () => {
      const release = await acquireSessionLock(sid)
      try {
        await handleExecutionU14('execute', sid, agents, ev => {
          if (ev.type === 'task_status') {
            try {
              const p = JSON.parse(ev.content)
              if (p.taskId === t1 && p.status === 'reviewing') enteredReviewing = true
            } catch { /* ignore */ }
          }
        })
      } finally {
        release()
      }
    })()

    const waitDeadline = Date.now() + 15_000
    while (!enteredReviewing && Date.now() < waitDeadline) await sleep(50)
    expect(enteredReviewing).toBe(true)
    await sleep(300)

    const stopStart = Date.now()
    const stopRes = await stopRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/stop`, { method: 'POST' }),
      { params: Promise.resolve({ id: sid }) },
    )
    const stopMs = Date.now() - stopStart
    await execProm

    expect(stopRes.status).toBe(200)
    expect(stopMs).toBeLessThan(8_000)
    const afterStop = await prisma.task.findUnique({ where: { id: t1 } })
    expect(afterStop?.status).toBe('pending')

    const fastContract = deriveTaskContractFromTask({
      id: t1,
      description: 'Fast proof',
      dependencies: '[]',
      declaredFiles: '["src/backend.ts"]',
      outputSchema: null,
    })
    fastContract.acceptance.commands = [{ cwd: '.', command: 'node', args: ['-e', 'process.exit(0)'], timeoutMs: 5000, required: true }]
    const saved = saveTaskContract(sid, fastContract, wsRoot)
    await prisma.task.update({
      where: { id: t1 },
      data: { trace: appendTrace(null, { event: 'contract', message: 'v1', contract: { contractId: t1, hash: saved.hash, version: 1, path: saved.path } }) },
    })

    await runLockedExecution(sid)
    expect((await prisma.task.findUnique({ where: { id: t1 } }))?.status).toBe('completed')
    await acceptTask(sid, t1, { workspaceRoot: wsRoot })
    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S4: headless independent reviewer auto-denies permission requests without deadlock and handles mid-review Hard Stop cleanly', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s4-reviewer')
    const sid = await createSession('S4', repo)
    const t1 = `${RUN_TAG}-s4-t1`
    await addTask({ id: t1, sessionId: sid, description: 'Edit backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
    setRules({
      byTaskId: { [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const S4 = 1\n' }] } },
    })
    await runLockedExecution(sid)

    setRules({
      default: {
        requestPermission: true,
        replyText: '```json\n{"verdict":"approve","summary":"Permission auto-denied cleanly","findings":[]}\n```',
      },
    })
    const tStart = Date.now()
    const rev1 = await reviewRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/tasks/${t1}/review`, { method: 'POST', body: '{}' }),
      { params: Promise.resolve({ id: sid, taskId: t1 }) },
    )
    expect(rev1.status).toBe(200)
    expect(Date.now() - tStart).toBeLessThan(10_000)
    expect((await rev1.json())?.aiReview?.verdict).toBe('approve')

    setRules({
      default: { delayMs: 8_000, replyText: '```json\n{"verdict":"approve","summary":"late","findings":[]}\n```' },
    })
    const rev2Prom = reviewRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/tasks/${t1}/review`, { method: 'POST', body: '{}' }),
      { params: Promise.resolve({ id: sid, taskId: t1 }) },
    )
    await sleep(500)
    const stopRes = await stopRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/stop`, { method: 'POST' }),
      { params: Promise.resolve({ id: sid }) },
    )
    const rev2 = await rev2Prom
    expect(stopRes.status).toBe(200)
    expect(rev2.status).toBe(409)
    expect(isSessionCancelled(sid)).toBe(false)

    await acceptTask(sid, t1, { workspaceRoot: wsRoot })
    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S5 & S6: unconsumed Mid-flight Steer survives Hard Stop and Deadline Pause into Resume, then expires on completion', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s5-steer')
    const sid = await createSession('S5', repo)
    const t1 = `${RUN_TAG}-s5-t1`
    const t2 = `${RUN_TAG}-s5-t2`
    await addTask({ id: t1, sessionId: sid, description: 'Slow task 1', agentId: backendId, declaredFiles: ['src/shared.ts'] })
    await addTask({ id: t2, sessionId: sid, description: 'Task 2', agentId: frontendId, dependencies: [t1], declaredFiles: ['src/frontend.ts'] })

    setRules({
      byTaskId: {
        [t1]: {
          attempts: [
            { delayMs: 8000, writeFiles: [{ path: 'src/shared.ts', append: true, content: '// slow\n' }] },
            { expectSteerText: 'STEER_SURVIVES_STOP', writeFiles: [{ path: 'src/shared.ts', append: true, content: 'export const S5_1 = 1\n' }] },
          ],
        },
        [t2]: { expectSteerText: 'STEER_SURVIVES_STOP', writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const S5_2 = 2\n' }] },
      },
    })

    const execProm = runLockedExecution(sid)
    await sleep(500)
    appendSteerNote({ sessionId: sid, content: 'STEER_SURVIVES_STOP', workspaceRoot: wsRoot })
    await sleep(200)
    await stopRoutePost(new Request(`http://localhost/api/sessions/${sid}/stop`, { method: 'POST' }), { params: Promise.resolve({ id: sid }) })
    await execProm

    expect(readSteerNotes(sid, wsRoot).some(n => n.content.includes('STEER_SURVIVES_STOP') && n.status === 'pending')).toBe(true)

    await runLockedExecution(sid, Date.now() - 1)
    expect(readSteerNotes(sid, wsRoot).some(n => n.content.includes('STEER_SURVIVES_STOP') && n.status === 'pending')).toBe(true)

    clearAcpLogs()
    await runLockedExecution(sid)
    expect(readAcpLogs().some(l => l.event === 'prompt_start' && l.promptContainsSteerText === true)).toBe(true)
    expect(readSteerNotes(sid, wsRoot).some(n => n.status === 'pending')).toBe(false)

    await acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot })
    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S7: 2B cross-task blocked rollback kills active concurrent sibling without zombie resurrection and delivers upstream fix', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s7-2b')
    const sid = await createSession('S7', repo)
    const tu = `${RUN_TAG}-s7-u`
    const tb = `${RUN_TAG}-s7-b`
    const ts = `${RUN_TAG}-s7-s`
    await addTask({ id: tu, sessionId: sid, description: 'Upstream shared', agentId: backendId, declaredFiles: ['src/shared.ts'] })
    await addTask({ id: tb, sessionId: sid, description: 'Backend blocked on shared', agentId: backendId, dependencies: [tu], declaredFiles: ['src/backend.ts'] })
    await addTask({ id: ts, sessionId: sid, description: 'Slow frontend sibling', agentId: frontendId, dependencies: [tu], declaredFiles: ['src/frontend.ts'] })

    setRules({
      byTaskId: {
        [tu]: {
          attempts: [
            { writeFiles: [{ path: 'src/shared.ts', append: true, content: 'export const U_V1 = 1\n' }] },
            { writeFiles: [{ path: 'src/shared.ts', append: true, content: 'export const U_V2 = 2\n' }] },
          ],
        },
        [tb]: {
          attempts: [
            {
              // Wait long enough for sibling `ts` to spawn & enter its delay on slower CI runners
              // so 2B rollback reliably exercises killing an active in-flight sibling.
              delayMs: 1500,
              structuredResult: {
                sessionId: sid,
                payload: {
                  status: 'blocked',
                  summary: 'Missing export in src/shared.ts',
                  blockedReason: 'src/shared.ts missing U_V2 export',
                  blockedTargets: [{ taskId: tu, files: ['src/shared.ts'], reason: 'missing U_V2' }],
                },
              },
              replyText: 'Blocked by src/shared.ts',
            },
            { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const B_OK = true\n' }] },
          ],
        },
        [ts]: {
          attempts: [
            { inspectFiles: ['src/shared.ts'], delayMs: 8000, writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const S_STALE = 1\n' }] },
            { inspectFiles: ['src/shared.ts'], writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const S_OK = true\n' }] },
          ],
        },
      },
    })

    await runLockedExecution(sid)
    const rows = await prisma.task.findMany({ where: { sessionId: sid } })
    expect(rows.every(r => r.status === 'completed')).toBe(true)

    const logs = readAcpLogs()
    const sStarts = logs.filter(l => l.event === 'prompt_start' && l.key === ts)
    expect(sStarts.length).toBeLessThanOrEqual(2)
    expect(sStarts.some(l => l.observedFiles?.['src/shared.ts']?.includes('U_V2'))).toBe(true)

    await acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot })
    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S8: VERIFY_TARGETS rolls back only failing target and Redo invalidates stale code_review cache', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s8-verify')
    const sid = await createSession('S8', repo)
    const t1 = `${RUN_TAG}-s8-t1`
    const t2 = `${RUN_TAG}-s8-t2`
    const tv = `verify-${RUN_TAG}-s8`
    await addTask({ id: t1, sessionId: sid, description: 'Healthy backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
    await addTask({ id: t2, sessionId: sid, description: 'Buggy frontend', agentId: frontendId, declaredFiles: ['src/frontend.ts'] })
    await addTask({ id: tv, sessionId: sid, description: 'Verify', agentId: testerId, dependencies: [t1, t2], declaredFiles: [], allowNoChange: true })

    setRules({
      byTaskId: {
        [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const HEALTHY = 1\n' }] },
        [t2]: {
          attempts: [
            { writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const BUGGY = true\n' }] },
            { writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const FIXED = true\n' }] },
          ],
        },
        [tv]: {
          attempts: [
            { replyText: `Frontend buggy.\nVERIFY_TARGETS: ["${t2}"]\nVERIFY_RESULT: FAIL` },
            { replyText: 'All fixed.\nVERIFY_RESULT: PASS' },
          ],
        },
      },
    })
    await runLockedExecution(sid)

    const logs = readAcpLogs()
    expect(logs.filter(l => l.event === 'prompt_start' && l.key === t1)).toHaveLength(1)
    expect(logs.filter(l => l.event === 'prompt_start' && l.key === t2)).toHaveLength(2)

    setRules({ default: { replyText: '```json\n{"verdict":"approve","summary":"old commit review","findings":[]}\n```' } })
    const revBefore = await reviewRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/tasks/${t2}/review`, { method: 'POST', body: '{}' }),
      { params: Promise.resolve({ id: sid, taskId: t2 }) },
    )
    expect(revBefore.status).toBe(200)
    const diffBefore = await (await diffRouteGet(new Request('http://localhost/diff'), { params: Promise.resolve({ id: sid, taskId: t2 }) })).json()
    expect(diffBefore.aiReview).toBeTruthy()

    await rejectTask(sid, t2)
    setRules({
      byTaskId: {
        [t2]: { writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const REDO_V3 = true\n' }] },
        [tv]: { replyText: 'Redo verified.\nVERIFY_RESULT: PASS' },
      },
    })
    const redoRes = await redoRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/tasks/${t2}/redo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: sid, taskId: t2 }) },
    )
    expect(redoRes.status).toBe(200)

    const diffAfter = await (await diffRouteGet(new Request('http://localhost/diff'), { params: Promise.resolve({ id: sid, taskId: t2 }) })).json()
    expect(diffAfter.aiReview).toBeNull()

    await acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot })
    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S9: reconcileU14Workspaces recovers prepared Accept backup + wedged JSON activeBatch so Resume & Accept succeed', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s9-reconcile')
    const sid = await createSession('S9', repo)
    const t1 = `${RUN_TAG}-s9-t1`
    const t2 = `${RUN_TAG}-s9-t2`
    await addTask({ id: t1, sessionId: sid, description: 'Task 1', agentId: backendId, declaredFiles: ['src/backend.ts'] })
    await addTask({ id: t2, sessionId: sid, description: 'Task 2', agentId: frontendId, dependencies: [t1], declaredFiles: ['src/frontend.ts'] })

    setRules({
      byTaskId: {
        [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const S9_1 = 1\n' }] },
        [t2]: { writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const S9_2 = 2\n' }] },
      },
    })
    await runLockedExecution(sid)

    const paths = getWorkspacePaths(sid, wsRoot)
    const backupDir = join(paths.backupsDir, 'crash-op')
    mkdirSync(join(backupDir, 'src'), { recursive: true })
    const origBackend = readFileSync(join(repo, 'src', 'backend.ts'), 'utf8')
    writeFileSync(join(backupDir, 'src', 'backend.ts'), origBackend, 'utf8')
    writeFileSync(join(repo, 'src', 'backend.ts'), 'CORRUPTED_MID_CRASH', 'utf8')

    const mBefore = readMeta(sid, wsRoot)
    writeOperation(sid, {
      type: 'accept',
      stage: 'prepared',
      taskId: t1,
      projectDir: repo,
      backupDir,
      files: ['src/backend.ts'],
      newFiles: [],
      affectedIds: [t1],
      prevAcceptedSha: mBefore.acceptedSha,
      prevAcceptedOrder: [...mBefore.acceptedOrder],
    }, wsRoot)

    const m = readMeta(sid, wsRoot)
    m.activeBatch = JSON.stringify({ acceptedSha: m.acceptedSha, taskIds: [t2] })
    writeMeta(sid, m, wsRoot)
    await prisma.task.update({ where: { id: t2 }, data: { status: 'in_progress' } })

    await reconcileU14Workspaces(new Set(createdSessionIds))

    expect(readFileSync(join(repo, 'src', 'backend.ts'), 'utf8')).toBe(origBackend)
    const metaAfter = readMeta(sid, wsRoot)
    expect(metaAfter.operation).toBeNull()
    expect(metaAfter.activeBatch).toBeNull()
    const t2After = await prisma.task.findUnique({ where: { id: t2 } })
    expect(t2After?.status).toBe('pending')

    await prisma.session.update({ where: { id: sid }, data: { phase: 'execution' } })
    await runLockedExecution(sid)
    await acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot })
    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S10: acceptAllTasks enforces server-side REVIEW_NOT_READY gate, respects allowEarlyAccept, guards dirty branch & failing hooks', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s10-accept-all')
    const sid = await createSession('S10', repo)
    const t1 = `${RUN_TAG}-s10-t1`
    const tv = `verify-${RUN_TAG}-s10`
    await addTask({ id: t1, sessionId: sid, description: 'Edit backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
    await addTask({ id: tv, sessionId: sid, description: 'Verify fails', agentId: testerId, dependencies: [t1], declaredFiles: [], allowNoChange: true })

    setRules({
      byTaskId: {
        [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const S10 = 1\n' }] },
        [tv]: { replyText: 'Fail verify.\nVERIFY_RESULT: FAIL' },
      },
    })
    await runLockedExecution(sid)

    const prev = await previewAcceptAll(sid, { workspaceRoot: wsRoot })
    expect(prev.readiness.isReadyToAccept).toBe(false)
    expect(prev.readiness.verificationPassed).toBe(false)

    await expect(
      acceptAllTasks(sid, { branchMode: 'current', workspaceRoot: wsRoot }),
    ).rejects.toMatchObject({ code: 'REVIEW_NOT_READY' })

    writeFileSync(join(repo, 'src', 'dirty.txt'), 'dirty', 'utf8')
    await expect(
      acceptAllTasks(sid, { branchMode: 'new_branch', branchName: 'agenthub/s10-dirty', allowEarlyAccept: true, workspaceRoot: wsRoot }),
    ).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' })
    rmSync(join(repo, 'src', 'dirty.txt'), { force: true })

    const hookPath = join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(hookPath, '#!/bin/sh\necho "blocked by hook" >&2\nexit 1\n', { mode: 0o755 })
    const hookRes = await acceptAllTasks(sid, {
      branchMode: 'new_branch',
      branchName: 'agenthub/s10-hook',
      allowEarlyAccept: true,
      workspaceRoot: wsRoot,
    })
    expect(hookRes.ok).toBe(true)
    expect(hookRes.acceptedIds).toContain(t1)
    expect(hookRes.prError).toBeTruthy()

    await assertGlobalInvariants(sid)
  }, 120_000)

  it('S11: catches ignored .env.production sensitive breach while exempting user copyFiles .env.local and quarantining undeclared files', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s11-sensitive', {
      '.agenthub/workspace.json': JSON.stringify({
        copyFiles: ['.env.local'],
        worktreeSetup: [{ command: 'node', args: ['scripts/gen-client.mjs'] }],
      }, null, 2),
      'scripts/gen-client.mjs': 'import fs from "node:fs"; fs.mkdirSync("generated", { recursive: true }); fs.writeFileSync("generated/client.ts", "export const GEN = 1\\n");\n',
    })
    writeFileSync(join(repo, '.env.local'), 'SEEDED_LOCAL=1\n', 'utf8')

    const sid = await createSession('S11', repo)
    const t1 = `${RUN_TAG}-s11-t1`
    const t2 = `${RUN_TAG}-s11-t2`
    await addTask({
      id: t1,
      sessionId: sid,
      description: 'Valid edit + copyFiles .env.local + undeclared file',
      agentId: backendId,
      declaredFiles: ['src/backend.ts'],
      acceptanceCommands: [
        { cwd: '.', command: 'node', args: ['-e', 'const fs=require("fs"); if (!fs.existsSync("generated/client.ts") || !fs.existsSync(".env.local")) process.exit(2)'], timeoutMs: 5000, required: true },
      ],
    })
    await addTask({
      id: t2,
      sessionId: sid,
      description: 'Agent writes sensitive .env.production',
      agentId: frontendId,
      declaredFiles: ['src/frontend.ts'],
    })

    setRules({
      byTaskId: {
        [t1]: {
          writeFiles: [
            { path: 'src/backend.ts', append: true, content: 'export const S11 = 1\n' },
            { path: 'src/sneaky-undeclared.ts', content: 'export const SNEAKY = 1\n' },
          ],
        },
        [t2]: {
          writeFiles: [
            { path: 'src/frontend.ts', append: true, content: 'export const S11_2 = 1\n' },
            { path: '.env.production', content: 'SECRET_KEY=leaked\n' },
          ],
        },
      },
    })
    await runLockedExecution(sid)

    const row1 = await prisma.task.findUnique({ where: { id: t1 } })
    const row2 = await prisma.task.findUnique({ where: { id: t2 } })
    expect(row1?.status).toBe('completed')
    expect(row2?.status).toBe('failed')
    expect(row2?.trace).toContain('敏感路径越界')
    expect(row2?.trace).toContain('.env.production')
    expect(existsSync(join(repo, '.env.production'))).toBe(false)

    await acceptTask(sid, t1, { workspaceRoot: wsRoot })
    expect(existsSync(join(repo, 'src', 'sneaky-undeclared.ts'))).toBe(false)
    await assertGlobalInvariants(sid, { allowPendingReviews: true })
  }, 120_000)

  it('S12: Accept upstream -> Reject downstream -> Redo downstream does NOT crash enforceFileOverlap, then Round 2 Accept & Rollback preserve human edits', async () => {
    clearAcpLogs()
    const repo = createSampleRepo('s12-torture')
    const sid = await createSession('S12', repo)
    const t1 = `${RUN_TAG}-s12-r1-t1`
    const t2 = `${RUN_TAG}-s12-r1-t2`
    const tv = `verify-${RUN_TAG}-s12-r1`
    await addTask({ id: t1, sessionId: sid, description: 'R1 backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
    await addTask({ id: t2, sessionId: sid, description: 'R1 frontend', agentId: frontendId, dependencies: [t1], declaredFiles: ['src/frontend.ts'] })
    await addTask({ id: tv, sessionId: sid, description: 'R1 verify', agentId: testerId, dependencies: [t1, t2], declaredFiles: [], allowNoChange: true })

    setRules({
      byTaskId: {
        [t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const T1 = 1\n' }] },
        [t2]: { writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const T2_BAD = 1\n' }] },
        [tv]: { replyText: 'OK\nVERIFY_RESULT: PASS' },
      },
    })
    await runLockedExecution(sid)

    await acceptTask(sid, t1, { workspaceRoot: wsRoot })
    await rejectTask(sid, t2)
    setRules({
      byTaskId: {
        [t2]: { writeFiles: [{ path: 'src/frontend.ts', append: true, content: 'export const T2_GOOD = 2\n' }] },
        [tv]: { replyText: 'OK\nVERIFY_RESULT: PASS' },
      },
    })
    const redoRes = await redoRoutePost(
      new Request(`http://localhost/api/sessions/${sid}/tasks/${t2}/redo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'R1 frontend improved' }),
      }),
      { params: Promise.resolve({ id: sid, taskId: t2 }) },
    )
    expect(redoRes.status).toBe(200)

    await acceptTask(sid, t2, { workspaceRoot: wsRoot })
    expect(readFileSync(join(repo, 'src', 'frontend.ts'), 'utf8')).toContain('T2_GOOD')

    writeFileSync(join(repo, 'src', 'backend.ts'), readFileSync(join(repo, 'src', 'backend.ts'), 'utf8') + '// HUMAN_S12\n', 'utf8')
    rmSync(join(repo, 'src', 'legacy.ts'), { force: true })

    await prisma.session.update({ where: { id: sid }, data: { phase: 'execution' } })
    const r2t1 = `${RUN_TAG}-s12-r2-t1`
    await addTask({ id: r2t1, sessionId: sid, description: 'R2 backend', agentId: backendId, declaredFiles: ['src/backend.ts'] })
    setRules({
      byTaskId: {
        [r2t1]: { writeFiles: [{ path: 'src/backend.ts', append: true, content: 'export const R2_T1 = 3\n' }] },
      },
    })
    await runLockedExecution(sid)

    await acceptTask(sid, r2t1, { workspaceRoot: wsRoot })
    await rollbackTask(sid, r2t1)

    const bText = readFileSync(join(repo, 'src', 'backend.ts'), 'utf8')
    expect(bText).toContain('T1')
    expect(bText).toContain('HUMAN_S12')
    expect(bText).not.toContain('R2_T1')
    expect(existsSync(join(repo, 'src', 'legacy.ts'))).toBe(false)

    await assertGlobalInvariants(sid)
  }, 120_000)
})
