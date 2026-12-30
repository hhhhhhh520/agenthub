/**
 * Deterministic pre-accept diff hygiene & code-quality static audit (Phase 2.11 #2).
 *
 * Pure L0 contract module with ZERO Node.js built-ins (safe to import from both
 * server services and client UI components). Catches high-signal quality &
 * security regressions in milliseconds without spending extra LLM tokens:
 * - Hardcoded secret literals (`error` -> blocks completion/accept)
 * - Oversized monolithic file bloat (>= 600 lines & >= 120 added lines)
 * - Stray debug breakpoints / console.log in production source
 * - Silent empty catch / Python bare except
 * - Unfinished stub placeholders (`TODO`/`FIXME`/`NotImplementedError`)
 * - TypeScript `@ts-ignore` / `@ts-nocheck` / heavy `as any` escapes
 */

export type DiffReviewSeverity = 'error' | 'warn' | 'info'
export type DiffReviewVerdict = 'pass' | 'warn' | 'block'

export type DiffReviewFindingCode =
  | 'POTENTIAL_SECRET_LITERAL'
  | 'LARGE_FILE_BLOAT'
  | 'EMPTY_CATCH_OR_BARE_EXCEPT'
  | 'DEBUG_LEFTOVER'
  | 'TODO_OR_STUB_PLACEHOLDER'
  | 'UNSAFE_TYPE_ESCAPE'

export interface DiffReviewFinding {
  severity: DiffReviewSeverity
  code: DiffReviewFindingCode
  file: string
  line?: number
  message: string
  suggestion: string
}

export interface DiffReviewReport {
  verdict: DiffReviewVerdict
  summary: string
  findings: DiffReviewFinding[]
  stats: {
    filesReviewed: number
    addedLines: number
    deletedLines: number
    largeFilesCount: number
  }
}

export interface IndependentReviewFinding {
  severity: DiffReviewSeverity
  file: string
  title: string
  detail: string
  suggestion?: string
}

export interface IndependentReviewResult {
  verdict: 'approve' | 'request_changes' | 'comment'
  summary: string
  findings: IndependentReviewFinding[]
  reviewerAgent?: string
  reviewedAt: string
}

const SOURCE_CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|php|vue|svelte)$/i
const TS_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i
const PY_EXT_RE = /\.py$/i
const TEST_OR_FIXTURE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|stories|examples?)\/|\.(?:test|spec|stories)\.[a-z0-9]+$/i
const CLI_OR_SCRIPT_PATH_RE = /(?:^|\/)(?:scripts?|cli|commands?|bin)\/|(?:^|\/)cli\.[cm]?[jt]sx?$/i

const SECRET_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'Private Key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { label: 'GitHub PAT', re: /\bgh[pousr]_[A-Za-z0-9]{24,}\b/ },
  { label: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'API Secret Key (sk-*)', re: /\bsk-(?!test|mock|dummy|fake|example|your|placeholder|xxxx)[A-Za-z0-9_-]{24,}\b/i },
]

const DEBUG_BREAKPOINT_RE = /\b(?:debugger\s*;?|pdb\.set_trace\s*\(\)|breakpoint\s*\(\))/
const CONSOLE_LOG_RE = /\bconsole\.log\s*\(/
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/
const BARE_EXCEPT_RE = /^\s*except\s*:\s*(?:#.*)?$/
const STUB_PLACEHOLDER_RE = /\bNotImplementedError\b|throw\s+new\s+Error\s*\(\s*['"]not\s+implemented/i
const TODO_COMMENT_RE = /(?:\/\/|#)\s*(?:TODO|FIXME|XXX)\b/i
const TS_SUPPRESS_RE = /@ts-(?:ignore|nocheck)\b/
const AS_ANY_RE = /\bas\s+any\b/g

interface ParsedAddedFile {
  path: string
  added: Array<{ line: number; text: string }>
  deletedCount: number
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function parseAddedLinesByFile(diff: string): ParsedAddedFile[] {
  const files: ParsedAddedFile[] = []
  let current: ParsedAddedFile | null = null
  let newLineNum = 0

  for (const rawLine of diff.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      const match = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/)
      const path = match ? normalizePath(match[2]) : ''
      current = { path, added: [], deletedCount: 0 }
      files.push(current)
      newLineNum = 0
      continue
    }
    if (!current) continue
    if (rawLine.startsWith('+++ b/')) {
      current.path = normalizePath(rawLine.slice('+++ b/'.length))
      continue
    }
    if (rawLine.startsWith('--- ')) continue
    if (rawLine.startsWith('@@ ')) {
      const hunk = rawLine.match(/\+(\d+)/)
      newLineNum = hunk ? Number.parseInt(hunk[1], 10) : 0
      continue
    }
    if (rawLine.startsWith('+')) {
      current.added.push({ line: newLineNum, text: rawLine.slice(1) })
      if (newLineNum > 0) newLineNum++
    } else if (rawLine.startsWith('-')) {
      current.deletedCount++
    } else if (!rawLine.startsWith('\\')) {
      if (newLineNum > 0) newLineNum++
    }
  }
  return files.filter(f => Boolean(f.path))
}

export const LARGE_FILE_LINE_THRESHOLD = 600
export const LARGE_FILE_MIN_ADDED_LINES = 120

/**
 * Run deterministic static quality & hygiene review on a task diff before Accept.
 */
export function auditTaskDiffHygiene(input: {
  diff: string
  files: readonly string[]
  /** Optional post-change line counts keyed by normalized relative path. */
  postFileLineCounts?: Readonly<Record<string, number>>
}): DiffReviewReport {
  const parsed = parseAddedLinesByFile(input.diff || '')
  const findings: DiffReviewFinding[] = []
  let totalAdded = 0
  let totalDeleted = 0
  let largeFilesCount = 0

  const lineCountsNorm = new Map<string, number>()
  for (const [k, v] of Object.entries(input.postFileLineCounts ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      lineCountsNorm.set(normalizePath(k).toLowerCase(), v)
    }
  }

  for (const file of parsed) {
    const rel = file.path
    const lower = rel.toLowerCase()
    const isTest = TEST_OR_FIXTURE_RE.test(lower)
    const isCliOrScript = CLI_OR_SCRIPT_PATH_RE.test(lower)
    const isSource = SOURCE_CODE_EXT_RE.test(lower)
    const isTs = TS_EXT_RE.test(lower)
    const isPy = PY_EXT_RE.test(lower)

    totalAdded += file.added.length
    totalDeleted += file.deletedCount

    // 1. Oversized monolithic file bloat check
    if (isSource && !isTest) {
      const totalLines = lineCountsNorm.get(lower)
      if (
        typeof totalLines === 'number'
        && totalLines >= LARGE_FILE_LINE_THRESHOLD
        && file.added.length >= LARGE_FILE_MIN_ADDED_LINES
      ) {
        largeFilesCount++
        findings.push({
          severity: 'warn',
          code: 'LARGE_FILE_BLOAT',
          file: rel,
          message: `文件已膨胀至 ${totalLines} 行（本次新增 +${file.added.length} 行），存在单体耦合风险`,
          suggestion: '建议将新增独立职责拆分到同目录小模块，原文件仅保留薄入口接线',
        })
      }
    }

    let asAnyCount = 0
    let debugCount = 0
    let todoCount = 0

    for (const entry of file.added) {
      const text = entry.text

      // 2. Hardcoded secret literals in non-test files (blocking error)
      if (!isTest) {
        for (const pat of SECRET_PATTERNS) {
          if (pat.re.test(text)) {
            findings.push({
              severity: 'error',
              code: 'POTENTIAL_SECRET_LITERAL',
              file: rel,
              line: entry.line || undefined,
              message: `新增代码疑似包含硬编码密钥（${pat.label}）`,
              suggestion: '请移除硬编码密钥并改由环境变量读取',
            })
            break
          }
        }
      }

      if (!isSource || isTest) continue

      // 3. Debug leftovers (allow legitimate stdout console.log in CLI commands & scripts, still catch breakpoints)
      if (DEBUG_BREAKPOINT_RE.test(text) || (!isCliOrScript && CONSOLE_LOG_RE.test(text))) {
        debugCount++
        if (debugCount === 1) {
          findings.push({
            severity: 'warn',
            code: 'DEBUG_LEFTOVER',
            file: rel,
            line: entry.line || undefined,
            message: '新增生产源码包含调试断点或 console.log 残留',
            suggestion: '移除临时调试语句或改用结构化日志',
          })
        }
      }

      // 4. Silent empty catch / Python bare except
      if (EMPTY_CATCH_RE.test(text) || (isPy && BARE_EXCEPT_RE.test(text))) {
        findings.push({
          severity: 'warn',
          code: 'EMPTY_CATCH_OR_BARE_EXCEPT',
          file: rel,
          line: entry.line || undefined,
          message: isPy ? '新增 Python 裸 `except:` 会吞掉 KeyboardInterrupt/SystemExit 与未知异常' : '新增空 `catch {}` 无注释且静默吞错',
          suggestion: isPy ? '请捕获具体异常类型并处理或记录' : '请显式处理异常，或至少在 catch 内写明忽略原因',
        })
      }

      // 5. Unfinished stubs / TODO
      if (STUB_PLACEHOLDER_RE.test(text) || TODO_COMMENT_RE.test(text)) {
        todoCount++
        if (todoCount === 1) {
          findings.push({
            severity: 'warn',
            code: 'TODO_OR_STUB_PLACEHOLDER',
            file: rel,
            line: entry.line || undefined,
            message: '新增源码包含未实现占位或 TODO/FIXME 标记',
            suggestion: '确认是否遗漏关键分支逻辑，合入前补齐实现或移除无用占位',
          })
        }
      }

      // 6. TypeScript type-safety escapes
      if (isTs) {
        if (TS_SUPPRESS_RE.test(text)) {
          findings.push({
            severity: 'warn',
            code: 'UNSAFE_TYPE_ESCAPE',
            file: rel,
            line: entry.line || undefined,
            message: '新增代码使用 @ts-ignore / @ts-nocheck 绕过类型检查',
            suggestion: '请修复根因类型定义，或使用带原因说明的精准类型收窄',
          })
        }
        const anyMatches = text.match(AS_ANY_RE)
        if (anyMatches) asAnyCount += anyMatches.length
      }
    }

    if (isTs && !isTest && asAnyCount >= 3) {
      findings.push({
        severity: 'warn',
        code: 'UNSAFE_TYPE_ESCAPE',
        file: rel,
        message: `新增代码包含 ${asAnyCount} 处 \`as any\` 类型逃逸`,
        suggestion: '建议使用明确接口或 `unknown` + 类型守卫替代 `as any`',
      })
    }
  }

  const capped = findings.slice(0, 20)
  const errorCount = capped.filter(f => f.severity === 'error').length
  const warnCount = capped.filter(f => f.severity === 'warn').length
  const verdict: DiffReviewVerdict = errorCount > 0 ? 'block' : warnCount > 0 ? 'warn' : 'pass'

  const summary = verdict === 'block'
    ? `发现 ${errorCount} 项阻断级问题（如疑似硬编码密钥），建议修复后再合入`
    : verdict === 'warn'
      ? `发现 ${warnCount} 项代码质量/膨胀提醒，建议合入前核对`
      : `静态代码质量检查通过（${parsed.length || input.files.length} 个文件，+${totalAdded} / -${totalDeleted}）`

  return {
    verdict,
    summary,
    findings: capped,
    stats: {
      filesReviewed: parsed.length || input.files.length,
      addedLines: totalAdded,
      deletedLines: totalDeleted,
      largeFilesCount,
    },
  }
}
