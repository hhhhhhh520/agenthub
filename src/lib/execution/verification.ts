/**
 * System-verification contract (frozen 2026-11-19, docs/TODO-NEXT Phase 2.7).
 *
 * The verification agent must end its result with one machine marker on the
 * last non-empty line:
 *
 *   VERIFY_RESULT: PASS
 *   VERIFY_RESULT: FAIL
 *
 * Body prose and per-item conclusions never participate. Repeated markers with
 * the same value are allowed (the last one wins); conflicting markers, missing
 * markers and malformed markers all fail closed. U14 and legacy share this
 * parser and the completion gate that uses it.
 */

export const VERIFY_RESULT_PASS = 'VERIFY_RESULT: PASS'
export const VERIFY_RESULT_FAIL = 'VERIFY_RESULT: FAIL'
export const VERIFY_TARGETS_PREFIX = 'VERIFY_TARGETS:'

const MARKER_RE = /^VERIFY_RESULT: (PASS|FAIL)$/
const TARGETS_LINE_RE = /^VERIFY_TARGETS:\s*(.*)$/i
const MALFORMED_FINAL_RE = /VERIFY_RESULT/i

export type VerifyResultStatus = 'pass' | 'fail'
export type VerifyResultReason = 'missing' | 'malformed' | 'conflict'

export interface VerifyResultParse {
  status: VerifyResultStatus
  /** The raw final marker line, or null when no marker line exists. */
  marker: string | null
  /** Body text with marker lines removed, truncated for traces. */
  summary: string
  /** Present only when parsing failed closed. */
  reason?: VerifyResultReason
}

const SUMMARY_LIMIT = 200

function markerValue(line: string): 'PASS' | 'FAIL' | null {
  const match = MARKER_RE.exec(line)
  return match ? (match[1] as 'PASS' | 'FAIL') : null
}

export function parseVerifyResult(result: string | null | undefined): VerifyResultParse {
  const text = (result || '').replace(/\r\n?/g, '\n')
  const lines = text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)

  const summary = lines
    .filter(line => markerValue(line) === null && !TARGETS_LINE_RE.test(line))
    .join('\n')
    .slice(0, SUMMARY_LIMIT)

  if (lines.length === 0) {
    return { status: 'fail', marker: null, summary: '', reason: 'missing' }
  }

  const finalLine = lines[lines.length - 1]
  const markers = lines
    .map(line => ({ line, value: markerValue(line) }))
    .filter((entry): entry is { line: string; value: 'PASS' | 'FAIL' } => entry.value !== null)

  // Conflicting marker lines anywhere in the result fail closed. Same-value
  // repeats are allowed and the final line still decides (it has the same value).
  const distinct = new Set(markers.map(entry => entry.value))
  if (distinct.size > 1) {
    return { status: 'fail', marker: finalLine, summary, reason: 'conflict' }
  }

  const finalValue = markerValue(finalLine)
  if (finalValue === null) {
    return {
      status: 'fail',
      marker: finalLine,
      summary,
      reason: MALFORMED_FINAL_RE.test(finalLine) ? 'malformed' : 'missing',
    }
  }

  return {
    status: finalValue === 'PASS' ? 'pass' : 'fail',
    marker: finalLine,
    summary,
  }
}

/**
 * Backwards-compatible predicate. New code should use parseVerifyResult so the
 * raw marker and reason can be recorded in the verification trace.
 */
export function verificationPassed(result: string | null | undefined): boolean {
  return parseVerifyResult(result).status === 'pass'
}

/** Generated verification tasks have a stable `verify-` id; description is editable. */
export function isVerificationTaskId(id: string): boolean {
  return id.startsWith('verify-')
}

export interface VerificationTaskLike {
  id: string
  description: string
  status: string
  result: string | null
}

export interface VerificationDecision {
  taskId: string
  taskStatus: string
  status: VerifyResultStatus
  marker: string | null
  summary: string
  reason?: VerifyResultReason | 'not_completed'
  /** True when the verification task has not run yet (upstream still active/redoable). */
  waiting?: boolean
}

export type VerificationGateStatus = 'pass' | 'fail' | 'waiting'

export interface VerificationGateResult {
  status: VerificationGateStatus
  ok: boolean
  failedTaskIds: string[]
  waitingTaskIds: string[]
  reason?: string
  decisions: VerificationDecision[]
}

/**
 * Evaluate verification tasks without writing anything.
 *
 * - `completed` + legal PASS -> pass
 * - `completed` + FAIL/missing/conflict -> fail
 * - `failed` (agent/execution failure) -> fail
 * - `pending` / `in_progress` / `blocked` -> waiting (do not turn a task that
 *   never ran into a verification failure)
 */
export function evaluateSystemVerification(tasks: VerificationTaskLike[]): VerificationGateResult {
  const verifyTasks = tasks.filter(t => isVerificationTaskId(t.id))
  if (verifyTasks.length === 0) {
    return { status: 'pass', ok: true, failedTaskIds: [], waitingTaskIds: [], decisions: [] }
  }

  const decisions: VerificationDecision[] = verifyTasks.map(task => {
    if (task.status === 'completed') {
      const parsed = parseVerifyResult(task.result)
      return {
        taskId: task.id,
        taskStatus: task.status,
        status: parsed.status,
        marker: parsed.marker,
        summary: parsed.summary,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
      }
    }
    if (task.status === 'failed') {
      return {
        taskId: task.id,
        taskStatus: task.status,
        status: 'fail',
        marker: null,
        summary: '',
        reason: 'not_completed',
      }
    }
    return {
      taskId: task.id,
      taskStatus: task.status,
      status: 'fail',
      marker: null,
      summary: '',
      reason: 'not_completed',
      waiting: true,
    }
  })

  const failed = decisions.filter(d => !d.waiting && (d.taskStatus === 'failed' || d.status !== 'pass'))
  if (failed.length > 0) {
    return {
      status: 'fail',
      ok: false,
      failedTaskIds: failed.map(d => d.taskId),
      waitingTaskIds: [],
      reason: '系统验证未通过',
      decisions,
    }
  }

  const waiting = decisions.filter(d => d.waiting)
  if (waiting.length > 0) {
    return {
      status: 'waiting',
      ok: false,
      failedTaskIds: [],
      waitingTaskIds: waiting.map(d => d.taskId),
      reason: '系统验证任务尚未执行（等待上游任务）',
      decisions,
    }
  }

  return {
    status: 'pass',
    ok: true,
    failedTaskIds: [],
    waitingTaskIds: [],
    decisions,
  }
}

export interface VerifyFailureTarget {
  taskId: string
  reason?: string
  files?: string[]
}

export interface VerificationResetCandidate {
  id: string
  description: string
  declaredFiles: string[]
  dependencies: string[]
}

export type VerifyTargetStrategy =
  | 'structured_targets'
  | 'task_id_mention'
  | 'file_mention'
  | 'fallback_all'

export interface VerifyTargetSelection {
  targetIds: string[]
  rootTargetIds: string[]
  cascadedIds: string[]
  strategy: VerifyTargetStrategy
  reasonByTaskId: Record<string, string>
}

function normalizeVerifyPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase()
}

function extractBalancedJsonObjectOrArray(input: string): string | null {
  const startObj = input.indexOf('{')
  const startArr = input.indexOf('[')
  const start = startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr)
  if (start === -1) return null

  const opener = input[start]
  const closer = opener === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < input.length; i++) {
    const ch = input[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === opener) depth++
    else if (ch === closer) {
      depth--
      if (depth === 0) {
        return input.slice(start, i + 1)
      }
    }
  }
  return null
}

function normalizeParsedTargets(raw: unknown): VerifyFailureTarget[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? ((raw as Record<string, unknown>).failedTasks
        ?? (raw as Record<string, unknown>).failed_tasks
        ?? (raw as Record<string, unknown>).targets)
      : null
  if (!Array.isArray(list)) return []

  const results: VerifyFailureTarget[] = []
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      results.push({ taskId: item.trim() })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawId = rec.taskId ?? rec.task_id ?? rec.id
    const taskId = typeof rawId === 'string' ? rawId.trim() : ''
    const rawReason = rec.reason ?? rec.message ?? rec.fix
    const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : undefined
    const rawFiles = Array.isArray(rec.files)
      ? rec.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map(f => f.trim())
      : undefined
    if (!taskId && (!rawFiles || rawFiles.length === 0)) continue
    results.push({
      taskId,
      ...(reason ? { reason } : {}),
      ...(rawFiles && rawFiles.length > 0 ? { files: rawFiles } : {}),
    })
  }
  return results
}

/**
 * Parse optional structured failure targets from a verification report:
 *   VERIFY_TARGETS: {"failedTasks":[{"taskId":"...","reason":"...","files":["..."]}]}
 */
export function parseVerifyFailureTargets(result: string | null | undefined): VerifyFailureTarget[] {
  const text = (result || '').replace(/\r\n?/g, '\n')
  const lines = text.split('\n')

  for (let i = lines.length - 1; i >= 0; i--) {
    const match = TARGETS_LINE_RE.exec(lines[i].trim())
    if (!match) continue

    const inlinePayload = match[1].trim()
    const tailText = [inlinePayload, ...lines.slice(i + 1)].join('\n')
    const jsonSlice = extractBalancedJsonObjectOrArray(tailText)
    if (!jsonSlice) continue
    try {
      const parsed = JSON.parse(jsonSlice)
      const normalized = normalizeParsedTargets(parsed)
      if (normalized.length > 0) return normalized
    } catch {
      // Malformed VERIFY_TARGETS line -> fall through to heuristics / safe fallback
    }
  }

  return []
}

function stripVerificationProtocolLines(result: string | null | undefined): string {
  return (result || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => {
      const trimmed = line.trim()
      return markerValue(trimmed) === null && !TARGETS_LINE_RE.test(trimmed)
    })
    .join('\n')
    .trim()
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function expandWithDownstreamDependents(
  rootIds: string[],
  upstreamTasks: VerificationResetCandidate[],
): { targetIds: string[]; rootTargetIds: string[]; cascadedIds: string[] } {
  const upstreamSet = new Set(upstreamTasks.map(t => t.id))
  const validRoots = rootIds.filter(id => upstreamSet.has(id))
  const rootSet = new Set(validRoots)
  const dependentsById = new Map<string, string[]>()

  for (const task of upstreamTasks) {
    for (const dep of task.dependencies) {
      if (!upstreamSet.has(dep)) continue
      const list = dependentsById.get(dep) ?? []
      list.push(task.id)
      dependentsById.set(dep, list)
    }
  }

  const expanded = new Set<string>(rootSet)
  const queue = [...rootSet]
  while (queue.length > 0) {
    const curr = queue.shift()!
    for (const child of dependentsById.get(curr) ?? []) {
      if (!expanded.has(child)) {
        expanded.add(child)
        queue.push(child)
      }
    }
  }

  // Preserve topological order from upstreamTasks
  const targetIds = upstreamTasks.filter(t => expanded.has(t.id)).map(t => t.id)
  const rootTargetIds = upstreamTasks.filter(t => rootSet.has(t.id)).map(t => t.id)
  const cascadedIds = targetIds.filter(id => !rootSet.has(id))
  return { targetIds, rootTargetIds, cascadedIds }
}

function matchTasksByFiles(files: string[], upstreamTasks: VerificationResetCandidate[]): string[] {
  const matched = new Set<string>()
  const normalizedNeedles = files.map(normalizeVerifyPath).filter(Boolean)
  if (normalizedNeedles.length === 0) return []

  const basenameOwnerCount = new Map<string, number>()
  for (const task of upstreamTasks) {
    const uniqueBases = new Set(
      task.declaredFiles
        .map(f => normalizeVerifyPath(f).split('/').pop() || '')
        .filter(Boolean),
    )
    for (const base of uniqueBases) {
      basenameOwnerCount.set(base, (basenameOwnerCount.get(base) ?? 0) + 1)
    }
  }

  for (const needle of normalizedNeedles) {
    const needleBase = needle.split('/').pop() || ''
    for (const task of upstreamTasks) {
      const hit = task.declaredFiles.some(declared => {
        const normDecl = normalizeVerifyPath(declared)
        if (!normDecl) return false
        if (normDecl === needle || normDecl.endsWith(`/${needle}`) || needle.endsWith(`/${normDecl}`)) {
          return true
        }
        const declBase = normDecl.split('/').pop() || ''
        return Boolean(needleBase && declBase === needleBase && basenameOwnerCount.get(declBase) === 1)
      })
      if (hit) matched.add(task.id)
    }
  }
  return [...matched]
}

const PASS_ONLY_LINE_RE = /(\bPASS\b|✅|✓|通过|正常|无误)/i
const FAIL_SIGNAL_LINE_RE = /(\bFAIL\b|❌|✗|失败|不一致|缺失|报错|错误|mismatch|expect|error|bug|broken|not found|undefined|无法)/i

function findMentionedFileTasks(body: string, upstreamTasks: VerificationResetCandidate[]): string[] {
  const lines = body.split('\n').map(l => l.trim()).filter(Boolean)
  if (lines.length === 0) return []

  const failLines = lines.filter(l => FAIL_SIGNAL_LINE_RE.test(l))
  const nonPassLines = lines.filter(l => !(PASS_ONLY_LINE_RE.test(l) && !FAIL_SIGNAL_LINE_RE.test(l)))
  const scopes = [failLines, nonPassLines].filter(s => s.length > 0)

  const basenameOwnerCount = new Map<string, number>()
  for (const task of upstreamTasks) {
    const uniqueBases = new Set(
      task.declaredFiles
        .map(f => normalizeVerifyPath(f).split('/').pop() || '')
        .filter(Boolean),
    )
    for (const base of uniqueBases) {
      basenameOwnerCount.set(base, (basenameOwnerCount.get(base) ?? 0) + 1)
    }
  }

  for (const scope of scopes) {
    const textLower = scope.join('\n').replace(/\\/g, '/').toLowerCase()
    const hits = new Set<string>()
    for (const task of upstreamTasks) {
      for (const file of task.declaredFiles) {
        const norm = normalizeVerifyPath(file)
        if (!norm) continue
        if (textLower.includes(norm)) {
          hits.add(task.id)
          break
        }
        const base = norm.split('/').pop() || ''
        if (base && base.includes('.') && basenameOwnerCount.get(base) === 1) {
          const baseRe = new RegExp(`(^|[^a-z0-9_.-])${escapeRegExp(base)}([^a-z0-9_.-]|$)`, 'i')
          if (baseRe.test(textLower)) {
            hits.add(task.id)
            break
          }
        }
      }
    }
    if (hits.size > 0) return [...hits]
  }
  return []
}

function findMentionedTaskIds(body: string, upstreamTasks: VerificationResetCandidate[]): string[] {
  const lines = body.split('\n').map(l => l.trim()).filter(Boolean)
  const failLines = lines.filter(l => FAIL_SIGNAL_LINE_RE.test(l))
  const nonPassLines = lines.filter(l => !(PASS_ONLY_LINE_RE.test(l) && !FAIL_SIGNAL_LINE_RE.test(l)))
  const scopes = [failLines, nonPassLines].filter(s => s.length > 0)

  for (const scope of scopes) {
    const text = scope.join('\n')
    const hits: string[] = []
    for (const task of upstreamTasks) {
      if (task.id.length < 4) continue
      const idRe = new RegExp(`(^|[^a-zA-Z0-9_-])${escapeRegExp(task.id)}([^a-zA-Z0-9_-]|$)`)
      if (idRe.test(text)) hits.push(task.id)
    }
    if (hits.length > 0) return hits
  }
  return []
}

/**
 * Narrow verification-failure rollback to the mismatched task subset plus any
 * upstream tasks that depend on them. Falls back to all upstream tasks when
 * failure attribution cannot be determined safely.
 */
export function selectVerificationResetTargets(
  result: string | null | undefined,
  upstreamTasks: VerificationResetCandidate[],
): VerifyTargetSelection {
  if (upstreamTasks.length === 0) {
    return { targetIds: [], rootTargetIds: [], cascadedIds: [], strategy: 'fallback_all', reasonByTaskId: {} }
  }

  const upstreamIds = new Set(upstreamTasks.map(t => t.id))
  const reasonByTaskId: Record<string, string> = {}

  // Tier 1: Explicit VERIFY_TARGETS structured JSON
  const structured = parseVerifyFailureTargets(result)
  if (structured.length > 0) {
    const matchedRoots = new Set<string>()
    for (const item of structured) {
      if (item.taskId && upstreamIds.has(item.taskId)) {
        matchedRoots.add(item.taskId)
        if (item.reason) {
          reasonByTaskId[item.taskId] = reasonByTaskId[item.taskId]
            ? `${reasonByTaskId[item.taskId]}；${item.reason}`
            : item.reason
        }
      } else if (item.files && item.files.length > 0) {
        for (const id of matchTasksByFiles(item.files, upstreamTasks)) {
          matchedRoots.add(id)
          if (item.reason) {
            reasonByTaskId[id] = reasonByTaskId[id]
              ? `${reasonByTaskId[id]}；${item.reason}`
              : item.reason
          }
        }
      }
    }
    if (matchedRoots.size > 0) {
      const expanded = expandWithDownstreamDependents([...matchedRoots], upstreamTasks)
      return { ...expanded, strategy: 'structured_targets', reasonByTaskId }
    }
  }

  const body = stripVerificationProtocolLines(result)

  // Tier 2: Explicit task ID mention on failing/non-PASS lines
  const idHits = findMentionedTaskIds(body, upstreamTasks)
  if (idHits.length > 0 && idHits.length < upstreamTasks.length) {
    const expanded = expandWithDownstreamDependents(idHits, upstreamTasks)
    return { ...expanded, strategy: 'task_id_mention', reasonByTaskId }
  }

  // Tier 3: Failing file mention mapped to task declaredFiles
  const fileHits = findMentionedFileTasks(body, upstreamTasks)
  if (fileHits.length > 0 && fileHits.length < upstreamTasks.length) {
    const expanded = expandWithDownstreamDependents(fileHits, upstreamTasks)
    return { ...expanded, strategy: 'file_mention', reasonByTaskId }
  }

  // Tier 4: Safe fail-open rollback to all upstream tasks
  const allIds = upstreamTasks.map(t => t.id)
  return {
    targetIds: allIds,
    rootTargetIds: allIds,
    cascadedIds: [],
    strategy: 'fallback_all',
    reasonByTaskId,
  }
}
