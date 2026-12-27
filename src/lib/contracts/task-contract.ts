/**
 * Authoritative TaskContract definition, canonical hashing, and workspace persistence.
 *
 * Design reference: docs/design/task-execution-contract.md §3
 * Persistence path (v1, zero Prisma schema change):
 *   <AGENTHUB_WORKSPACE_ROOT>/contracts/<sessionId>/<taskId>.json
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { getWorkspaceRoot } from './workspace-config'
import { isVerificationTaskId } from './verification-spec'
import { MAX_CORRECTION_RETRIES } from './state-machine-spec'

export function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const payload = JSON.stringify(data, null, 2) + '\n'
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, payload, 'utf8')
    try {
      fsyncSync(fd)
    } catch {
      // fsync may be unsupported on some virtual/temp filesystems
    }
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      // Windows NTFS rename over an existing file can transiently EPERM under concurrent readers.
      writeFileSync(file, payload, 'utf8')
      try { unlinkSync(tmp) } catch { /* ignore */ }
      return
    }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

export interface TaskContractDeliverable {
  path: string
  kind: 'file' | 'test' | 'command-result'
  required: boolean
  mustChange: boolean
}

export interface TaskContractCommand {
  cwd: string
  command: string
  args: string[]
  timeoutMs: number
  required: boolean
}

export interface TaskContract {
  version: 1
  taskId: string
  requirementIds: string[]

  intent: {
    goal: string
    nonGoals: string[]
  }

  capabilities: {
    requiredTools: string[]
    allowedPaths: string[]
    /** Optional directory scopes (`dir/**`) for allowed extra outputs beyond declaredPaths. */
    allowedScopes?: string[]
    allowNetwork: boolean
    allowBackgroundProcesses: boolean
  }

  deliverables: TaskContractDeliverable[]

  acceptance: {
    commands: TaskContractCommand[]
    schemaMode: 'hard' | 'soft' | 'none'
    allowNoChange: boolean
  }

  budget: {
    maxCorrections: number
    deadlineMs: number
  }

  cleanup: {
    worktree: boolean
    terminateProcesses: boolean
  }
}

export interface ContractTraceRef {
  contractId: string
  hash: string
  version: number
  path?: string
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function assertSafeSegment(label: string, value: string): void {
  if (!value || !SAFE_ID_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`Unsafe ${label} for contract path: ${JSON.stringify(value)}`)
  }
}

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalSort)
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalSort(record[key])
    }
    return sorted
  }
  return value
}

export function canonicalizeContract(contract: TaskContract): string {
  return JSON.stringify(canonicalSort(contract))
}

export function computeContractHash(contract: TaskContract): string {
  return createHash('sha256').update(canonicalizeContract(contract)).digest('hex')
}

export function getContractFilePath(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): string {
  assertSafeSegment('sessionId', sessionId)
  assertSafeSegment('taskId', taskId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'contracts', sessionId, `${taskId}.json`)
}

export function isValidTaskContract(value: unknown): value is TaskContract {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const c = value as Record<string, unknown>
  if (c.version !== 1) return false
  if (typeof c.taskId !== 'string' || !c.taskId) return false
  if (!Array.isArray(c.requirementIds)) return false
  if (!c.intent || typeof c.intent !== 'object') return false
  if (!c.capabilities || typeof c.capabilities !== 'object') return false
  const caps = c.capabilities as Record<string, unknown>
  if (caps.allowedScopes !== undefined) {
    if (!Array.isArray(caps.allowedScopes) || caps.allowedScopes.some(s => typeof s !== 'string')) return false
  }
  if (!Array.isArray(c.deliverables)) return false
  if (!c.acceptance || typeof c.acceptance !== 'object') return false
  if (!c.budget || typeof c.budget !== 'object') return false
  if (!c.cleanup || typeof c.cleanup !== 'object') return false
  const acc = c.acceptance as Record<string, unknown>
  if (!Array.isArray(acc.commands)) return false
  if (acc.schemaMode !== 'hard' && acc.schemaMode !== 'soft' && acc.schemaMode !== 'none') return false
  if (typeof acc.allowNoChange !== 'boolean') return false
  return true
}

export function saveTaskContract(
  sessionId: string,
  contract: TaskContract,
  workspaceRoot?: string,
): { path: string; hash: string } {
  const path = getContractFilePath(sessionId, contract.taskId, workspaceRoot)
  const hash = computeContractHash(contract)
  writeJsonAtomic(path, contract)
  return { path, hash }
}

export function loadTaskContract(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): TaskContract | null {
  const path = getContractFilePath(sessionId, taskId, workspaceRoot)
  if (!existsSync(path)) return null
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isValidTaskContract(parsed)) {
    throw new Error(`Invalid TaskContract structure at ${path}`)
  }
  return parsed
}

export type VerifyContractResult =
  | { ok: true; contract: TaskContract; hash: string; path: string }
  | { ok: false; code: 'CONTRACT_MISSING' | 'CONTRACT_TAMPERED' | 'CONTRACT_INVALID'; reason: string }

export function verifyStoredTaskContract(
  sessionId: string,
  taskId: string,
  expectedHash?: string,
  workspaceRoot?: string,
): VerifyContractResult {
  let path: string
  try {
    path = getContractFilePath(sessionId, taskId, workspaceRoot)
  } catch (err) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      reason: err instanceof Error ? err.message : String(err),
    }
  }

  if (!existsSync(path)) {
    return {
      ok: false,
      code: 'CONTRACT_MISSING',
      reason: `未找到任务契约文件：${path}`,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      reason: `任务契约 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (!isValidTaskContract(parsed) || parsed.taskId !== taskId) {
    return {
      ok: false,
      code: 'CONTRACT_INVALID',
      reason: `任务契约结构不合法或 taskId 不匹配：${taskId}`,
    }
  }

  const actualHash = computeContractHash(parsed)
  if (expectedHash && actualHash !== expectedHash) {
    return {
      ok: false,
      code: 'CONTRACT_TAMPERED',
      reason: `任务契约哈希不匹配（expected=${expectedHash.slice(0, 12)}, actual=${actualHash.slice(0, 12)}），拒绝执行`,
    }
  }

  return { ok: true, contract: parsed, hash: actualHash, path }
}

/** Extract the latest `contract` event recorded in Task.trace, if any. */
export function extractContractTrace(traceRaw: string | null | undefined): ContractTraceRef | null {
  if (!traceRaw) return null
  try {
    const entries = JSON.parse(traceRaw) as Array<{
      event?: string
      contractId?: string
      hash?: string
      version?: number
      path?: string
      contract?: ContractTraceRef
    }>
    if (!Array.isArray(entries)) return null
    for (let i = entries.length - 1; i >= 0; i--) {
      const item = entries[i]
      if (item?.event !== 'contract') continue
      if (item.contract && typeof item.contract.hash === 'string') {
        return item.contract
      }
      if (typeof item.hash === 'string') {
        return {
          contractId: item.contractId || '',
          hash: item.hash,
          version: item.version ?? 1,
          path: item.path,
        }
      }
    }
  } catch {
    return null
  }
  return null
}

function parseStringList(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$/i

/**
 * Derive a deterministic runtime contract for tasks created without a stored
 * contract file (e.g. system verification tasks or legacy test fixtures).
 */
export function deriveTaskContractFromTask(task: {
  id: string
  description: string
  declaredFiles?: string | string[] | null
  outputSchema?: string | null
  maxCorrections?: number
}): TaskContract {
  const files = Array.isArray(task.declaredFiles)
    ? task.declaredFiles
    : parseStringList(task.declaredFiles)
  const isVerify = isVerificationTaskId(task.id)
  const hasFiles = files.length > 0 && !isVerify

  return {
    version: 1,
    taskId: task.id,
    requirementIds: [],
    intent: {
      goal: task.description,
      nonGoals: isVerify ? ['不得修改任何源码或文档文件'] : [],
    },
    capabilities: {
      requiredTools: hasFiles ? ['Read', 'Write'] : ['Read'],
      allowedPaths: files,
      allowNetwork: false,
      allowBackgroundProcesses: false,
    },
    deliverables: files.map(p => ({
      path: p,
      kind: TEST_FILE_RE.test(p) ? 'test' : 'file',
      required: true,
      mustChange: true,
    })),
    acceptance: {
      commands: [],
      schemaMode: task.outputSchema ? 'soft' : 'none',
      allowNoChange: !hasFiles,
    },
    budget: {
      maxCorrections: task.maxCorrections ?? MAX_CORRECTION_RETRIES,
      deadlineMs: 15 * 60 * 1000,
    },
    cleanup: {
      worktree: true,
      terminateProcesses: true,
    },
  }
}
