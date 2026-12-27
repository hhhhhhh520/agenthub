/**
 * Pure L0 contract helpers for topological `Accept All`, safe Git delivery
 * branch naming, and Proof-backed PR summary generation.
 *
 * Zero DB, zero `node:fs`, zero child_process imports so both server U14
 * orchestration and client UI dialogs can import safely.
 */

export interface AcceptPlanTaskInput {
  id: string
  description: string
  status: string
  dependencies: string[]
  reviewStatus: string | null
  acceptBlockedReason?: string | null
  commitSha?: string | null
  files?: string[]
}

export interface AcceptPlanOrderedItem {
  id: string
  description: string
  files: string[]
  dependencies: string[]
}

export interface AcceptPlanSkippedItem {
  id: string
  description: string
  reason: string
}

export interface AcceptAllPlanResult {
  orderedTaskIds: string[]
  orderedTasks: AcceptPlanOrderedItem[]
  skippedTasks: AcceptPlanSkippedItem[]
  alreadyAcceptedIds: string[]
  notApplicableIds: string[]
}

export interface ProofSummaryCommand {
  command: string
  exitCode: number | null
  durationMs: number
  required: boolean
  timedOut?: boolean
}

export interface ProofSummaryEntry {
  taskId: string
  description: string
  files: string[]
  proofOk?: boolean
  resultChannel?: 'mcp' | 'text'
  schema?: string
  audit?: string
  commands: ProofSummaryCommand[]
  verifiedAt?: string
}

/**
 * Compute a deterministic topological Accept order for all pending reviewable
 * completed tasks in a session.
 *
 * Mirrors `canAcceptTaskWithGraph` semantics:
 * - Already `accepted` and `not_applicable` completed tasks satisfy upstream deps.
 * - Pending completed tasks with `commitSha` and without `no_declared_files` are
 *   eligible if all of their transitive dependencies are already satisfied or
 *   included earlier in this plan.
 * - Tasks blocked by `no_declared_files`, missing `commitSha`, failed/incomplete
 *   upstreams, or dependency cycles are reported in `skippedTasks` with clear reasons.
 */
export function planTopologicalAcceptOrder(tasks: AcceptPlanTaskInput[]): AcceptAllPlanResult {
  const byId = new Map<string, AcceptPlanTaskInput>()
  const originalOrder = new Map<string, number>()
  tasks.forEach((t, idx) => {
    byId.set(t.id, t)
    originalOrder.set(t.id, idx)
  })

  const alreadyAcceptedIds: string[] = []
  const notApplicableIds: string[] = []
  const satisfied = new Set<string>()
  const pendingNotApplicable = new Map<string, AcceptPlanTaskInput>()
  const candidates = new Map<string, AcceptPlanTaskInput>()
  const skippedTasks: AcceptPlanSkippedItem[] = []
  const skippedIds = new Set<string>()

  for (const t of tasks) {
    if (t.status === 'completed' && t.reviewStatus === 'accepted') {
      alreadyAcceptedIds.push(t.id)
      satisfied.add(t.id)
      continue
    }
    if (t.status === 'completed' && t.reviewStatus === 'not_applicable') {
      notApplicableIds.push(t.id)
      // A `not_applicable` bridge task only unlocks its downstream once its own
      // upstream dependencies are satisfied (matching `canAcceptTaskWithGraph`).
      pendingNotApplicable.set(t.id, t)
      continue
    }
    if (t.status !== 'completed') {
      if (t.reviewStatus === 'pending') {
        skippedTasks.push({ id: t.id, description: t.description, reason: `任务状态为 ${t.status}，尚未完成` })
        skippedIds.add(t.id)
      }
      continue
    }
    if (t.reviewStatus !== 'pending') {
      continue
    }
    if (t.acceptBlockedReason === 'no_declared_files') {
      skippedTasks.push({ id: t.id, description: t.description, reason: '未声明允许写入的文件（需在 Diff 中补声明重做）' })
      skippedIds.add(t.id)
      continue
    }
    if (!t.commitSha) {
      skippedTasks.push({ id: t.id, description: t.description, reason: '缺少任务提交记录（commitSha）' })
      skippedIds.add(t.id)
      continue
    }
    candidates.set(t.id, t)
  }

  const isDepsSatisfied = (task: AcceptPlanTaskInput) =>
    task.dependencies.every(depId => {
      if (depId === task.id) return true
      // Ignore dangling dependency IDs not present in the session (matches runtime tolerance).
      if (!byId.has(depId)) return true
      return satisfied.has(depId)
    })

  const propagateNotApplicable = () => {
    let changed = true
    while (changed && pendingNotApplicable.size > 0) {
      changed = false
      for (const [id, task] of pendingNotApplicable) {
        if (isDepsSatisfied(task)) {
          pendingNotApplicable.delete(id)
          satisfied.add(id)
          changed = true
        }
      }
    }
  }

  // Kahn-style iterative resolution: propagate satisfied `not_applicable` bridges,
  // then pick eligible candidates whose dependencies are all satisfied.
  const orderedTasks: AcceptPlanOrderedItem[] = []
  const orderedTaskIds: string[] = []

  propagateNotApplicable()
  let progress = true
  while (progress && candidates.size > 0) {
    progress = false
    const readyBatch: AcceptPlanTaskInput[] = []
    for (const candidate of candidates.values()) {
      if (isDepsSatisfied(candidate)) {
        readyBatch.push(candidate)
      }
    }
    if (readyBatch.length > 0) {
      readyBatch.sort((a, b) => (originalOrder.get(a.id) ?? 0) - (originalOrder.get(b.id) ?? 0))
      for (const task of readyBatch) {
        candidates.delete(task.id)
        satisfied.add(task.id)
        orderedTaskIds.push(task.id)
        orderedTasks.push({
          id: task.id,
          description: task.description,
          files: task.files ?? [],
          dependencies: task.dependencies,
        })
      }
      propagateNotApplicable()
      progress = true
    }
  }

  // Any remaining candidates have unsatisfied upstream dependencies (failed, rejected,
  // pending-without-declared-files, in_progress, or cyclic).
  if (candidates.size > 0) {
    const remaining = [...candidates.values()].sort(
      (a, b) => (originalOrder.get(a.id) ?? 0) - (originalOrder.get(b.id) ?? 0),
    )
    for (const task of remaining) {
      if (skippedIds.has(task.id)) continue
      const blockingDeps = task.dependencies.filter(depId => byId.has(depId) && !satisfied.has(depId))
      const detail = blockingDeps.length > 0
        ? `上游依赖未满足：${blockingDeps.map(d => d.slice(0, 8)).join(', ')}`
        : '存在循环依赖或未满足的前置条件'
      skippedTasks.push({
        id: task.id,
        description: task.description,
        reason: detail,
      })
      skippedIds.add(task.id)
    }
  }

  return {
    orderedTaskIds,
    orderedTasks,
    skippedTasks,
    alreadyAcceptedIds,
    notApplicableIds,
  }
}

const INVALID_BRANCH_CHARS_RE = /[\x00-\x1f\x7f ~^:?*[\]\\]/

/**
 * Validate a Git branch name against `git check-ref-format --branch` safety rules
 * and reject option-injection names starting with `-`.
 */
export function validateGitBranchName(raw: string): { ok: true; name: string } | { ok: false; reason: string } {
  const name = raw.trim()
  if (!name) return { ok: false, reason: '分支名不能为空' }
  if (name.length > 120) return { ok: false, reason: '分支名不能超过 120 个字符' }
  if (name.startsWith('-')) return { ok: false, reason: '分支名不能以连字符 "-" 开头' }
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) {
    return { ok: false, reason: '分支名不能以 "/" 开头/结尾或包含连续 "//"' }
  }
  if (name === '@' || name.includes('@{') || name.includes('..') || name.endsWith('.')) {
    return { ok: false, reason: '分支名包含非法 Git 引用序列（".."、"@{" 或末尾 "."）' }
  }
  if (INVALID_BRANCH_CHARS_RE.test(name)) {
    return { ok: false, reason: '分支名包含空格或非法字符（~ ^ : ? * [ ] \\）' }
  }
  const segments = name.split('/')
  for (const seg of segments) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.lock')) {
      return { ok: false, reason: '分支名片段不能以 "." 开头或以 ".lock" 结尾' }
    }
  }
  return { ok: true, name }
}

/** Build a clean default delivery branch name like `agenthub/feat-a1b2c3d4`. */
export function buildDefaultDeliverBranchName(
  sessionTitle: string | null | undefined,
  sessionId: string,
): string {
  const shortId = sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'session'
  const asciiSlug = (sessionTitle || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const suffix = asciiSlug ? `${asciiSlug}-${shortId}` : `session-${shortId}`
  return `agenthub/${suffix}`
}

function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`
}

export interface FormatProofPrSummaryInput {
  sessionId: string
  sessionTitle: string
  branchName?: string
  baseBranch?: string
  entries: ProofSummaryEntry[]
  verificationPassed?: boolean
}

/**
 * Render a clean, human-readable PR body summarizing accepted tasks and their
 * disk-backed `proof.json` verification evidence.
 */
export function formatProofPrSummary(input: FormatProofPrSummaryInput): string {
  const uniqueFiles = new Set<string>()
  let totalCmds = 0
  let passedCmds = 0

  for (const entry of input.entries) {
    for (const f of entry.files) uniqueFiles.add(f)
    for (const cmd of entry.commands) {
      totalCmds++
      if (cmd.exitCode === 0) passedCmds++
    }
  }

  const lines: string[] = [
    `## AgentHub 交付验收摘要`,
    '',
    `- **会话**：${input.sessionTitle || input.sessionId} (\`${input.sessionId.slice(0, 8)}\`)`,
    ...(input.branchName ? [`- **交付分支**：\`${input.branchName}\`${input.baseBranch ? `（基于 \`${input.baseBranch}\`）` : ''}`] : []),
    `- **合入任务**：${input.entries.length} 个任务 · ${uniqueFiles.size} 个变更文件`,
    `- **验收命令**：${totalCmds > 0 ? `${passedCmds}/${totalCmds} 通过` : '无额外命令'}`,
    ...(input.verificationPassed !== undefined
      ? [`- **系统跨栈验证**：${input.verificationPassed ? 'VERIFY_RESULT: PASS' : '未记录最终 PASS'}`]
      : []),
    '',
    '### 任务与 Proof 明细',
    '',
  ]

  for (const entry of input.entries) {
    const firstLine = entry.description.split(/\r?\n/)[0]?.trim() || entry.taskId
    const title = firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine
    const badge = entry.proofOk === true ? 'PASS' : entry.proofOk === false ? 'FAIL' : 'NO_PROOF'
    const channel = entry.resultChannel ? ` · ${entry.resultChannel.toUpperCase()}` : ''
    lines.push(`- **[${badge}${channel}]** \`${entry.taskId.slice(0, 8)}\` ${title}`)
    if (entry.files.length > 0) {
      const preview = entry.files.slice(0, 6).map(f => `\`${f}\``).join(', ')
      const extra = entry.files.length > 6 ? ` 等共 ${entry.files.length} 个文件` : ''
      lines.push(`  - 变更文件：${preview}${extra}`)
    }
    if (entry.commands.length > 0) {
      const cmdBits = entry.commands.map(c => {
        const status = c.exitCode === 0 ? '✓' : c.timedOut ? 'TIMEOUT' : `exit=${c.exitCode}`
        return `\`${c.command}\` (${status}, ${formatDurationShort(c.durationMs)})`
      })
      lines.push(`  - 验收命令：${cmdBits.join('；')}`)
    }
  }

  return lines.join('\n')
}
