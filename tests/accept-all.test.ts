import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import {
  buildDefaultDeliverBranchName,
  formatProofPrSummary,
  planTopologicalAcceptOrder,
  validateGitBranchName,
} from '@/lib/contracts/accept-all-plan'
import {
  acceptAllTasks,
  inspectProjectGitState,
  previewAcceptAll,
} from '@/lib/u14/accept-all'
import { ReviewActionError } from '@/lib/u14/actions'
import { git } from '@/lib/u14/git'
import {
  commitTaskChanges,
  createTaskWorktree,
  ensureSessionWorkspace,
} from '@/lib/u14/workspace'
import { buildReviewEvent } from '@/lib/u14/review'
import { saveTaskProof } from '@/lib/services/task-proof'
import { GET as acceptAllGet, POST as acceptAllPost } from '@/app/api/sessions/[id]/tasks/accept-all/route'

function initGitRepo(dir: string): void {
  git(['init'], dir)
  git(['config', 'user.name', 'Test User'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'core.autocrlf', 'false'], dir)
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\n', 'utf8')
  git(['add', '.'], dir)
  git(['commit', '-m', 'init'], dir)
}

describe('accept-all-plan pure L0 contracts', () => {
  it('orders eligible pending tasks topologically across already-accepted and not_applicable bridges', () => {
    const plan = planTopologicalAcceptOrder([
      {
        id: 't-downstream',
        description: 'Frontend page',
        status: 'completed',
        dependencies: ['t-bridge'],
        reviewStatus: 'pending',
        commitSha: 'sha3',
        files: ['src/page.tsx'],
      },
      {
        id: 't-bridge',
        description: 'No-file confirmation',
        status: 'completed',
        dependencies: ['t-upstream'],
        reviewStatus: 'not_applicable',
      },
      {
        id: 't-upstream',
        description: 'Backend API',
        status: 'completed',
        dependencies: ['t-accepted'],
        reviewStatus: 'pending',
        commitSha: 'sha2',
        files: ['src/api.ts'],
      },
      {
        id: 't-accepted',
        description: 'Base contract',
        status: 'completed',
        dependencies: [],
        reviewStatus: 'accepted',
        commitSha: 'sha1',
        files: ['docs/contract.md'],
      },
      {
        id: 't-blocked-undeclared',
        description: 'Undeclared task',
        status: 'completed',
        dependencies: [],
        reviewStatus: 'pending',
        acceptBlockedReason: 'no_declared_files',
        commitSha: 'sha4',
        files: ['x.ts'],
      },
      {
        id: 't-blocked-child',
        description: 'Depends on undeclared',
        status: 'completed',
        dependencies: ['t-blocked-undeclared'],
        reviewStatus: 'pending',
        commitSha: 'sha5',
        files: ['y.ts'],
      },
    ])

    expect(plan.orderedTaskIds).toEqual(['t-upstream', 't-downstream'])
    expect(plan.alreadyAcceptedIds).toEqual(['t-accepted'])
    expect(plan.notApplicableIds).toEqual(['t-bridge'])
    expect(plan.skippedTasks.map(s => s.id)).toEqual(['t-blocked-undeclared', 't-blocked-child'])
  })

  it('validates git branch names safely and generates clean default slugs', () => {
    expect(validateGitBranchName('agenthub/feat-login-a1b2c3d4')).toEqual({
      ok: true,
      name: 'agenthub/feat-login-a1b2c3d4',
    })
    expect(validateGitBranchName('-evil-flag').ok).toBe(false)
    expect(validateGitBranchName('feat..bar').ok).toBe(false)
    expect(validateGitBranchName('feat with space').ok).toBe(false)
    expect(validateGitBranchName('feat/name.lock').ok).toBe(false)
    expect(validateGitBranchName('feat@{0}').ok).toBe(false)

    expect(buildDefaultDeliverBranchName('Build Todo API!', '12345678-aaaa-bbbb')).toBe('agenthub/build-todo-api-12345678')
    expect(buildDefaultDeliverBranchName('中文标题', 'abcdef99-1111')).toBe('agenthub/session-abcdef99')
  })

  it('formats Proof-backed PR summary with command stats and verification verdict', () => {
    const md = formatProofPrSummary({
      sessionId: 'sess12345678',
      sessionTitle: 'Phone Picker',
      branchName: 'agenthub/phone-picker-sess1234',
      baseBranch: 'main',
      verificationPassed: true,
      entries: [
        {
          taskId: 'task-11112222',
          description: 'Implement API\nMore detail',
          files: ['backend/app.py'],
          proofOk: true,
          resultChannel: 'mcp',
          commands: [{ command: 'pytest -q', exitCode: 0, durationMs: 1420, required: true }],
        },
      ],
    })
    expect(md).toContain('agenthub/phone-picker-sess1234')
    expect(md).toContain('VERIFY_RESULT: PASS')
    expect(md).toContain('[PASS · MCP]')
    expect(md).toContain('`pytest -q` (✓, 1.4s)')
  })
})

describe('U14 acceptAllTasks end-to-end with real git repo & worktrees', () => {
  let rootDir: string
  let projectDir: string
  let workspaceRoot: string
  let prevWorkspaceRoot: string | undefined
  let prevU14: string | undefined
  const createdSessionIds: string[] = []

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'agenthub-accept-all-'))
    projectDir = join(rootDir, 'project')
    workspaceRoot = join(rootDir, 'workspaces')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(workspaceRoot, { recursive: true })
    initGitRepo(projectDir)
    prevWorkspaceRoot = process.env.AGENTHUB_WORKSPACE_ROOT
    prevU14 = process.env.AGENTHUB_U14_ISOLATION
    process.env.AGENTHUB_WORKSPACE_ROOT = workspaceRoot
    process.env.AGENTHUB_U14_ISOLATION = 'on'
  })

  afterEach(async () => {
    if (prevWorkspaceRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
    else process.env.AGENTHUB_WORKSPACE_ROOT = prevWorkspaceRoot
    if (prevU14 === undefined) delete process.env.AGENTHUB_U14_ISOLATION
    else process.env.AGENTHUB_U14_ISOLATION = prevU14

    for (const id of createdSessionIds.splice(0)) {
      await prisma.task.deleteMany({ where: { sessionId: id } }).catch(() => {})
      await prisma.session.deleteMany({ where: { id } }).catch(() => {})
    }
    rmSync(rootDir, { recursive: true, force: true })
  })

  async function seedTwoDependentTasks(sessionId: string) {
    await prisma.session.create({
      data: {
        id: sessionId,
        title: 'Demo Feature',
        type: 'group',
        projectDir,
        phase: 'done',
      },
    })
    createdSessionIds.push(sessionId)

    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    const taskAId = `${sessionId}-a`
    const wtA = await createTaskWorktree({
      sessionId,
      taskId: taskAId,
      dependencies: [],
      projectDir,
      workspaceRoot,
    })
    writeFileSync(join(wtA.path, 'a.txt'), 'hello A\n', 'utf8')
    const commitA = await commitTaskChanges({
      sessionId,
      taskId: taskAId,
      baseSha: wtA.baseSha,
      message: `task ${taskAId}`,
      workspaceRoot,
    })
    const reviewA = buildReviewEvent({
      baseSha: wtA.baseSha,
      commitSha: commitA,
      branch: wtA.branch,
      files: ['a.txt'],
      declaredFiles: ['a.txt'],
      undeclared: [],
      cleanedUndeclared: [],
    })
    await prisma.task.create({
      data: {
        id: taskAId,
        sessionId,
        description: 'Task A create a.txt',
        status: 'completed',
        dependencies: '[]',
        declaredFiles: JSON.stringify(['a.txt']),
        workspacePath: wtA.path,
        trace: JSON.stringify([reviewA]),
      },
    })
    saveTaskProof(
      sessionId,
      taskAId,
      {
        ok: true,
        contractHash: 'hash-a',
        diffState: 'changed',
        deliverables: [{ path: 'a.txt', kind: 'file', required: true, mustChange: true, exists: true, changed: true }],
        commands: [{ command: 'npm test', cwd: '.', exitCode: 0, durationMs: 520, required: true, outputSummary: 'ok' }],
        schema: 'ok',
        audit: 'pass',
        blockedReasons: [],
        failureReasons: [],
        resultChannel: 'mcp',
        verifiedAt: new Date().toISOString(),
      },
      workspaceRoot,
    )

    const taskBId = `${sessionId}-b`
    const wtB = await createTaskWorktree({
      sessionId,
      taskId: taskBId,
      dependencies: [{ taskId: taskAId, baseSha: wtA.baseSha, commitSha: commitA }],
      projectDir,
      workspaceRoot,
    })
    writeFileSync(join(wtB.path, 'b.txt'), 'hello B depends on A\n', 'utf8')
    const commitB = await commitTaskChanges({
      sessionId,
      taskId: taskBId,
      baseSha: wtB.baseSha,
      message: `task ${taskBId}`,
      workspaceRoot,
    })
    const reviewB = buildReviewEvent({
      baseSha: wtB.baseSha,
      commitSha: commitB,
      branch: wtB.branch,
      files: ['b.txt'],
      declaredFiles: ['b.txt'],
      undeclared: [],
      cleanedUndeclared: [],
    })
    await prisma.task.create({
      data: {
        id: taskBId,
        sessionId,
        description: 'Task B create b.txt',
        status: 'completed',
        dependencies: JSON.stringify([taskAId]),
        declaredFiles: JSON.stringify(['b.txt']),
        workspacePath: wtB.path,
        trace: JSON.stringify([reviewB]),
      },
    })

    return { taskAId, taskBId }
  }

  it('rejects dirty worktree in new_branch mode, then accepts in topological order onto a new branch + commits + creates PR via gh', async () => {
    const sessionId = `sess-aa-${Date.now()}`
    const { taskAId, taskBId } = await seedTwoDependentTasks(sessionId)
    const origBranch = inspectProjectGitState(projectDir).currentBranch!
    const origSha = git(['-C', projectDir, 'rev-parse', 'HEAD']).trim()

    // 1. Dirty worktree must fail-closed before switching branch
    writeFileSync(join(projectDir, 'uncommitted.tmp'), 'dirty', 'utf8')
    await expect(
      acceptAllTasks(sessionId, { branchMode: 'new_branch', branchName: 'agenthub/should-not-create', workspaceRoot }),
    ).rejects.toMatchObject({ code: 'DIRTY_WORKTREE' })
    expect(inspectProjectGitState(projectDir).currentBranch).toBe(origBranch)
    rmSync(join(projectDir, 'uncommitted.tmp'))

    // 2. Preview shows clean repo & topological order [A, B]
    const preview = await previewAcceptAll(sessionId, { workspaceRoot })
    expect(preview.plan.orderedTaskIds).toEqual([taskAId, taskBId])
    expect(preview.git.isGitRepo).toBe(true)
    expect(preview.git.isClean).toBe(true)
    expect(preview.prSummaryPreview).toContain('npm test')

    // 3. Configure local bare origin to test push + mocked gh pr create
    const bareRemote = join(rootDir, 'origin.git')
    mkdirSync(bareRemote, { recursive: true })
    git(['init', '--bare'], bareRemote)
    git(['-C', projectDir, 'remote', 'add', 'origin', bareRemote])

    const ghCalls: string[][] = []
    const mockGh = (args: string[]) => {
      ghCalls.push(args)
      if (args[0] === '--version') return 'gh version 2.60.0'
      return 'https://github.com/example/demo/pull/42\n'
    }

    const res = await acceptAllTasks(sessionId, {
      branchMode: 'new_branch',
      branchName: 'agenthub/deliver-test',
      createPr: true,
      prTitle: 'feat: Demo delivery',
      workspaceRoot,
      execGh: mockGh,
    })

    expect(res.ok).toBe(true)
    expect(res.partial).toBe(false)
    expect(res.acceptedIds).toEqual([taskAId, taskBId])
    expect(res.branchName).toBe('agenthub/deliver-test')
    expect(res.baseBranch).toBe(origBranch)
    expect(res.commitSha).toBeTruthy()
    expect(res.committedFiles.sort()).toEqual(['a.txt', 'b.txt'])
    expect(res.prUrl).toBe('https://github.com/example/demo/pull/42')
    expect(res.prError).toBeNull()

    // Verify original branch stayed untouched while new branch has both files committed
    expect(git(['-C', projectDir, 'rev-parse', origBranch]).trim()).toBe(origSha)
    expect(git(['-C', projectDir, 'symbolic-ref', '--short', 'HEAD']).trim()).toBe('agenthub/deliver-test')
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('hello A\n')
    expect(readFileSync(join(projectDir, 'b.txt'), 'utf8')).toBe('hello B depends on A\n')
    expect(git(['-C', projectDir, 'status', '--porcelain']).trim()).toBe('')

    // Verify gh pr create received the proof-backed body
    const prCall = ghCalls.find(c => c[0] === 'pr')
    expect(prCall).toBeTruthy()
    expect(prCall!.join(' ')).toContain('AgentHub 交付验收摘要')
    expect(prCall!.join(' ')).toContain('npm test')
  }, 30_000)

  it('rolls back empty branch cleanly if first task fails conflict preflight, and API GET/POST work end-to-end', async () => {
    const sessionId = `sess-aa-rb-${Date.now()}`
    await seedTwoDependentTasks(sessionId)
    const origBranch = inspectProjectGitState(projectDir).currentBranch!

    // Commit a conflicting `a.txt` on projectDir so Task A hits ACCEPT_CONFLICT
    writeFileSync(join(projectDir, 'a.txt'), 'manual edit\n', 'utf8')
    git(['-C', projectDir, 'add', 'a.txt'])
    git(['-C', projectDir, 'commit', '-m', 'manual edit a.txt'])

    await expect(
      acceptAllTasks(sessionId, { branchMode: 'new_branch', branchName: 'agenthub/empty-rollback', workspaceRoot }),
    ).rejects.toBeInstanceOf(ReviewActionError)

    // Returned cleanly to original branch and deleted the empty branch
    expect(git(['-C', projectDir, 'symbolic-ref', '--short', 'HEAD']).trim()).toBe(origBranch)
    const branches = git(['-C', projectDir, 'branch', '--list', 'agenthub/empty-rollback']).trim()
    expect(branches).toBe('')

    // API route preview & force-accept into current dir
    const getRes = await acceptAllGet(new Request('http://localhost/api/sessions/x/tasks/accept-all'), {
      params: Promise.resolve({ id: sessionId }),
    })
    expect(getRes.status).toBe(200)
    const previewJson = await getRes.json()
    expect(previewJson.plan.orderedTaskIds).toHaveLength(2)

    const postRes = await acceptAllPost(
      new Request('http://localhost/api/sessions/x/tasks/accept-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branchMode: 'current', force: true }),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    )
    expect(postRes.status).toBe(200)
    const postJson = await postRes.json()
    expect(postJson.ok).toBe(true)
    expect(postJson.acceptedIds).toHaveLength(2)
    expect(existsSync(join(projectDir, 'b.txt'))).toBe(true)
  }, 30_000)
})
