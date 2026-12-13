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

import {
  VERIFY_RESULT_PASS,
  VERIFY_RESULT_FAIL,
  VERIFY_TARGETS_PREFIX,
  TARGETS_LINE_RE,
  markerValue,
  parseVerifyResult,
  verificationPassed,
  isVerificationTaskId,
  evaluateSystemVerification,
  type VerifyResultStatus,
  type VerifyResultReason,
  type VerifyResultParse,
  type VerificationTaskLike,
  type VerificationDecision,
  type VerificationGateStatus,
  type VerificationGateResult,
} from '@/lib/contracts/verification-spec'

export {
  VERIFY_RESULT_PASS,
  VERIFY_RESULT_FAIL,
  VERIFY_TARGETS_PREFIX,
  parseVerifyResult,
  verificationPassed,
  isVerificationTaskId,
  evaluateSystemVerification,
  type VerifyResultStatus,
  type VerifyResultReason,
  type VerifyResultParse,
  type VerificationTaskLike,
  type VerificationDecision,
  type VerificationGateStatus,
  type VerificationGateResult,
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
