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

import { extractJsonCandidates } from '@/lib/contracts/json-extract'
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

export type CrossTaskBlockedStrategy =
  | 'structured_targets'
  | 'task_id_mention'
  | 'file_mention'
  | 'shared_upstream_fallback'

export interface CrossTaskBlockedTargetSelection {
  targetIds: string[]
  rootTargetIds: string[]
  cascadedIds: string[]
  strategy: CrossTaskBlockedStrategy
  reasonByTaskId: Record<string, string>
}

/**
 * Parse structured cross-task blocked targets from either a `VERIFY_TARGETS:` line
 * or any fenced / balanced nested JSON block containing `blocked_targets` /
 * `blockedTargets` / `upstream_targets` / `upstreamTargets` / `failedTasks` / `failed_tasks`.
 */
export function parseBlockedTargets(result: string | null | undefined): VerifyFailureTarget[] {
  if (!result || typeof result !== 'string') return []

  const fromVerifyLine = parseVerifyFailureTargets(result)
  if (fromVerifyLine.length > 0) return fromVerifyLine

  for (const parsed of extractJsonCandidates(result)) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const rec = parsed as Record<string, unknown>
    const rawTargets =
      rec.blocked_targets
      ?? rec.blockedTargets
      ?? rec.upstream_targets
      ?? rec.upstreamTargets
      ?? rec.failedTasks
      ?? rec.failed_tasks
    if (!rawTargets) continue
    const normalized = normalizeParsedTargets(rawTargets)
    if (normalized.length > 0) return normalized
  }
  return []
}

function isOwnedByBlockedTask(file: string, ownDeclaredSet: Set<string>): boolean {
  const norm = normalizeVerifyPath(file)
  if (!norm) return false
  for (const own of ownDeclaredSet) {
    if (own === norm || own.endsWith(`/${norm}`) || norm.endsWith(`/${own}`)) {
      return true
    }
  }
  return false
}

/**
 * Select upstream tasks to roll back when a non-verify downstream task reports a
 * non-empty `blocked_reason`.
 *
 * Unlike `selectVerificationResetTargets`, this function NEVER falls back to
 * rolling back all upstream tasks: if the block cannot be unambiguously attributed
 * to an upstream task (excluding the blocked task's own declared files), it returns
 * `null` so the caller keeps the default single-task correction flow.
 */
export function selectCrossTaskBlockedResetTargets(input: {
  blockedTaskId: string
  blockedTaskDeclaredFiles: string[]
  result: string | null | undefined
  blockedReasons: string[]
  upstreamTasks: VerificationResetCandidate[]
  /** Optional authoritative blocked targets submitted via MCP `submit_task_result`. */
  structuredTargets?: VerifyFailureTarget[]
  /** Optional wider pool (e.g. completed sibling tasks) used only for downstream cascade expansion. */
  cascadeCandidates?: VerificationResetCandidate[]
}): CrossTaskBlockedTargetSelection | null {
  const {
    blockedTaskId,
    blockedTaskDeclaredFiles,
    result,
    blockedReasons,
    upstreamTasks,
    structuredTargets,
    cascadeCandidates,
  } = input
  if (upstreamTasks.length === 0 || blockedReasons.length === 0) return null

  const upstreamIds = new Set(upstreamTasks.map(t => t.id))
  const ownDeclaredSet = new Set(blockedTaskDeclaredFiles.map(normalizeVerifyPath).filter(Boolean))
  const reasonByTaskId: Record<string, string> = {}

  const expandPool: VerificationResetCandidate[] = []
  const seenPool = new Set<string>()
  for (const t of upstreamTasks) {
    if (t.id === blockedTaskId || seenPool.has(t.id)) continue
    seenPool.add(t.id)
    expandPool.push(t)
  }
  for (const t of cascadeCandidates ?? []) {
    if (t.id === blockedTaskId || seenPool.has(t.id)) continue
    seenPool.add(t.id)
    expandPool.push(t)
  }

  // Tier 1: Explicit structured targets (MCP side-channel first, then VERIFY_TARGETS / prose JSON)
  const structured = structuredTargets && structuredTargets.length > 0
    ? structuredTargets
    : parseBlockedTargets(result)
  if (structured.length > 0) {
    const matchedRoots = new Set<string>()
    for (const item of structured) {
      if (item.taskId && item.taskId !== blockedTaskId && upstreamIds.has(item.taskId)) {
        matchedRoots.add(item.taskId)
        if (item.reason) {
          reasonByTaskId[item.taskId] = reasonByTaskId[item.taskId]
            ? `${reasonByTaskId[item.taskId]}；${item.reason}`
            : item.reason
        }
      } else if (item.files && item.files.length > 0) {
        const externalFiles = item.files.filter(f => !isOwnedByBlockedTask(f, ownDeclaredSet))
        for (const id of matchTasksByFiles(externalFiles, upstreamTasks)) {
          if (id === blockedTaskId) continue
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
      const expanded = expandWithDownstreamDependents([...matchedRoots], expandPool)
      return { ...expanded, strategy: 'structured_targets', reasonByTaskId }
    }
  }

  const blockedText = blockedReasons.join('\n')

  // Tier 2: Explicit upstream task ID mention in blocked_reason text
  const idHits = findMentionedTaskIds(blockedText, upstreamTasks).filter(id => id !== blockedTaskId)
  if (idHits.length > 0) {
    const expanded = expandWithDownstreamDependents(idHits, expandPool)
    return { ...expanded, strategy: 'task_id_mention', reasonByTaskId }
  }

const SHARED_CONTRACT_PATH_RE = /(?:^|\/)(?:shared|common|core|protocol|types|contracts?|schemas?)(?:\/|\.|$)|(?:api[-_]?contract|openapi|swagger)/i
const EXTERNAL_FILE_IN_TEXT_RE = /(?:^|[\s(`'"[,:=])((?:[A-Za-z0-9_@.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s)`'"\],:;!?])/g
const COMPILER_OR_TYPE_ERROR_RE = /\bTS\d{3,5}\b|missing.*propert|type\s+['"`]?[A-Za-z0-9_]+['"`]?\s+is\s+not\s+assignable|not\s+assignable\s+to\s+(?:type|parameter)|incompatible\s+types|类型不匹配|缺少必填字段|破坏.*(?:既有|老测试|类型)/i

function isSharedContractUpstreamTask(task: VerificationResetCandidate): boolean {
  if (task.declaredFiles.some(f => SHARED_CONTRACT_PATH_RE.test(normalizeVerifyPath(f)))) {
    return true
  }
  return /(?:共享|shared|common|protocol|contract|契约|基础包|类型定义)/i.test(task.description)
}

function collectExternalUnownedFiles(
  structured: VerifyFailureTarget[],
  blockedText: string,
  ownDeclaredSet: Set<string>,
  upstreamTasks: VerificationResetCandidate[],
): string[] {
  const upstreamDeclaredSet = new Set(
    upstreamTasks.flatMap(t => t.declaredFiles.map(normalizeVerifyPath)).filter(Boolean),
  )
  const candidates = new Set<string>()
  for (const item of structured) {
    for (const file of item.files ?? []) {
      const norm = normalizeVerifyPath(file)
      if (norm) candidates.add(norm)
    }
  }
  for (const match of blockedText.replace(/\\/g, '/').matchAll(EXTERNAL_FILE_IN_TEXT_RE)) {
    const raw = match[1]?.trim()
    if (!raw || /^(?:https?:|file:|data:)/i.test(raw)) continue
    const norm = normalizeVerifyPath(raw)
    if (norm) candidates.add(norm)
  }
  const external: string[] = []
  for (const file of candidates) {
    if (isOwnedByBlockedTask(file, ownDeclaredSet)) continue
    if (isOwnedByBlockedTask(file, upstreamDeclaredSet)) continue
    external.push(file)
  }
  return external
}

function blockedTextReferencesUpstream(blockedText: string, task: VerificationResetCandidate): boolean {
  const lower = blockedText.toLowerCase()
  for (const file of task.declaredFiles) {
    const norm = normalizeVerifyPath(file)
    if (!norm) continue
    const parts = norm.split('/').filter(Boolean)
    // Match subpackage name (e.g. `packages/shared/...` -> `packages/shared` or `shared`)
    if (parts.length >= 2) {
      const pkgPrefix = `${parts[0]}/${parts[1]}`
      if (lower.includes(pkgPrefix)) return true
      if (parts[1].length >= 4 && new RegExp(`(?:^|[^a-z0-9_])${parts[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_])`).test(lower)) {
        return true
      }
    }
  }
  return false
}

  // Tier 3: Upstream-only file mention in blocked_reason text (never matching own declared files)
  const upstreamWithExternalFiles = upstreamTasks.map(t => ({
    ...t,
    declaredFiles: t.declaredFiles.filter(f => !isOwnedByBlockedTask(f, ownDeclaredSet)),
  }))
  const fileHits = findMentionedFileTasks(blockedText, upstreamWithExternalFiles).filter(id => id !== blockedTaskId)
  if (fileHits.length > 0) {
    const expanded = expandWithDownstreamDependents(fileHits, expandPool)
    return { ...expanded, strategy: 'file_mention', reasonByTaskId }
  }

  // Tier 4: Controlled sole-shared-upstream attribution when a downstream task is
  // blocked on an existing unowned repo file (e.g. a red-line test in another package)
  // broken by an upstream shared contract/package change. Still fail-closed when ambiguous.
  const externalUnownedFiles = collectExternalUnownedFiles(structured, blockedText, ownDeclaredSet, upstreamTasks)
  if (externalUnownedFiles.length > 0) {
    const sharedCandidates = upstreamTasks.filter(t => t.id !== blockedTaskId && isSharedContractUpstreamTask(t))
    let soleTarget: VerificationResetCandidate | null = null
    if (sharedCandidates.length === 1) {
      soleTarget = sharedCandidates[0]
    } else if (
      upstreamTasks.length === 1
      && upstreamTasks[0].id !== blockedTaskId
      && (blockedTextReferencesUpstream(blockedText, upstreamTasks[0]) || COMPILER_OR_TYPE_ERROR_RE.test(blockedText))
    ) {
      soleTarget = upstreamTasks[0]
    }
    if (soleTarget) {
      const detail = blockedText.trim().slice(0, 600)
      reasonByTaskId[soleTarget.id] = `下游在既有未声明文件（${externalUnownedFiles.slice(0, 4).join(', ')}）命中兼容性阻塞，归因至唯一上游共享契约任务：${detail}`
      const expanded = expandWithDownstreamDependents([soleTarget.id], expandPool)
      return { ...expanded, strategy: 'shared_upstream_fallback', reasonByTaskId }
    }
  }

  return null
}
