/**
 * Lightweight, zero-dependency code & API-contract signature extractor (2A).
 *
 * Reads upstream declared files directly from a downstream task's U14 worktree
 * (which already merges the dependency closure commits) and extracts real route
 * handlers, Pydantic/TS models, exported symbols, and contract snippets so
 * downstream agents never have to guess field names from truncated prose.
 */
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'

const MAX_SOURCE_BYTES = 256 * 1024
const DEFAULT_MAX_PER_FILE = 850
const DEFAULT_MAX_TOTAL = 2400

const CONTRACT_FILE_RE = /(?:^|\/)(?:(?:api[_-]?)?contract|openapi|swagger|schema|types)\.(?:md|json|ya?ml|ts|d\.ts|py|graphql|proto)$/i
const PYTHON_FILE_RE = /\.py$/i
const TS_JS_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$/i

function isSubPath(target: string, root: string): boolean {
  const t = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target)
  const r = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  return t === r || t.startsWith(r + sep)
}

function resolveSafeFile(worktreeDir: string, relPath: string): string | null {
  const cleaned = relPath.trim()
  if (!cleaned) return null
  if (isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('/') || cleaned.startsWith('\\')) {
    return null
  }
  const parts = cleaned.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.some(p => p === '..')) return null
  const full = resolve(worktreeDir, ...parts)
  if (!isSubPath(full, worktreeDir)) return null
  return full
}

/** Extract Python FastAPI/Flask routes, Pydantic/TypedDict/Enum classes & fields, and top-level defs. */
export function extractPythonSkeleton(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Route decorators: @app.get("/api/..."), @router.post(...)
    if (/^@[a-zA-Z_][\w.]*\.(?:get|post|put|delete|patch|api_route|websocket|route)\s*\(/.test(trimmed)) {
      out.push(trimmed)
      // Capture multi-line decorator closing + following def signature
      let j = i + 1
      while (j < lines.length && j <= i + 6) {
        const nextTrim = lines[j].trim()
        if (!nextTrim) { j++; continue }
        if (/^(?:async\s+)?def\s+/.test(nextTrim) || nextTrim.startsWith('@')) {
          out.push(nextTrim)
          if (/^(?:async\s+)?def\s+/.test(nextTrim)) {
            // Capture multi-line def signature until ':'
            let k = j
            while (!lines[k].includes(':') && k + 1 < lines.length && k < j + 5) {
              k++
              out.push('  ' + lines[k].trim())
            }
            j = k
            break
          }
        } else if (!trimmed.includes(')')) {
          out.push('  ' + nextTrim)
        } else {
          break
        }
        j++
      }
      i = j + 1
      continue
    }

    // Top-level classes (Pydantic BaseModel, TypedDict, dataclass, Enum, etc.)
    if (/^class\s+[A-Za-z_]\w*/.test(line)) {
      out.push(trimmed)
      let j = i + 1
      let fieldCount = 0
      while (j < lines.length && fieldCount < 24) {
        const sub = lines[j]
        const subTrim = sub.trim()
        if (!subTrim || subTrim.startsWith('#')) { j++; continue }
        // Stop on dedent back to column 0
        if (!/^\s+/.test(sub)) break
        // Include typed fields, enum members, or method headers inside class
        if (
          /^\s{2,4}[a-zA-Z_]\w*\s*(?::|=)/.test(sub)
          || /^\s{2,4}(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\(/.test(sub)
        ) {
          if (!subTrim.startsWith('def _') && !subTrim.startsWith('async def _')) {
            out.push('  ' + subTrim)
            fieldCount++
          }
        }
        j++
      }
      i = j
      continue
    }

    // Top-level public function definitions
    if (/^(?:async\s+)?def\s+[a-zA-Z]\w*\s*\(/.test(line)) {
      out.push(trimmed)
      let k = i
      while (!lines[k].includes(':') && k + 1 < lines.length && k < i + 4) {
        k++
        out.push('  ' + lines[k].trim())
      }
      i = k + 1
      continue
    }

    // Top-level router prefix or uppercase constants (e.g. API_PREFIX, SSE_EVENT_*)
    if (/^(?:[A-Z][A-Z0-9_]{2,}\s*=|router\s*=\s*APIRouter\s*\()/.test(line)) {
      out.push(trimmed.slice(0, 140))
    }

    i++
  }

  return out.join('\n').trim()
}

/** Extract TypeScript/JavaScript exported interfaces, types, enums, classes, functions, and consts. */
export function extractTsJsSkeleton(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Exported interface / enum / object type literal: capture balanced block
    if (/^export\s+(?:declare\s+)?(?:interface|enum)\s+\w+/.test(trimmed) || /^export\s+type\s+\w+[^=]*=\s*\{/.test(trimmed)) {
      out.push(trimmed)
      let braceDepth = (trimmed.match(/\{/g)?.length ?? 0) - (trimmed.match(/\}/g)?.length ?? 0)
      let j = i + 1
      let captured = 0
      while (braceDepth > 0 && j < lines.length && captured < 28) {
        const sub = lines[j]
        const subTrim = sub.trim()
        braceDepth += (sub.match(/\{/g)?.length ?? 0) - (sub.match(/\}/g)?.length ?? 0)
        if (subTrim && !subTrim.startsWith('//')) {
          out.push(braceDepth <= 0 ? subTrim : '  ' + subTrim)
          captured++
        }
        j++
      }
      i = j
      continue
    }

    // Exported single-line/union type alias
    if (/^export\s+type\s+\w+/.test(trimmed)) {
      out.push(trimmed)
      let j = i + 1
      while (j < lines.length && j <= i + 6 && /^\s*[|&]/.test(lines[j])) {
        out.push('  ' + lines[j].trim())
        j++
      }
      i = j
      continue
    }

    // Exported function / class / const / default function signature
    if (/^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const)\s+\w+/.test(trimmed)) {
      const header = trimmed.replace(/\{\s*$/, '').trim()
      out.push(header.slice(0, 180))
      i++
      continue
    }

    // Express/Fastify/Hono/Next route handlers
    if (/^(?:export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)|(?:app|router)\.(?:get|post|put|patch|delete)\s*\()/.test(trimmed)) {
      out.push(trimmed.slice(0, 180))
      i++
      continue
    }

    i++
  }

  return out.join('\n').trim()
}

function extractContractSnippet(source: string, maxChars: number): string {
  return source.replace(/\r\n?/g, '\n').trim().slice(0, maxChars)
}

export function extractFileSignatureSkeleton(relPath: string, source: string, maxChars = DEFAULT_MAX_PER_FILE): string {
  const norm = relPath.replace(/\\/g, '/')
  if (CONTRACT_FILE_RE.test(norm)) {
    return extractContractSnippet(source, maxChars)
  }
  if (PYTHON_FILE_RE.test(norm)) {
    return extractPythonSkeleton(source).slice(0, maxChars).trim()
  }
  if (TS_JS_FILE_RE.test(norm)) {
    return extractTsJsSkeleton(source).slice(0, maxChars).trim()
  }
  return ''
}

/**
 * Extract a compact signature skeleton for a list of upstream declared files
 * materialized inside `worktreeDir`.
 *
 * Prioritizes explicit contract/schema files first, then source code files,
 * skipping test files so the context budget goes strictly to real interfaces.
 */
export function extractUpstreamCodeSkeleton(
  worktreeDir: string,
  upstreamFiles: string[],
  opts?: { maxPerFile?: number; maxTotalChars?: number },
): string {
  if (!worktreeDir || upstreamFiles.length === 0) return ''

  const maxPerFile = opts?.maxPerFile ?? DEFAULT_MAX_PER_FILE
  const maxTotalChars = opts?.maxTotalChars ?? DEFAULT_MAX_TOTAL

  const uniqueFiles = [...new Set(upstreamFiles.map(f => f.trim()).filter(Boolean))]
  const prioritized = uniqueFiles
    .filter(f => !TEST_FILE_RE.test(f.replace(/\\/g, '/')))
    .sort((a, b) => {
      const aContract = CONTRACT_FILE_RE.test(a.replace(/\\/g, '/')) ? 0 : 1
      const bContract = CONTRACT_FILE_RE.test(b.replace(/\\/g, '/')) ? 0 : 1
      return aContract - bContract
    })

  const sections: string[] = []
  let totalLen = 0

  for (const rel of prioritized) {
    if (totalLen >= maxTotalChars) break
    const full = resolveSafeFile(worktreeDir, rel)
    if (!full || !existsSync(full)) continue
    let source = ''
    try {
      const lstat = lstatSync(full)
      if (lstat.isSymbolicLink()) continue
      const stat = statSync(full)
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SOURCE_BYTES) continue
      source = readFileSync(full, 'utf8')
    } catch {
      continue
    }

    const remaining = maxTotalChars - totalLen
    const snippet = extractFileSignatureSkeleton(rel, source, Math.min(maxPerFile, remaining))
    if (!snippet) continue

    const block = `### ${rel.replace(/\\/g, '/')}\n${snippet}`
    if (totalLen + block.length > maxTotalChars && sections.length > 0) break
    sections.push(block.slice(0, Math.max(0, maxTotalChars - totalLen)))
    totalLen += block.length + 2
  }

  return sections.join('\n\n').trim()
}
