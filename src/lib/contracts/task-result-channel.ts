/**
 * Structured task result independent side-channel (Phase 2.10 P0).
 *
 * Pure L0 contract module (zero DB / subprocess / upper-layer dependencies).
 * Decouples machine-read completion metadata (`implementedFiles`, `blockedReason`,
 * `blockedTargets`, `summary`) from free-form prose replies.
 *
 * Persistence path (v1, zero Prisma schema change):
 *   <AGENTHUB_WORKSPACE_ROOT>/proofs/<sessionId>/<taskId>.result.json
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { writeJsonAtomic } from './task-contract'
import { getWorkspaceRoot } from './workspace-config'
import {
  VERIFY_RESULT_FAIL,
  VERIFY_RESULT_PASS,
  VERIFY_TARGETS_PREFIX,
  TARGETS_LINE_RE,
  markerValue,
} from './verification-spec'

export interface StructuredBlockedTarget {
  taskId?: string
  files?: string[]
  reason: string
}

export interface StructuredTaskResult {
  version: 1
  sessionId: string
  taskId: string
  agentName: string
  status: 'completed' | 'blocked'
  summary: string
  implementedFiles: string[]
  blockedReason: string
  blockedTargets: StructuredBlockedTarget[]
  verificationNotes?: string
  /** Authoritative verdict submitted by `verify-*` system verification tasks via MCP. */
  verifyResult?: 'PASS' | 'FAIL'
  submittedAt: string
}

export interface SubmitTaskResultInput {
  sessionId: string
  taskId: string
  agentName: string
  status?: 'completed' | 'blocked'
  summary: string
  implementedFiles?: string[]
  blockedReason?: string
  blockedTargets?: Array<{
    taskId?: string
    files?: string[]
    reason?: string
  }>
  verificationNotes?: string
  verifyResult?: 'PASS' | 'FAIL' | string
}

export type ValidateTaskResultOutcome =
  | { ok: true; value: StructuredTaskResult }
  | { ok: false; error: string }

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isSafeSegment(value: string): boolean {
  return Boolean(value && SAFE_ID_RE.test(value) && value !== '.' && value !== '..')
}

function assertSafeSegment(label: string, value: string): void {
  if (!isSafeSegment(value)) {
    throw new Error(`Unsafe ${label} for task result channel path: ${JSON.stringify(value)}`)
  }
}

function isSafeRelativeFilePath(raw: string): boolean {
  const s = raw.trim().replace(/\\/g, '/')
  if (!s || isAbsolute(s) || s.startsWith('/') || /^[A-Za-z]:/.test(s) || /^\/\//.test(s)) {
    return false
  }
  const parts = s.replace(/^\.\//, '').split('/').filter(Boolean)
  return parts.length > 0 && !parts.some(p => p === '.' || p === '..')
}

function normalizeRelativeFileList(files: string[] | undefined): { ok: true; files: string[] } | { ok: false; error: string } {
  if (!files || files.length === 0) return { ok: true, files: [] }
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of files) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (!isSafeRelativeFilePath(trimmed)) {
      return { ok: false, error: `非法相对文件路径（禁止绝对路径或 .. 穿越）：${trimmed}` }
    }
    const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return { ok: true, files: out }
}

/**
 * Validate and normalize a structured task result submission before persistence.
 */
export function validateAndNormalizeTaskResult(input: SubmitTaskResultInput): ValidateTaskResultOutcome {
  if (!isSafeSegment(input.sessionId)) {
    return { ok: false, error: '缺少合法的 sessionId，无法提交任务结果' }
  }
  if (!isSafeSegment(input.taskId)) {
    return { ok: false, error: '当前会话未绑定合法 taskId（非任务执行上下文），无法调用 submit_task_result' }
  }

  const summary = (input.summary || '').trim()
  if (!summary) {
    return { ok: false, error: 'summary 不能为空，请简要说明任务产出或阻塞情况' }
  }

  const blockedReason = (input.blockedReason || '').trim()
  const rawStatus = input.status ?? (blockedReason ? 'blocked' : 'completed')
  if (rawStatus === 'blocked' && !blockedReason) {
    return { ok: false, error: 'status="blocked" 时必须填写非空 blocked_reason 说明具体阻塞原因' }
  }
  const status: 'completed' | 'blocked' = blockedReason ? 'blocked' : rawStatus

  const filesRes = normalizeRelativeFileList(input.implementedFiles)
  if (!filesRes.ok) return filesRes

  const blockedTargets: StructuredBlockedTarget[] = []
  for (const item of input.blockedTargets ?? []) {
    if (!item || typeof item !== 'object') continue
    const taskId = typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId.trim() : undefined
    const reason = typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : blockedReason
    const targetFilesRes = normalizeRelativeFileList(item.files)
    if (!targetFilesRes.ok) return targetFilesRes
    if (!taskId && targetFilesRes.files.length === 0) continue
    blockedTargets.push({
      ...(taskId ? { taskId } : {}),
      ...(targetFilesRes.files.length > 0 ? { files: targetFilesRes.files } : {}),
      reason: reason || '上游产出与契约不一致',
    })
  }

  const verificationNotes = input.verificationNotes?.trim() || undefined
  let verifyResult: 'PASS' | 'FAIL' | undefined
  if (typeof input.verifyResult === 'string' && input.verifyResult.trim()) {
    const upper = input.verifyResult.trim().toUpperCase()
    if (upper !== 'PASS' && upper !== 'FAIL') {
      return { ok: false, error: `verify_result 只能为 PASS 或 FAIL，收到：${input.verifyResult}` }
    }
    verifyResult = upper
  }

  return {
    ok: true,
    value: {
      version: 1,
      sessionId: input.sessionId.trim(),
      taskId: input.taskId.trim(),
      agentName: (input.agentName || 'unknown').trim(),
      status,
      summary: summary.slice(0, 4000),
      implementedFiles: filesRes.files,
      blockedReason: blockedReason.slice(0, 2000),
      blockedTargets,
      ...(verificationNotes ? { verificationNotes: verificationNotes.slice(0, 2000) } : {}),
      ...(verifyResult ? { verifyResult } : {}),
      submittedAt: new Date().toISOString(),
    },
  }
}

export function getTaskResultChannelPath(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): string {
  assertSafeSegment('sessionId', sessionId)
  assertSafeSegment('taskId', taskId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'proofs', sessionId, `${taskId}.result.json`)
}

export function saveStructuredTaskResult(
  result: StructuredTaskResult,
  workspaceRoot?: string,
): { path: string } {
  const path = getTaskResultChannelPath(result.sessionId, result.taskId, workspaceRoot)
  writeJsonAtomic(path, result)
  return { path }
}

export function loadStructuredTaskResult(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): StructuredTaskResult | null {
  if (!isSafeSegment(sessionId) || !isSafeSegment(taskId)) return null
  const path = getTaskResultChannelPath(sessionId, taskId, workspaceRoot)
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StructuredTaskResult> | null
    if (!raw || typeof raw !== 'object' || raw.version !== 1) return null
    if (raw.sessionId !== sessionId || raw.taskId !== taskId) return null
    if (raw.status !== 'completed' && raw.status !== 'blocked') return null
    return {
      version: 1,
      sessionId: raw.sessionId,
      taskId: raw.taskId,
      agentName: typeof raw.agentName === 'string' ? raw.agentName : '',
      status: raw.status,
      summary: typeof raw.summary === 'string' ? raw.summary : '',
      implementedFiles: Array.isArray(raw.implementedFiles)
        ? raw.implementedFiles.filter((f): f is string => typeof f === 'string')
        : [],
      blockedReason: typeof raw.blockedReason === 'string' ? raw.blockedReason : '',
      blockedTargets: Array.isArray(raw.blockedTargets)
        ? raw.blockedTargets.filter((t): t is StructuredBlockedTarget => !!t && typeof t === 'object' && typeof t.reason === 'string')
        : [],
      ...(typeof raw.verificationNotes === 'string' && raw.verificationNotes.trim()
        ? { verificationNotes: raw.verificationNotes.trim() }
        : {}),
      ...(raw.verifyResult === 'PASS' || raw.verifyResult === 'FAIL'
        ? { verifyResult: raw.verifyResult }
        : {}),
      submittedAt: typeof raw.submittedAt === 'string' ? raw.submittedAt : '',
    }
  } catch {
    return null
  }
}

export function clearStructuredTaskResult(
  sessionId: string,
  taskId: string,
  workspaceRoot?: string,
): void {
  if (!isSafeSegment(sessionId) || !isSafeSegment(taskId)) return
  try {
    const path = getTaskResultChannelPath(sessionId, taskId, workspaceRoot)
    if (existsSync(path)) rmSync(path, { force: true })
  } catch {
    // Best effort cleanup before retry/reset
  }
}

/**
 * Serialize a structured channel payload into canonical snake_case JSON so
 * contract `outputSchema` validators can check it without parsing Markdown prose.
 */
export function formatStructuredResultAsJson(result: StructuredTaskResult): string {
  return JSON.stringify({
    status: result.status,
    summary: result.summary,
    implemented_files: result.implementedFiles,
    blocked_reason: result.blockedReason,
    blocked_targets: result.blockedTargets,
    ...(result.verificationNotes ? { verification_notes: result.verificationNotes } : {}),
    ...(result.verifyResult ? { verify_result: result.verifyResult } : {}),
  })
}

/**
 * Reconcile a `verify-*` system verification task's raw text output with its
 * authoritative MCP `submit_task_result` payload (`verify_result` / `blocked_targets`).
 *
 * Keeps human-readable body text while appending canonical `VERIFY_TARGETS` and
 * `VERIFY_RESULT: PASS|FAIL` lines so downstream gates (`evaluateSystemVerification`,
 * `enforceSystemVerification`, `resetUpstreamForVerificationFailure`) stay 100%
 * compatible with both MCP structured submissions and legacy plain-text markers.
 */
export function applyStructuredVerifyResultToText(
  rawResult: string,
  structured: StructuredTaskResult | null | undefined,
): string {
  if (!structured) return rawResult
  const explicitVerdict: 'PASS' | 'FAIL' | null = structured.verifyResult
    ?? (structured.status === 'blocked' || structured.blockedReason || structured.blockedTargets.length > 0 ? 'FAIL' : null)
  if (!explicitVerdict) return rawResult

  const bodyLines = (rawResult || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => {
      const trimmed = line.trim()
      if (!trimmed) return true
      if (markerValue(trimmed) !== null) return false
      if (/^`?VERIFY_RESULT\b/i.test(trimmed)) return false
      if (TARGETS_LINE_RE.test(trimmed)) return false
      return true
    })

  const body = bodyLines.join('\n').trim()
    || [structured.summary, structured.verificationNotes].filter(Boolean).join('\n').trim()

  const trailer: string[] = []
  if (explicitVerdict === 'FAIL' && structured.blockedTargets.length > 0) {
    const failedTasks = structured.blockedTargets.map(t => ({
      ...(t.taskId ? { taskId: t.taskId } : {}),
      ...(t.files && t.files.length > 0 ? { files: t.files } : {}),
      reason: t.reason,
    }))
    trailer.push(`${VERIFY_TARGETS_PREFIX} ${JSON.stringify({ failedTasks })}`)
  }
  trailer.push(explicitVerdict === 'PASS' ? VERIFY_RESULT_PASS : VERIFY_RESULT_FAIL)

  return body ? `${body}\n${trailer.join('\n')}` : trailer.join('\n')
}
