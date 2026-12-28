/**
 * Project spec reader (Phase 2.10 P0): returns the full spec text (no silent
 * 12k truncation) plus its workspace-relative path so prompts can point the
 * read-only architect at the original file when the prompt copy is clipped.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SPEC_CANDIDATES = ['EVAL_SPEC.md', 'SPEC.md', 'PRD.md', 'docs/EVAL_SPEC.md']

const SCAN_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  'test-results',
  '.agenthub',
  'workspaces',
  '__pycache__',
  '.pytest_cache',
  '.pytest-tmp',
  '.pytest_tmp',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.turbo',
  '.cache',
  'output',
])

const DEFAULT_MAX_EXISTING_FILES = 5000
const DEFAULT_MAX_SCAN_DEPTH = 8

export interface ProjectSpecInfo {
  text: string
  relativePath: string
}

export function readProjectSpecIfPresent(projectDir?: string | null): ProjectSpecInfo | undefined {
  const dir = projectDir?.trim()
  if (!dir) return undefined
  for (const name of SPEC_CANDIDATES) {
    try {
      const full = join(/* turbopackIgnore: true */ dir, name)
      if (existsSync(full) && statSync(full).isFile()) {
        const text = readFileSync(full, 'utf8')
        return { text, relativePath: name }
      }
    } catch {
      // Ignore unreadable spec files
    }
  }
  return undefined
}

/**
 * Breadth-first scan of existing workspace files (POSIX relative paths) so
 * Plan Compiler satisfiability checks recognize pre-existing brownfield files
 * (e.g. `frontend/package.json`, `frontend/index.html`, existing test suites)
 * without forcing the architect to list untouched files in `declared_files`.
 */
export function listExistingProjectFiles(
  projectDir?: string | null,
  opts?: { maxFiles?: number; maxDepth?: number },
): string[] {
  const dir = projectDir?.trim()
  if (!dir) return []
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return []
  } catch {
    return []
  }

  const maxFiles = Math.max(1, opts?.maxFiles ?? DEFAULT_MAX_EXISTING_FILES)
  const maxDepth = Math.max(1, opts?.maxDepth ?? DEFAULT_MAX_SCAN_DEPTH)
  const files: string[] = []
  const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
    { absDir: dir, relDir: '', depth: 0 },
  ]

  while (queue.length > 0 && files.length < maxFiles) {
    const current = queue.shift()!
    let entries
    try {
      entries = readdirSync(current.absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const relPath = current.relDir ? `${current.relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(entry.name)) continue
        if (current.depth + 1 <= maxDepth) {
          queue.push({
            absDir: join(/* turbopackIgnore: true */ current.absDir, entry.name),
            relDir: relPath,
            depth: current.depth + 1,
          })
        }
      } else if (entry.isFile()) {
        files.push(relPath)
        if (files.length >= maxFiles) break
      }
    }
  }

  return files
}

const SOURCE_FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|php|vue|svelte|css|scss|less|sql)$/i
const DEFAULT_LARGE_FILE_MIN_LINES = 600
const DEFAULT_LARGE_FILE_MIN_BYTES = 12_000
const DEFAULT_LARGE_FILE_MAX_BYTES = 1_000_000
const DEFAULT_LARGE_FILE_MAX_RESULTS = 10

export interface LargeSourceFileHint {
  path: string
  lines: number
}

/**
 * Identify oversized existing source files (>=600 lines) in a brownfield repo
 * so the architect prompt can nudge extracting cohesive helper modules instead
 * of appending hundreds of new lines to an already-bloated monolith.
 */
export function detectLargeSourceFiles(
  projectDir?: string | null,
  existingFiles: readonly string[] = [],
  opts?: { minLines?: number; maxResults?: number },
): LargeSourceFileHint[] {
  const dir = projectDir?.trim()
  if (!dir || existingFiles.length === 0) return []
  const minLines = Math.max(100, opts?.minLines ?? DEFAULT_LARGE_FILE_MIN_LINES)
  const maxResults = Math.max(1, opts?.maxResults ?? DEFAULT_LARGE_FILE_MAX_RESULTS)
  const minBytes = minLines >= DEFAULT_LARGE_FILE_MIN_LINES ? DEFAULT_LARGE_FILE_MIN_BYTES : 0
  const hits: LargeSourceFileHint[] = []

  for (const relPath of existingFiles) {
    if (!SOURCE_FILE_EXT_RE.test(relPath)) continue
    try {
      const full = join(/* turbopackIgnore: true */ dir, ...relPath.split('/'))
      const st = statSync(full)
      if (!st.isFile() || st.size < minBytes || st.size > DEFAULT_LARGE_FILE_MAX_BYTES) continue
      const content = readFileSync(full, 'utf8')
      const lines = content.split(/\r?\n/).length
      if (lines >= minLines) {
        hits.push({ path: relPath, lines })
      }
    } catch {
      // Ignore unreadable files
    }
  }

  return hits
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
    .slice(0, maxResults)
}
