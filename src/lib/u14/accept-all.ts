/**
 * U14 topological `Accept All` orchestrator with optional isolated Git delivery
 * branch creation, scoped commit, and Proof-backed GitHub PR creation.
 *
 * Layered strictly inside `src/lib/u14/` (no upward imports into `lib/services/`
 * or `lib/execution/`). Reuses `acceptTask()` per task so conflict checks,
 * backups, operation journals, and worktree teardown remain 100% single-source.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import {
  buildDefaultDeliverBranchName,
  formatProofPrSummary,
  planTopologicalAcceptOrder,
  validateGitBranchName,
  type AcceptAllPlanResult,
  type AcceptPlanTaskInput,
  type ProofSummaryCommand,
  type ProofSummaryEntry,
} from '@/lib/contracts/accept-all-plan'
import { evaluateSystemVerification, isVerificationTaskId } from '@/lib/contracts/verification-spec'
import { acceptTask, ReviewActionError } from '@/lib/u14/actions'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { git } from '@/lib/u14/git'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import { parseReviewState } from '@/lib/u14/review'
import { readMeta } from '@/lib/u14/workspace'
import { evaluateSessionReviewReadiness, type SessionReviewReadiness } from '@/lib/review-readiness'

export interface ProjectGitState {
  isGitRepo: boolean
  hasHeadCommit: boolean
  currentBranch: string | null
  isClean: boolean
  dirtyCount: number
  hasRemoteOrigin: boolean
  hasGhCli: boolean
  suggestedBranchName: string
}

export interface AcceptAllPreview {
  sessionId: string
  sessionTitle: string
  projectDir: string
  plan: AcceptAllPlanResult
  git: ProjectGitState
  prSummaryPreview: string
  operationPending: boolean
  readiness: SessionReviewReadiness
}

export interface AcceptAllOptions {
  branchMode?: 'current' | 'new_branch'
  branchName?: string
  commitMessage?: string
  force?: boolean
  /** Explicitly opt in to accepting tasks before full session/verify-* readiness passes (without bypassing file conflict checks). */
  allowEarlyAccept?: boolean
  createPr?: boolean
  prTitle?: string
  workspaceRoot?: string
  /** Optional command executor override for deterministic testing of `gh` CLI calls. */
  execGh?: (args: string[], cwd: string) => string
}

export interface AcceptAllResult {
  ok: boolean
  partial: boolean
  acceptedIds: string[]
  remainingIds: string[]
  skippedTasks: AcceptAllPlanResult['skippedTasks']
  recoveryPending: boolean
  branchMode: 'current' | 'new_branch'
  branchName?: string
  baseBranch?: string | null
  commitSha?: string | null
  committedFiles: string[]
  prUrl?: string | null
  prError?: string | null
  prSummaryMarkdown: string
  failedTask?: {
    taskId: string
    code: string
    message: string
  }
}

interface SessionTaskRecord {
  id: string
  description: string
  status: string
  dependencies: string | null
  trace: string | null
  workspacePath: string | null
  result: string | null
}

function parseDepList(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function defaultExecGh(args: string[], cwd: string): string {
  return execFileSync('gh', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: {
      ...process.env,
      GH_PROMPT_DISABLED: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  })
}

function checkGhAvailable(cwd: string, execGh: (args: string[], cwd: string) => string): boolean {
  try {
    execGh(['--version'], cwd)
    return true
  } catch {
    return false
  }
}

/** Probe projectDir Git state safely (read-only, never modifies the repository). */
export function inspectProjectGitState(
  projectDir: string,
  sessionTitle?: string | null,
  sessionId = 'session',
  execGh: (args: string[], cwd: string) => string = defaultExecGh,
): ProjectGitState {
  const suggestedBranchName = buildDefaultDeliverBranchName(sessionTitle, sessionId)
  if (!projectDir || !existsSync(projectDir)) {
    return {
      isGitRepo: false,
      hasHeadCommit: false,
      currentBranch: null,
      isClean: false,
      dirtyCount: 0,
      hasRemoteOrigin: false,
      hasGhCli: false,
      suggestedBranchName,
    }
  }

  let isGitRepo = false
  try {
    isGitRepo = git(['-C', projectDir, 'rev-parse', '--is-inside-work-tree']).trim() === 'true'
  } catch {
    isGitRepo = false
  }
  if (!isGitRepo) {
    return {
      isGitRepo: false,
      hasHeadCommit: false,
      currentBranch: null,
      isClean: false,
      dirtyCount: 0,
      hasRemoteOrigin: false,
      hasGhCli: false,
      suggestedBranchName,
    }
  }

  let hasHeadCommit = false
  try {
    git(['-C', projectDir, 'rev-parse', '--verify', 'HEAD'])
    hasHeadCommit = true
  } catch {
    hasHeadCommit = false
  }

  let currentBranch: string | null = null
  try {
    const sym = git(['-C', projectDir, 'symbolic-ref', '--short', 'HEAD']).trim()
    currentBranch = sym || null
  } catch {
    currentBranch = null
  }

  let dirtyCount = 0
  let statusCheckFailed = false
  try {
    const statusOut = git(['-C', projectDir, 'status', '--porcelain']).trim()
    dirtyCount = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0
  } catch {
    // Fail closed: an unreadable Git status must NEVER look like a clean worktree.
    dirtyCount = -1
    statusCheckFailed = true
  }

  let hasRemoteOrigin = false
  try {
    hasRemoteOrigin = Boolean(git(['-C', projectDir, 'remote', 'get-url', 'origin']).trim())
  } catch {
    hasRemoteOrigin = false
  }

  const hasGhCli = hasRemoteOrigin ? checkGhAvailable(projectDir, execGh) : false

  return {
    isGitRepo,
    hasHeadCommit,
    currentBranch,
    isClean: !statusCheckFailed && dirtyCount === 0,
    dirtyCount,
    hasRemoteOrigin,
    hasGhCli,
    suggestedBranchName,
  }
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function readProofSummaryFromDisk(
  sessionId: string,
  task: SessionTaskRecord,
  files: string[],
  workspaceRoot: string,
): ProofSummaryEntry {
  const base: ProofSummaryEntry = {
    taskId: task.id,
    description: task.description,
    files,
    commands: [],
  }
  if (!SAFE_SEGMENT_RE.test(sessionId) || !SAFE_SEGMENT_RE.test(task.id)) return base
  const proofPath = join(workspaceRoot, 'proofs', sessionId, `${task.id}.json`)
  if (!existsSync(proofPath)) return base
  try {
    const raw = JSON.parse(readFileSync(proofPath, 'utf8')) as {
      ok?: unknown
      resultChannel?: unknown
      schema?: unknown
      audit?: unknown
      verifiedAt?: unknown
      commands?: Array<{
        command?: unknown
        exitCode?: unknown
        durationMs?: unknown
        required?: unknown
        timedOut?: unknown
      }>
    }
    const commands: ProofSummaryCommand[] = Array.isArray(raw.commands)
      ? raw.commands
          .filter(c => c && typeof c.command === 'string')
          .map(c => ({
            command: String(c.command),
            exitCode: typeof c.exitCode === 'number' ? c.exitCode : null,
            durationMs: typeof c.durationMs === 'number' ? c.durationMs : 0,
            required: Boolean(c.required),
            ...(c.timedOut ? { timedOut: true } : {}),
          }))
      : []
    return {
      ...base,
      proofOk: typeof raw.ok === 'boolean' ? raw.ok : undefined,
      resultChannel: raw.resultChannel === 'mcp' || raw.resultChannel === 'text' ? raw.resultChannel : undefined,
      schema: typeof raw.schema === 'string' ? raw.schema : undefined,
      audit: typeof raw.audit === 'string' ? raw.audit : undefined,
      verifiedAt: typeof raw.verifiedAt === 'string' ? raw.verifiedAt : undefined,
      commands,
    }
  } catch {
    return base
  }
}

function toPlanInputs(rows: SessionTaskRecord[]): {
  inputs: AcceptPlanTaskInput[]
  filesByTaskId: Map<string, string[]>
  verificationPassed: boolean | undefined
} {
  const filesByTaskId = new Map<string, string[]>()
  const verifyRows = rows.filter(r => isVerificationTaskId(r.id))
  const verificationPassed = verifyRows.length > 0
    ? evaluateSystemVerification(verifyRows).ok
    : undefined
  const inputs: AcceptPlanTaskInput[] = rows.map(row => {
    const review = parseReviewState(row.trace, { hasWorkspace: !!row.workspacePath })
    const files = Array.isArray(review?.files) ? review.files : []
    filesByTaskId.set(row.id, files)
    return {
      id: row.id,
      description: row.description,
      status: row.status,
      dependencies: parseDepList(row.dependencies),
      reviewStatus: review?.status ?? null,
      acceptBlockedReason: review?.acceptBlockedReason ?? null,
      commitSha: review?.commitSha ?? null,
      files,
    }
  })
  return { inputs, filesByTaskId, verificationPassed }
}

/** Read-only preview for the Accept All dialog (plan + Git probe + PR summary preview). */
export async function previewAcceptAll(
  sessionId: string,
  opts: { workspaceRoot?: string; execGh?: (args: string[], cwd: string) => string } = {},
): Promise<AcceptAllPreview> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { id: true, title: true, projectDir: true, phase: true },
  })
  if (!session) throw new ReviewActionError('SESSION_NOT_FOUND', '会话不存在')
  const projectDir = session.projectDir?.trim()
  if (!projectDir) throw new ReviewActionError('NO_PROJECT_DIR', '会话未配置项目目录')

  const workspaceRoot = opts.workspaceRoot || getWorkspaceRoot()
  let operationPending = false
  const metaPath = getWorkspacePaths(sessionId, workspaceRoot).metaPath
  if (existsSync(metaPath)) {
    let meta
    try {
      meta = readMeta(sessionId, workspaceRoot)
    } catch {
      throw new ReviewActionError('WORKSPACE_META_UNREADABLE', '隔离工作区元数据损坏或不可读，无法预览一键合入')
    }
    if (meta.projectDir && !samePath(meta.projectDir, projectDir)) {
      throw new ReviewActionError('PROJECT_MISMATCH', `Workspace belongs to ${meta.projectDir}, session is now ${projectDir}`)
    }
    operationPending = Boolean(meta.operation && meta.operation.stage !== 'done')
  }

  const rows = await prisma.task.findMany({
    where: { sessionId },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      description: true,
      status: true,
      dependencies: true,
      trace: true,
      workspacePath: true,
      result: true,
    },
  }) as SessionTaskRecord[]

  const { inputs, filesByTaskId, verificationPassed } = toPlanInputs(rows)
  const plan = planTopologicalAcceptOrder(inputs)
  const gitState = inspectProjectGitState(projectDir, session.title, sessionId, opts.execGh)

  const rowById = new Map(rows.map(r => [r.id, r]))
  const summaryTaskIds = [...plan.alreadyAcceptedIds, ...plan.orderedTaskIds]
  const entries = summaryTaskIds
    .map(id => rowById.get(id))
    .filter((r): r is SessionTaskRecord => !!r)
    .map(r => readProofSummaryFromDisk(sessionId, r, filesByTaskId.get(r.id) ?? [], workspaceRoot))

  const prSummaryPreview = formatProofPrSummary({
    sessionId,
    sessionTitle: session.title,
    branchName: gitState.suggestedBranchName,
    baseBranch: gitState.currentBranch ?? undefined,
    entries,
    verificationPassed,
  })

  const readiness = evaluateSessionReviewReadiness({
    phase: session.phase,
    tasks: rows.map(r => ({ id: r.id, status: r.status, result: r.result })),
  })

  return {
    sessionId,
    sessionTitle: session.title,
    projectDir,
    plan,
    git: gitState,
    prSummaryPreview,
    operationPending,
    readiness,
  }
}

function localBranchExists(projectDir: string, branchName: string): boolean {
  try {
    git(['-C', projectDir, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`])
    return true
  } catch {
    return false
  }
}

function listGitDirtyPaths(projectDir: string): string[] {
  const raw = git(['-C', projectDir, 'status', '--porcelain=v1', '-z', '-uall'])
  if (!raw) return []
  const tokens = raw.split('\0').filter(Boolean)
  const paths: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (entry.length < 4) continue
    const statusCode = entry.slice(0, 2)
    const filePath = entry.slice(3)
    if (filePath) paths.push(filePath)
    // Rename / copy entries emit a second NUL-terminated original path token.
    if (statusCode.includes('R') || statusCode.includes('C')) {
      const orig = tokens[++i]
      if (orig) paths.push(orig)
    }
  }
  return paths
}

function stageAcceptedPaths(projectDir: string, touchedFiles: Set<string>): void {
  const dirtyPaths = listGitDirtyPaths(projectDir)
  if (dirtyPaths.length === 0) return
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  const allowed = new Set([...touchedFiles].map(norm))
  // Because `new_branch` prechecked a 100% clean worktree, intersecting with
  // git status automatically skips `.gitignore`-matched paths while guaranteeing
  // only files touched by accepted tasks are staged.
  const toStage = allowed.size > 0
    ? dirtyPaths.filter(p => allowed.has(norm(p)))
    : dirtyPaths
  if (toStage.length > 0) {
    git(['-C', projectDir, 'add', '-A', '--', ...toStage])
  }
}

function extractPrUrl(stdout: string): string | null {
  const match = stdout.match(/https?:\/\/\S+/)
  return match ? match[0].trim() : null
}

/**
 * Accept all eligible pending tasks in strict topological order.
 *
 * When `branchMode === 'new_branch'`:
 * 1. Verifies `projectDir` is a clean Git repository with a valid HEAD and unused branch name.
 * 2. Switches to `git checkout -b <branchName>`.
 * 3. Runs `acceptTask()` per task; if the very first task fails, rolls back to the original branch and deletes the empty branch.
 * 4. Stages strictly the files touched by the accepted tasks and creates a clean commit.
 * 5. Optionally pushes & runs `gh pr create` with the Proof summary (never reverts accepted files on push/PR failure).
 */
export async function acceptAllTasks(
  sessionId: string,
  opts: AcceptAllOptions = {},
): Promise<AcceptAllResult> {
  const branchMode = opts.branchMode ?? 'current'
  const execGh = opts.execGh ?? defaultExecGh
  const workspaceRoot = opts.workspaceRoot || getWorkspaceRoot()

  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: { id: true, title: true, projectDir: true, phase: true },
  })
  if (!session) throw new ReviewActionError('SESSION_NOT_FOUND', '会话不存在')
  const projectDir = session.projectDir?.trim()
  if (!projectDir) throw new ReviewActionError('NO_PROJECT_DIR', '会话未配置项目目录')

  // Precheck workspace consistency & pending journal before touching user repo.
  const metaPath = getWorkspacePaths(sessionId, workspaceRoot).metaPath
  if (existsSync(metaPath)) {
    let meta
    try {
      meta = readMeta(sessionId, workspaceRoot)
    } catch {
      throw new ReviewActionError('WORKSPACE_META_UNREADABLE', '隔离工作区元数据损坏或不可读，拒绝一键合入')
    }
    if (meta.projectDir && !samePath(meta.projectDir, projectDir)) {
      throw new ReviewActionError('PROJECT_MISMATCH', `Workspace belongs to ${meta.projectDir}, session is now ${projectDir}`)
    }
    if (meta.operation && meta.operation.stage !== 'done') {
      throw new ReviewActionError('OPERATION_PENDING', 'Previous review operation is not recovered yet')
    }
  }

  const rows = await prisma.task.findMany({
    where: { sessionId },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      description: true,
      status: true,
      dependencies: true,
      trace: true,
      workspacePath: true,
      result: true,
    },
  }) as SessionTaskRecord[]

  const readiness = evaluateSessionReviewReadiness({
    phase: session.phase,
    tasks: rows.map(r => ({ id: r.id, status: r.status, result: r.result })),
  })
  if (!readiness.isReadyToAccept && !opts.allowEarlyAccept && !opts.force) {
    throw new ReviewActionError(
      'REVIEW_NOT_READY',
      readiness.warningMessage || '当前会话尚未通过全部任务与系统校验，拒绝一键合入（如确认提前合入请显式确认）',
    )
  }

  const { inputs, filesByTaskId, verificationPassed } = toPlanInputs(rows)
  const plan = planTopologicalAcceptOrder(inputs)
  if (plan.orderedTaskIds.length === 0) {
    throw new ReviewActionError('NOTHING_TO_ACCEPT', '当前没有可一键合入的待审任务')
  }

  let createdBranch: string | undefined
  let originalBranch: string | null = null
  let originalHeadSha: string | null = null
  let gitState: ProjectGitState | null = null

  if (branchMode === 'new_branch') {
    gitState = inspectProjectGitState(projectDir, session.title, sessionId, execGh)
    if (!gitState.isGitRepo || !gitState.hasHeadCommit) {
      throw new ReviewActionError('NOT_A_GIT_REPO', '项目目录不是有效的 Git 仓库（或尚无初始提交），请改用「合入当前目录」')
    }
    if (!gitState.isClean) {
      const msg = gitState.dirtyCount < 0
        ? '无法检查当前 Git 工作区状态（可能存在索引锁或仓库异常），请修复后再试或改用「合入当前目录」'
        : `当前 Git 工作区有 ${gitState.dirtyCount} 处未提交改动；创建独立分支前请先提交或暂存，或改用「合入当前目录」`
      throw new ReviewActionError('DIRTY_WORKTREE', msg)
    }
    const candidateName = opts.branchName?.trim() || gitState.suggestedBranchName
    const valid = validateGitBranchName(candidateName)
    if (!valid.ok) {
      throw new ReviewActionError('INVALID_BRANCH_NAME', valid.reason)
    }
    if (localBranchExists(projectDir, valid.name)) {
      throw new ReviewActionError('BRANCH_EXISTS', `本地分支 "${valid.name}" 已存在，请换一个分支名`)
    }
    originalBranch = gitState.currentBranch
    originalHeadSha = git(['-C', projectDir, 'rev-parse', 'HEAD']).trim()
    git(['-C', projectDir, 'checkout', '-b', valid.name])
    createdBranch = valid.name
  }

  const acceptedIds: string[] = []
  const touchedFiles = new Set<string>()
  let recoveryPending = false
  let failedTask: AcceptAllResult['failedTask']

  for (const taskId of plan.orderedTaskIds) {
    try {
      const res = await acceptTask(sessionId, taskId, { force: opts.force === true, workspaceRoot })
      acceptedIds.push(taskId)
      if (res.recoveryPending) recoveryPending = true
      for (const f of filesByTaskId.get(taskId) ?? []) touchedFiles.add(f)
    } catch (err) {
      const code = err instanceof ReviewActionError ? err.code : 'ACCEPT_FAILED'
      const message = err instanceof Error ? err.message : String(err)
      // If nothing has been accepted yet in new_branch mode, undo the empty branch cleanly.
      if (acceptedIds.length === 0 && createdBranch) {
        try {
          if (originalBranch) {
            git(['-C', projectDir, 'checkout', originalBranch])
          } else if (originalHeadSha) {
            git(['-C', projectDir, 'checkout', '--detach', originalHeadSha])
          }
          git(['-C', projectDir, 'branch', '-D', createdBranch])
        } catch {
          // Best-effort branch rollback
        }
        throw err
      }
      failedTask = { taskId, code, message }
      break
    }
  }

  const remainingIds = plan.orderedTaskIds.filter(id => !acceptedIds.includes(id))
  const rowById = new Map(rows.map(r => [r.id, r]))
  const summaryTaskIds = [...plan.alreadyAcceptedIds, ...acceptedIds]
  const entries = summaryTaskIds
    .map(id => rowById.get(id))
    .filter((r): r is SessionTaskRecord => !!r)
    .map(r => readProofSummaryFromDisk(sessionId, r, filesByTaskId.get(r.id) ?? [], workspaceRoot))

  const prSummaryMarkdown = formatProofPrSummary({
    sessionId,
    sessionTitle: session.title,
    branchName: createdBranch,
    baseBranch: originalBranch ?? undefined,
    entries,
    verificationPassed,
  })

  let commitSha: string | null = null
  let committedFiles: string[] = []
  let prUrl: string | null = null
  let prError: string | null = null

  // Commit accepted files onto the new delivery branch (including partial accept so
  // the branch never stays in a dirty state that blocks subsequent retry).
  if (branchMode === 'new_branch' && createdBranch && acceptedIds.length > 0) {
    let commitFailed = false
    try {
      stageAcceptedPaths(projectDir, touchedFiles)
      const staged = git(['-C', projectDir, 'diff', '--cached', '--name-only']).trim()
      committedFiles = staged ? staged.split(/\r?\n/).filter(Boolean) : []
      if (committedFiles.length > 0) {
        const msg = failedTask
          ? `feat(agenthub): partial accept ${acceptedIds.length} task(s) from "${session.title || sessionId.slice(0, 8)}"`
          : (opts.commitMessage?.trim()
              || `feat(agenthub): accept ${acceptedIds.length} task(s) from "${session.title || sessionId.slice(0, 8)}"`)
        git(['-C', projectDir, 'commit', '-m', msg])
        commitSha = git(['-C', projectDir, 'rev-parse', 'HEAD']).trim()
      }
    } catch (err) {
      commitFailed = true
      prError = `分支 ${createdBranch} 已合入文件，但自动 git commit 失败（请检查 pre-commit 钩子或签名配置后手动提交）：${err instanceof Error ? err.message : String(err)}`
    }

    if (!failedTask && !commitFailed && opts.createPr) {
      if (!gitState?.hasRemoteOrigin) {
        prError = '仓库未配置 origin 远端，已保留本地分支并生成 PR 摘要供手动推送'
      } else if (!gitState?.hasGhCli) {
        prError = '未检测到 gh CLI，已保留本地分支并生成 PR 摘要'
      } else {
        try {
          git(['-C', projectDir, 'push', '-u', 'origin', createdBranch])
          const prTitle = opts.prTitle?.trim()
            || `feat: ${session.title || `AgentHub session ${sessionId.slice(0, 8)}`}`
          const out = execGh(
            ['pr', 'create', '--title', prTitle, '--body', prSummaryMarkdown, '--head', createdBranch],
            projectDir,
          )
          prUrl = extractPrUrl(out)
        } catch (err) {
          prError = `推送或创建 PR 失败（本地分支已提交保留）：${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
  }

  return {
    ok: !failedTask,
    partial: Boolean(failedTask && acceptedIds.length > 0),
    acceptedIds,
    remainingIds,
    skippedTasks: plan.skippedTasks,
    recoveryPending,
    branchMode,
    ...(createdBranch ? { branchName: createdBranch } : {}),
    ...(originalBranch !== null ? { baseBranch: originalBranch } : {}),
    commitSha,
    committedFiles,
    prUrl,
    prError,
    prSummaryMarkdown,
    ...(failedTask ? { failedTask } : {}),
  }
}
