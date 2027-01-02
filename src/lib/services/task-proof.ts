/**
 * Proof of Done verifier & persistence (Phase 2.9).
 *
 * Design reference: docs/design/task-execution-contract.md §4
 * Persistence path (v1, zero Prisma schema change):
 *   <AGENTHUB_WORKSPACE_ROOT>/proofs/<sessionId>/<taskId>.json
 */
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'
import {
  auditTaskDiffHygiene,
  type DiffReviewReport,
} from '@/lib/contracts/diff-review-audit'
import { extractJsonCandidates } from '@/lib/contracts/json-extract'
import { detectProjectLintCommands } from '@/lib/contracts/project-lint-gate'
import {
  computeContractHash,
  writeJsonAtomic,
  type TaskContract,
  type TaskContractCommand,
} from '@/lib/contracts/task-contract'
import {
  formatStructuredResultAsJson,
  type StructuredTaskResult,
} from '@/lib/contracts/task-result-channel'
import { isPathSafe } from '@/lib/path-safety'
import { validateAgainstSchema } from '@/lib/services/schema-validator'
import { pickSensitive } from '@/lib/services/sensitive-paths'
import type { DiffAuditTriState } from '@/lib/contracts/diff-audit'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { terminateProcessTree } from '@/lib/adapter/process-tree'
import * as cancellation from '@/lib/cancellation'

function resolveSessionCancelSignal(sessionId?: string): AbortSignal | undefined {
  if (!sessionId) return undefined
  try {
    const fn = (cancellation as { getSessionCancelSignal?: (id: string) => AbortSignal | undefined }).getSessionCancelSignal
    return typeof fn === 'function' ? fn(sessionId) : undefined
  } catch {
    return undefined
  }
}

function checkSessionCancelled(sessionId?: string): boolean {
  if (!sessionId) return false
  try {
    const fn = (cancellation as { isSessionCancelled?: (id: string) => boolean }).isSessionCancelled
    return typeof fn === 'function' ? fn(sessionId) : false
  } catch {
    return false
  }
}

export interface TaskProofDeliverableResult {
  path: string
  kind: 'file' | 'test' | 'command-result'
  required: boolean
  mustChange: boolean
  exists: boolean
  changed: boolean
}

export interface TaskProofCommandResult {
  command: string
  cwd: string
  exitCode: number | null
  durationMs: number
  timedOut?: boolean
  required: boolean
  outputSummary: string
}

export interface TaskProof {
  ok: boolean
  contractHash: string
  diffState: DiffAuditTriState
  deliverables: TaskProofDeliverableResult[]
  commands: TaskProofCommandResult[]
  schema: 'ok' | 'soft_warn' | 'failed' | 'skipped'
  audit: 'pass' | 'violation' | 'audit_unavailable'
  blockedReasons: string[]
  failureReasons: string[]
  reviewAudit?: DiffReviewReport
  resultChannel?: 'mcp' | 'text'
  verifiedAt: string
}

export interface VerifyTaskProofInput {
  contract: TaskContract
  worktree: string
  baseSha: string
  commitSha: string
  result: string
  changedFiles: string[]
  outputSchema?: string | null
  auditStatus?: 'pass' | 'violation' | 'unavailable'
  undeclaredFiles?: string[]
  /** Authoritative structured result submitted via MCP `submit_task_result`, when present. */
  structuredResult?: StructuredTaskResult | null
  /** Optional unified diff text for deterministic hygiene/secret pre-accept audit. */
  diffText?: string
  /** Optional post-change file line counts for monolithic bloat detection. */
  postFileLineCounts?: Readonly<Record<string, number>>
  /** When true, auto-detect and enforce project-native lint/typecheck gates (Phase 2.11 #2). */
  autoProjectLintGate?: boolean
  /** Optional host binary probe override for tests (e.g. `ruff`). */
  hasHostBinary?: (binary: string) => boolean
  /** Optional owning session ID used to wire cancel-on-stop into acceptance commands. */
  sessionId?: string
  /** Optional explicit AbortSignal cancelling in-flight acceptance commands immediately. */
  cancelSignal?: AbortSignal
  commandRunner?: (
    cmd: TaskContractCommand,
    worktree: string,
    opts?: { cancelSignal?: AbortSignal },
  ) => Promise<TaskProofCommandResult>
}

const hostBinaryCache = new Map<string, boolean>()

function defaultHasHostBinary(binary: string): boolean {
  const key = binary.toLowerCase()
  const cached = hostBinaryCache.get(key)
  if (cached !== undefined) return cached
  const probe = process.platform === 'win32' ? 'where.exe' : 'which'
  try {
    const res = spawnSync(probe, [binary], {
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const ok = res.status === 0
    hostBinaryCache.set(key, ok)
    return ok
  } catch {
    hostBinaryCache.set(key, false)
    return false
  }
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const WINDOWS_CMD_WRAPPERS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'vitest', 'jest', 'tsc',
  'vite', 'eslint', 'next', 'playwright', 'tsx', 'prettier', 'biome', 'prisma',
  'rollup', 'esbuild', 'webpack', 'mocha', 'cypress', 'turbo', 'nx',
])

function assertSafeSegment(label: string, value: string): void {
  if (!value || !SAFE_ID_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`Unsafe ${label} for proof path: ${JSON.stringify(value)}`)
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '').toLowerCase()
}

function isSubPath(target: string, root: string): boolean {
  const t = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target)
  const r = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const prefix = r.endsWith(sep) ? r : r + sep
  return t === r || t.startsWith(prefix)
}

function resolveSafeWorktreePath(worktree: string, rel: string): string | null {
  if (!rel || !rel.trim()) return null
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) {
    return null
  }
  const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.some(p => p === '..' || p === '.')) return null
  const full = resolve(worktree, ...parts)
  if (!isSubPath(full, worktree)) return null
  if (!isPathSafe(full, worktree)) return null
  return full
}

/**
 * Extract structured `blocked_reason` / `blockedReason` / `blocked_reasons`
 * from all JSON blocks in `result` (fenced and balanced nested objects in prose).
 * Any non-empty string blocks completion.
 */
export function extractBlockedReasons(result: string): string[] {
  if (!result || typeof result !== 'string') return []
  const reasons = new Set<string>()
  for (const parsed of extractJsonCandidates(result)) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const obj = parsed as Record<string, unknown>
    for (const key of ['blocked_reason', 'blockedReason']) {
      const val = obj[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        reasons.add(val.trim())
      }
    }
    const list = obj.blocked_reasons ?? obj.blockedReasons
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim().length > 0) {
          reasons.add(item.trim())
        }
      }
    }
  }
  return [...reasons]
}

function quoteWinCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '\\"')}"`
}

/**
 * Resolve Windows `.cmd` Node shims (npm, npx, or `<dir>/node_modules/.bin/<tool>.cmd`)
 * to their underlying JS entrypoint so we can invoke `process.execPath` directly
 * with `shell: false`, avoiding cmd.exe quoting corruption and `%VAR%` expansion.
 */
function resolveWindowsDirectJsEntry(command: string, baseName: string, cwdPath: string, worktree: string): string | null {
  const nodeDir = dirname(process.execPath)
  if (baseName === 'npm') {
    const npmCli = join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(npmCli)) return npmCli
  }
  if (baseName === 'npx') {
    const npxCli = join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
    if (existsSync(npxCli)) return npxCli
  }

  const shimCandidates: string[] = []
  if (/\.(cmd|bat)$/i.test(command) && existsSync(command)) {
    shimCandidates.push(resolve(command))
  }
  const seenDirs = new Set<string>()
  for (const dir of [cwdPath, resolve(worktree), process.cwd()]) {
    const key = dir.toLowerCase()
    if (seenDirs.has(key)) continue
    seenDirs.add(key)
    const binShim = join(dir, 'node_modules', '.bin', `${baseName}.cmd`)
    if (existsSync(binShim)) shimCandidates.push(binShim)
  }

  for (const shimPath of shimCandidates) {
    try {
      const content = readFileSync(shimPath, 'utf8')
      const match = content.match(/["']%dp0%\\([^"'\r\n]+\.(?:m?js|cjs))["']/i)
      if (!match) continue
      const jsPath = resolve(dirname(shimPath), match[1])
      if (existsSync(jsPath)) return jsPath
    } catch {
      // Fall through to cmd.exe wrapper
    }
  }
  return null
}

export async function runContractAcceptanceCommand(
  cmd: TaskContractCommand,
  worktree: string,
  opts?: { cancelSignal?: AbortSignal },
): Promise<TaskProofCommandResult> {
  const displayCmd = [cmd.command, ...cmd.args].join(' ').trim()
  const cancelSignal = opts?.cancelSignal
  if (cancelSignal?.aborted) {
    return {
      command: displayCmd,
      cwd: cmd.cwd || '.',
      exitCode: -1,
      durationMs: 0,
      required: cmd.required,
      outputSummary: '会话已取消，跳过验收命令',
    }
  }
  const cwdPath = (!cmd.cwd || cmd.cwd === '.')
    ? resolve(worktree)
    : resolveSafeWorktreePath(worktree, cmd.cwd)

  if (!cwdPath || !existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
    return {
      command: displayCmd,
      cwd: cmd.cwd || '.',
      exitCode: -1,
      durationMs: 0,
      required: cmd.required,
      outputSummary: `验收命令工作目录不存在或越界: ${cmd.cwd || '.'}`,
    }
  }

  // Reject unsafe shell metacharacters in command binary / control chars in args before spawning.
  if (/[;&|`$<>\r\n\0]/.test(cmd.command) || cmd.args.some(a => /[\r\n\0]/.test(a))) {
    return {
      command: displayCmd,
      cwd: cmd.cwd || '.',
      exitCode: -1,
      durationMs: 0,
      required: cmd.required,
      outputSummary: '验收命令包含非法控制字符，拒绝执行',
    }
  }

  const baseName = cmd.command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
  const isWinBatchFile = /\.(?:cmd|bat)$/i.test(cmd.command)
  const hasLocalBinShim = process.platform === 'win32'
    && (existsSync(join(cwdPath, 'node_modules', '.bin', `${baseName}.cmd`))
      || existsSync(join(resolve(worktree), 'node_modules', '.bin', `${baseName}.cmd`)))
  const needsWindowsWrapper = process.platform === 'win32'
    && cmd.command !== process.execPath
    && (WINDOWS_CMD_WRAPPERS.has(baseName) || isWinBatchFile || hasLocalBinShim)

  const directJsEntry = needsWindowsWrapper
    ? resolveWindowsDirectJsEntry(cmd.command, baseName, cwdPath, worktree)
    : null
  const useCmdShim = needsWindowsWrapper && !directJsEntry

  if (useCmdShim && (/[%&|<>^]/.test(cmd.command) || cmd.args.some(a => /[%&|<>^]/.test(a)))) {
    return {
      command: displayCmd,
      cwd: cmd.cwd || '.',
      exitCode: -1,
      durationMs: 0,
      required: cmd.required,
      outputSummary: '验收命令在 Windows cmd 包装模式下包含禁止的元字符或环境变量展开符（%），拒绝执行',
    }
  }

  const spawnBin = directJsEntry
    ? process.execPath
    : useCmdShim
      ? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe')
      : cmd.command
  const cmdLine = useCmdShim
    ? [cmd.command, ...cmd.args].map(quoteWinCmdArg).join(' ').trim()
    : ''
  const spawnArgs = directJsEntry
    ? [directJsEntry, ...cmd.args]
    : useCmdShim
      ? ['/d', '/s', '/c', `"${cmdLine}"`]
      : cmd.args

  const timeoutMs = cmd.timeoutMs > 0 ? cmd.timeoutMs : 120_000
  const startedAt = Date.now()
  const proofTmpDir = mkdtempSync(join(tmpdir(), 'agenthub-proof-'))
  const isPytest = baseName === 'pytest' || cmd.args.some(a => a === 'pytest')
  const hasExplicitBasetemp = cmd.args.some(a => a === '--basetemp' || a.startsWith('--basetemp='))
  const pytestAddOpts = isPytest
    ? [
        process.env.PYTEST_ADDOPTS,
        '-p no:cacheprovider',
        ...(hasExplicitBasetemp ? [] : [`--basetemp="${join(proofTmpDir, 'basetemp').replace(/\\/g, '/')}"`]),
      ].filter(Boolean).join(' ')
    : process.env.PYTEST_ADDOPTS

  return new Promise<TaskProofCommandResult>(resolvePromise => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let cancelled = false
    let abortReason: string | undefined
    let settled = false

    const child = spawn(spawnBin, spawnArgs, {
      cwd: cwdPath,
      shell: false,
      windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : {}),
      ...(useCmdShim ? { windowsVerbatimArguments: true } : {}),
      env: buildSanitizedChildEnv({
        CI: 'true',
        PYTHONIOENCODING: 'utf-8',
        TMP: proofTmpDir,
        TEMP: proofTmpDir,
        TMPDIR: proofTmpDir,
        ...(pytestAddOpts ? { PYTEST_ADDOPTS: pytestAddOpts } : {}),
      }),
    })

    const appendCap = (current: string, chunk: Buffer | string): string => {
      if (current.length >= 4000) return current
      return (current + chunk.toString()).slice(0, 4000)
    }

    child.stdout?.on('data', chunk => { stdout = appendCap(stdout, chunk) })
    child.stderr?.on('data', chunk => { stderr = appendCap(stderr, chunk) })

    let settleFallbackTimer: ReturnType<typeof setTimeout> | undefined
    let treeKillPromise: Promise<void> | null = null

    const killTreeOnce = (): Promise<void> => {
      if (!treeKillPromise) {
        treeKillPromise = child.pid
          ? terminateProcessTree(child.pid).catch(() => {})
          : Promise.resolve()
      }
      return treeKillPromise
    }

    const abortRun = (reason: string, markTimedOut: boolean) => {
      if (settled) return
      abortReason = reason
      if (markTimedOut) timedOut = true
      else cancelled = true
      // Destroy stdio pipes so grandchildren inheriting stdout/stderr cannot keep
      // the `close` event open indefinitely after the root process is killed.
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
      const forceResolve = () => finish(null, reason)
      if (!settleFallbackTimer) {
        settleFallbackTimer = setTimeout(forceResolve, 5_000)
      }
      // Kill root child immediately so its CWD handle releases, then sweep descendants.
      const waitChildExit = (child.exitCode !== null || child.signalCode !== null)
        ? Promise.resolve()
        : new Promise<void>(resolveExit => {
            child.once('exit', () => resolveExit())
            child.once('close', () => resolveExit())
          })
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* group already gone */ }
      }
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      void Promise.all([waitChildExit, killTreeOnce()]).finally(() => {
        forceResolve()
      })
    }

    const onCancelAbort = () => {
      abortRun('会话已取消，已终止验收命令', false)
    }
    if (cancelSignal) {
      if (cancelSignal.aborted) {
        onCancelAbort()
      } else {
        cancelSignal.addEventListener('abort', onCancelAbort, { once: true })
      }
    }

    const timer = setTimeout(() => {
      abortRun(`验收命令超时 (${timeoutMs}ms)`, true)
    }, timeoutMs)

    const finish = (exitCode: number | null, errText?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (settleFallbackTimer) clearTimeout(settleFallbackTimer)
      cancelSignal?.removeEventListener('abort', onCancelAbort)
      try { rmSync(proofTmpDir, { recursive: true, force: true }) } catch { /* best effort */ }
      const durationMs = Date.now() - startedAt
      const combined = [errText ?? abortReason, stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, 1000)
      resolvePromise({
        command: displayCmd,
        cwd: cmd.cwd || '.',
        exitCode: timedOut || cancelled ? null : exitCode,
        durationMs,
        ...(timedOut ? { timedOut: true } : {}),
        required: cmd.required,
        outputSummary: combined,
      })
    }

    child.once('error', err => {
      finish(-1, err.message)
    })
    child.once('close', code => {
      // Ensure no background child spawned by the test runner survives in the worktree.
      void killTreeOnce().finally(() => finish(code))
    })
  })
}

export async function verifyTaskProof(input: VerifyTaskProofInput): Promise<TaskProof> {
  const {
    contract,
    worktree,
    baseSha,
    commitSha,
    result,
    changedFiles,
    outputSchema,
    auditStatus = 'pass',
    undeclaredFiles = [],
    structuredResult = null,
    commandRunner = runContractAcceptanceCommand,
  } = input
  void baseSha
  void commitSha

  const contractHash = computeContractHash(contract)
  const failureReasons: string[] = []

  // 1. Tri-state diff classification
  const diffState: DiffAuditTriState = auditStatus === 'unavailable'
    ? 'audit_unavailable'
    : changedFiles.length === 0
      ? 'no_change'
      : 'changed'

  let audit: TaskProof['audit'] = 'pass'
  if (auditStatus === 'unavailable') {
    audit = 'audit_unavailable'
    failureReasons.push('工作区差异审计不可用（audit_unavailable），需重试测量')
  } else if (auditStatus === 'violation' || pickSensitive(undeclaredFiles).length > 0 || undeclaredFiles.length > 0) {
    audit = 'violation'
    failureReasons.push(`文件边界审计未通过（未声明或敏感文件变更: ${undeclaredFiles.join(', ') || 'violation'}）`)
  }

  if (diffState === 'no_change' && !contract.acceptance.allowNoChange) {
    failureReasons.push('任务未产生任何文件变更（no_change），且契约不允许零变更（allowNoChange=false）')
  }

  // 2. Deliverables existence & mustChange verification
  const changedSet = new Set(changedFiles.map(normalizePath))
  const deliverables: TaskProofDeliverableResult[] = []
  for (const d of contract.deliverables) {
    let exists = false
    if (d.kind === 'command-result') {
      exists = true
    } else {
      const full = resolveSafeWorktreePath(worktree, d.path)
      if (full && existsSync(full)) {
        try {
          const lstat = lstatSync(full)
          if (!lstat.isSymbolicLink() && statSync(full).isFile()) {
            exists = true
          }
        } catch {
          exists = false
        }
      }
    }
    const changed = changedSet.has(normalizePath(d.path))
    deliverables.push({
      path: d.path,
      kind: d.kind,
      required: d.required,
      mustChange: d.mustChange,
      exists,
      changed,
    })

    if (d.required && !exists) {
      failureReasons.push(`必需交付文件不存在: ${d.path}`)
    } else if (d.mustChange && !changed && !contract.acceptance.allowNoChange) {
      failureReasons.push(`交付文件未在本次任务 diff 中发生变更: ${d.path}`)
    }
  }

  // 3. Structured blocked_reason check (MCP side-channel is authoritative when present)
  const blockedReasons = structuredResult
    ? (structuredResult.blockedReason.trim() ? [structuredResult.blockedReason.trim()] : [])
    : extractBlockedReasons(result)
  if (blockedReasons.length > 0) {
    failureReasons.push(`Agent 报告任务阻塞（blocked_reason 非空）: ${blockedReasons.join('；')}`)
  }

  // 4. Schema check (prefer MCP structured payload when submitted; fall back to prose JSON)
  let schema: TaskProof['schema'] = 'skipped'
  if (contract.acceptance.schemaMode !== 'none' && outputSchema) {
    const channelRes = structuredResult
      ? validateAgainstSchema(formatStructuredResultAsJson(structuredResult), outputSchema)
      : null
    const schemaRes = channelRes?.valid ? channelRes : validateAgainstSchema(result, outputSchema)
    if (schemaRes.valid) {
      schema = 'ok'
    } else if (contract.acceptance.schemaMode === 'hard') {
      schema = 'failed'
      failureReasons.push(`结构化产出未通过契约硬校验: ${schemaRes.message}`)
    } else {
      schema = 'soft_warn'
    }
  }

  // 5. Deterministic diff hygiene & secret-leak audit (Phase 2.11 #2)
  const reviewAudit: DiffReviewReport | undefined = typeof input.diffText === 'string' && input.diffText.length > 0
    ? auditTaskDiffHygiene({
        diff: input.diffText,
        files: changedFiles,
        postFileLineCounts: input.postFileLineCounts,
      })
    : undefined
  if (reviewAudit?.verdict === 'block') {
    const blockers = reviewAudit.findings
      .filter(f => f.severity === 'error')
      .map(f => `${f.file}${f.line ? `:${f.line}` : ''} ${f.message}`)
    failureReasons.push(`静态审阅拦截高风险代码：${blockers.join('；')}`)
  }

  // 6. Execute acceptance commands + optional project-native lint/typecheck gates in the task worktree
  const effectiveCancelSignal = input.cancelSignal ?? resolveSessionCancelSignal(input.sessionId)
  const autoLintCommands = input.autoProjectLintGate && diffState === 'changed'
    ? detectProjectLintCommands({
        worktree,
        changedFiles,
        existingCommands: contract.acceptance.commands,
        hasHostBinary: input.hasHostBinary ?? defaultHasHostBinary,
      })
    : []
  const commandsToRun = [...contract.acceptance.commands, ...autoLintCommands]

  const commands: TaskProofCommandResult[] = []
  if (diffState !== 'audit_unavailable') {
    for (const cmd of commandsToRun) {
      if (effectiveCancelSignal?.aborted || checkSessionCancelled(input.sessionId)) {
        failureReasons.push('会话已取消，中止验收命令')
        break
      }
      const outcome = await commandRunner(cmd, worktree, { cancelSignal: effectiveCancelSignal })
      commands.push(outcome)
      if (cmd.required && outcome.exitCode !== 0) {
        const codeDesc = outcome.timedOut ? 'TIMEOUT' : String(outcome.exitCode)
        const snippet = outcome.outputSummary ? ` — ${outcome.outputSummary.slice(0, 240)}` : ''
        failureReasons.push(`验收命令失败 [${outcome.command}] (exit=${codeDesc})${snippet}`)
      }
    }
  }

  return {
    ok: failureReasons.length === 0,
    contractHash,
    diffState,
    deliverables,
    commands,
    schema,
    audit,
    blockedReasons,
    failureReasons,
    ...(reviewAudit ? { reviewAudit } : {}),
    resultChannel: structuredResult ? 'mcp' : 'text',
    verifiedAt: new Date().toISOString(),
  }
}

export function getProofFilePath(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): string {
  assertSafeSegment('sessionId', sessionId)
  assertSafeSegment('taskId', taskId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'proofs', sessionId, `${taskId}.json`)
}

export function computeProofHash(proof: TaskProof): string {
  return createHash('sha256').update(JSON.stringify(proof)).digest('hex')
}

export function saveTaskProof(
  sessionId: string,
  taskId: string,
  proof: TaskProof,
  workspaceRoot?: string,
): { path: string; hash: string } {
  const path = getProofFilePath(sessionId, taskId, workspaceRoot)
  const hash = computeProofHash(proof)
  writeJsonAtomic(path, proof)
  return { path, hash }
}

export function loadTaskProof(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): TaskProof | null {
  const path = getProofFilePath(sessionId, taskId, workspaceRoot)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8')) as TaskProof
}
