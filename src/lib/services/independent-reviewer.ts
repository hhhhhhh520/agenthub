/**
 * Pre-Accept Independent Read-Only Code Reviewer (Phase 2.11 #2).
 *
 * Runs a fresh, strictly read-only agent pass (`Read`/`Grep`/`Glob` only,
 * `permissionMode: 'default'`, fresh CLI session) to critique a task's diff for
 * edge-case bugs, monolithic bloat, security pitfalls, and cross-file contract
 * drift before Accept. Never mutates files on disk.
 */
import { prisma } from '@/lib/db'
import { executeSingleAgent, getOrchestratorAgent } from '@/lib/orchestrator'
import { TIMEOUT } from '@/lib/orchestrator/timeout'
import { isSessionCancelled } from '@/lib/cancellation'
import { extractJsonCandidates } from '@/lib/contracts/json-extract'
import { appendTrace } from '@/lib/contracts/task-trace'
import type {
  DiffReviewFinding,
  DiffReviewReport,
  DiffReviewSeverity,
  IndependentReviewFinding,
  IndependentReviewResult,
} from '@/lib/contracts/diff-review-audit'
import { gitBuffer } from '@/lib/u14/git'

const MAX_REVIEW_DIFF_CHARS = 16_000
const READ_ONLY_REVIEW_TOOLS = JSON.stringify(['Read', 'Grep', 'Glob'])

const REVIEWER_SYSTEM_PROMPT = [
  '你是一名严格且独立的只读代码审阅官（Pre-Accept Independent Code Reviewer）。',
  '你从未参与编写这段代码，你的职责是在代码合入主项目前从独立视角发现隐藏 Bug、边界条件遗漏、单体文件膨胀、安全隐患与接口不一致。',
  '严禁修改任何文件，严禁执行写操作命令，只做客观审查并返回严格 JSON。',
].join('')

/** Count post-change lines for each file directly from a U14 integration git commit. */
export function computePostFileLineCounts(
  integrationDir: string,
  commitSha: string,
  files: readonly string[],
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const rel of files) {
    try {
      const buf = gitBuffer(['-C', integrationDir, 'show', `${commitSha}:${rel}`])
      if (!buf || buf.length === 0) {
        counts[rel] = 0
        continue
      }
      // Skip binary blobs containing NUL bytes
      if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue
      const text = buf.toString('utf8')
      counts[rel] = text.split(/\r?\n/).length
    } catch {
      // Deleted file or unreadable blob -> skip
    }
  }
  return counts
}

/**
 * Extract the latest persisted `code_review` result from `Task.trace` for the
 * current attempt/commit. Stops at attempt-reset boundaries (`redo`/`correction`/`start`)
 * and rejects mismatched `commitSha` so stale verdicts from prior attempts never leak.
 */
export function parseLatestCodeReview(
  traceRaw: string | null | undefined,
  expectedCommitSha?: string | null,
): IndependentReviewResult | null {
  if (!traceRaw) return null
  try {
    const entries = JSON.parse(traceRaw) as Array<Record<string, unknown>>
    if (!Array.isArray(entries)) return null
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      const ev = entry?.event
      if (ev === 'redo' || ev === 'correction' || ev === 'start') {
        return null
      }
      if (ev === 'review' && expectedCommitSha && typeof entry.commitSha === 'string' && entry.commitSha !== expectedCommitSha) {
        return null
      }
      if (ev !== 'code_review') continue
      if (expectedCommitSha && typeof entry.commitSha === 'string' && entry.commitSha !== expectedCommitSha) {
        return null
      }
      const review = entry.codeReview as Partial<IndependentReviewResult> | undefined
      if (!review || typeof review.summary !== 'string') continue
      const verdict = review.verdict === 'approve' || review.verdict === 'request_changes' || review.verdict === 'comment'
        ? review.verdict
        : 'comment'
      return {
        verdict,
        summary: review.summary,
        findings: Array.isArray(review.findings) ? review.findings : [],
        ...(typeof review.reviewerAgent === 'string' ? { reviewerAgent: review.reviewerAgent } : {}),
        reviewedAt: typeof review.reviewedAt === 'string' ? review.reviewedAt : String(entry.ts || ''),
      }
    }
  } catch {
    return null
  }
  return null
}

function normalizeSeverity(raw: unknown): DiffReviewSeverity {
  if (raw === 'error' || raw === 'high' || raw === 'critical') return 'error'
  if (raw === 'warn' || raw === 'warning' || raw === 'medium') return 'warn'
  return 'info'
}

export function parseIndependentReviewOutput(
  rawOutput: string,
  reviewerAgent?: string,
): IndependentReviewResult {
  const now = new Date().toISOString()
  const candidates = extractJsonCandidates(rawOutput).filter(
    (v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
  )
  const chosen = [...candidates].reverse().find(obj => 'verdict' in obj || 'findings' in obj || 'summary' in obj)

  if (!chosen) {
    return {
      verdict: 'comment',
      summary: rawOutput.trim().slice(0, 400) || '审阅官未返回结构化 JSON 结论',
      findings: [],
      ...(reviewerAgent ? { reviewerAgent } : {}),
      reviewedAt: now,
    }
  }

  const rawVerdict = String(chosen.verdict || '').toLowerCase().trim()
  const verdict: IndependentReviewResult['verdict'] =
    rawVerdict === 'approve' || rawVerdict === 'approved' || rawVerdict === 'pass'
      ? 'approve'
      : rawVerdict === 'request_changes' || rawVerdict === 'reject' || rawVerdict === 'block' || rawVerdict === 'fail'
        ? 'request_changes'
        : 'comment'

  const findings: IndependentReviewFinding[] = []
  if (Array.isArray(chosen.findings)) {
    for (const item of chosen.findings.slice(0, 12)) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '代码审阅建议'
      const detail = typeof rec.detail === 'string' && rec.detail.trim()
        ? rec.detail.trim()
        : typeof rec.message === 'string' && rec.message.trim()
          ? rec.message.trim()
          : (typeof rec.description === 'string' ? rec.description.trim() : '')
      if (!detail) continue
      findings.push({
        severity: normalizeSeverity(rec.severity),
        file: typeof rec.file === 'string' && rec.file.trim() ? rec.file.trim() : '(general)',
        title: title.slice(0, 120),
        detail: detail.slice(0, 400),
        ...(typeof rec.suggestion === 'string' && rec.suggestion.trim()
          ? { suggestion: rec.suggestion.trim().slice(0, 240) }
          : {}),
      })
    }
  }

  const summary = typeof chosen.summary === 'string' && chosen.summary.trim()
    ? chosen.summary.trim().slice(0, 400)
    : findings.length > 0
      ? `共发现 ${findings.length} 条独立审阅意见`
      : verdict === 'request_changes'
        ? '独立审阅建议修改（详见审阅详情）'
        : '独立审阅未发现明显缺陷'

  return {
    verdict,
    summary,
    findings,
    ...(reviewerAgent ? { reviewerAgent } : {}),
    reviewedAt: now,
  }
}

function buildIndependentReviewPrompt(input: {
  taskDescription: string
  files: readonly string[]
  diff: string
  staticReport: DiffReviewReport
}): string {
  const staticLines = input.staticReport.findings.length > 0
    ? input.staticReport.findings
        .map((f: DiffReviewFinding) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''} (${f.code}): ${f.message}`)
        .join('\n')
    : '无静态告警'

  const clippedDiff = input.diff.length > MAX_REVIEW_DIFF_CHARS
    ? `${input.diff.slice(0, MAX_REVIEW_DIFF_CHARS)}\n\n... [diff 已截断，如需查看完整上下文请使用只读 Read 工具]`
    : input.diff

  return [
    `请独立审阅以下待合入任务的真实 Git Diff（只读，严禁修改任何文件）：`,
    `\n### 任务目标\n${input.taskDescription}`,
    `\n### 变更文件 (${input.files.length})\n${input.files.map(f => `- ${f}`).join('\n') || '(无)'}`,
    `\n### 静态预检结果（${input.staticReport.verdict}）\n${staticLines}`,
    `\n### Unified Diff\n\`\`\`diff\n${clippedDiff}\n\`\`\``,
    `\n请重点排查：`,
    `1. 边界条件、空值/异常分支与状态一致性漏洞；`,
    `2. 单体文件过度膨胀、重复逻辑或跨层耦合；`,
    `3. 安全隐患（注入、路径越界、敏感数据泄漏）或接口契约漂移。`,
    `\n请严格按以下分级标准输出结论（避免警报疲劳，禁止把超纲需求或风格偏好抬高为告警）：`,
    `- \`approve\`：核心逻辑正确、安全边界稳固、无真实崩溃/竞态/数据丢失缺陷时，**必须直接给出 \`approve\`**（如有锦上添花的轻量建议，只允许用 \`info\` 级别或留空 \`findings: []\`）；`,
    `- \`comment\`：仅当存在具体可复现的边界 Bug 或明显可维护性隐患时使用，对应条目才可用 \`warn\`；严禁针对任务目标未要求的扩展功能（如额外参数、额外测试用例数量）标 \`warn\`；`,
    `- \`request_changes\`：存在明确阻塞合入的真实缺陷（安全漏洞如注入/目录穿越/硬编码密钥、并发竞态、静默吞错丢数据、未捕获崩溃或严重逻辑错误）时使用，对应条目用 \`error\`。`,
    `\n最后仅输出一个 \`\`\`json 代码块：`,
    `\`\`\`json\n{"verdict":"approve | comment | request_changes","summary":"一句话总体结论","findings":[{"severity":"error | warn | info","file":"相对路径","title":"简短标题","detail":"具体问题说明","suggestion":"最小修复建议"}]}\n\`\`\``,
  ].join('\n')
}

export interface RunIndependentCodeReviewInput {
  sessionId: string
  taskId: string
  taskDescription: string
  files: readonly string[]
  diff: string
  staticReport: DiffReviewReport
  workDir: string
  /** Optional commit SHA bound to this review verdict so Redo/Correction invalidates stale caches. */
  commitSha?: string
  /** Optional custom runner for deterministic tests (skips real ACP spawn). */
  agentRunner?: (prompt: string) => Promise<{ result: string; reviewerName?: string }>
}

/**
 * Execute an independent, fresh-context, read-only code review on a task diff
 * and persist the structured verdict into `Task.trace` (`event: 'code_review'`).
 */
export async function runIndependentCodeReview(
  input: RunIndependentCodeReviewInput,
): Promise<IndependentReviewResult> {
  if (isSessionCancelled(input.sessionId)) {
    throw new Error('会话已取消，终止独立审阅')
  }

  const prompt = buildIndependentReviewPrompt({
    taskDescription: input.taskDescription,
    files: input.files,
    diff: input.diff,
    staticReport: input.staticReport,
  })

  let rawOutput: string
  let reviewerName = '独立只读审阅官'

  if (input.agentRunner) {
    const out = await input.agentRunner(prompt)
    rawOutput = out.result
    if (out.reviewerName) reviewerName = out.reviewerName
  } else {
    const orch = await getOrchestratorAgent()
    reviewerName = orch.model ? `独立只读审阅官 (${orch.model})` : '独立只读审阅官'
    const { result } = await executeSingleAgent(
      {
        id: orch.id,
        name: '独立审阅官',
        systemPrompt: REVIEWER_SYSTEM_PROMPT,
        platform: orch.platform,
        model: orch.model || undefined,
        baseUrl: orch.baseUrl || undefined,
        apiKey: orch.apiKey || undefined,
        // Always fresh session + strictly read-only tools + headless permissionMode
        // (undefined auto-rejects interactive asks instead of hanging on empty onChunk)
        // and zero MCP servers (prevents write-capable agenthub/external MCP access).
        sessionId: undefined,
        tools: READ_ONLY_REVIEW_TOOLS,
        permissionMode: undefined,
        disableMcp: true,
        workDir: input.workDir,
        timeoutMs: TIMEOUT.MONITORING,
        rawSystemPrompt: true,
      },
      prompt,
      '',
      () => {},
      input.sessionId,
      input.workDir,
    )
    rawOutput = result
  }

  const parsed = parseIndependentReviewOutput(rawOutput, reviewerName)

  // Persist into Task.trace via conditional write so Diff dialog caches the verdict
  try {
    const task = await prisma.task.findUnique({
      where: { id: input.taskId },
      select: { trace: true, status: true },
    })
    if (task && (task.status === 'reviewing' || task.status === 'completed')) {
      const nextTrace = appendTrace(task.trace || '[]', {
        ts: parsed.reviewedAt,
        event: 'code_review',
        message: `[独立审阅:${parsed.verdict}] ${parsed.summary}`,
        ...(input.commitSha ? { commitSha: input.commitSha } : {}),
        codeReview: parsed,
      })
      await prisma.task.updateMany({
        where: { id: input.taskId, status: { in: ['reviewing', 'completed'] } },
        data: { trace: nextTrace },
      })
    }
  } catch {
    // Best-effort trace persistence; still return review result to caller.
  }

  return parsed
}
