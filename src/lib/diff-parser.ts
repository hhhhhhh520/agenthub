export type DiffLineKind = 'ctx' | 'add' | 'del' | 'hunk' | 'meta'

export interface DiffLine {
  kind: DiffLineKind
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface SplitDiffRow {
  left: DiffLine | null
  right: DiffLine | null
}

export interface ParsedFileDiff {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  lines: DiffLine[]
  splitRows: SplitDiffRow[]
}

const DIFF_GIT_RE = /^diff --git a\/(.+?) b\/(.+)$/
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function buildSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.kind === 'hunk' || line.kind === 'meta' || line.kind === 'ctx') {
      rows.push({ left: line, right: line })
      i++
      continue
    }
    // Group contiguous del + add block and align side-by-side
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].kind === 'del') {
      dels.push(lines[i++])
    }
    while (i < lines.length && lines[i].kind === 'add') {
      adds.push(lines[i++])
    }
    const maxLen = Math.max(dels.length, adds.length)
    for (let k = 0; k < maxLen; k++) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null })
    }
  }
  return rows
}

/**
 * Pure unified diff parser: splits multi-file Git diff into per-file sections
 * with line numbers, +/- counts, and side-by-side split rows.
 */
export function parseUnifiedDiff(rawDiff: string, fallbackFiles: readonly string[] = []): ParsedFileDiff[] {
  const text = (rawDiff || '').replace(/\r\n/g, '\n')
  if (!text.trim()) {
    return fallbackFiles.map(path => ({
      path,
      status: 'modified',
      additions: 0,
      deletions: 0,
      lines: [],
      splitRows: [],
    }))
  }

  const rawLines = text.split('\n')
  const sections: Array<{ path: string; raw: string[] }> = []
  let current: { path: string; raw: string[] } | null = null

  for (const line of rawLines) {
    const m = line.match(DIFF_GIT_RE)
    if (m) {
      if (current) sections.push(current)
      current = { path: unquoteGitPath(m[2]), raw: [line] }
    } else if (current) {
      current.raw.push(line)
    }
  }
  if (current) sections.push(current)

  // Fallback for non-`diff --git` diffs (e.g. plain unified hunks or binary notice)
  if (sections.length === 0) {
    const path = fallbackFiles[0] || 'changes.diff'
    sections.push({ path, raw: rawLines })
  }

  const parsed: ParsedFileDiff[] = sections.map(sec => {
    let status: ParsedFileDiff['status'] = 'modified'
    let additions = 0
    let deletions = 0
    let oldNo = 0
    let newNo = 0
    let inHunk = false
    const lines: DiffLine[] = []

    for (const rawLine of sec.raw) {
      if (rawLine.startsWith('new file mode')) {
        status = 'added'
        continue
      }
      if (rawLine.startsWith('deleted file mode')) {
        status = 'deleted'
        continue
      }
      if (rawLine.startsWith('rename from ')) {
        status = 'renamed'
        continue
      }
      if (
        rawLine.startsWith('diff --git ')
        || rawLine.startsWith('index ')
        || rawLine.startsWith('--- ')
        || rawLine.startsWith('+++ ')
        || rawLine.startsWith('old mode ')
        || rawLine.startsWith('new mode ')
        || rawLine.startsWith('similarity index ')
        || rawLine.startsWith('rename to ')
      ) {
        continue
      }

      const hunkMatch = rawLine.match(HUNK_RE)
      if (hunkMatch) {
        oldNo = Number(hunkMatch[1])
        newNo = Number(hunkMatch[2])
        inHunk = true
        lines.push({ kind: 'hunk', oldLine: null, newLine: null, text: rawLine })
        continue
      }

      if (rawLine.startsWith('Binary files ') || rawLine.startsWith('GIT binary patch')) {
        lines.push({ kind: 'meta', oldLine: null, newLine: null, text: rawLine })
        continue
      }

      if (!inHunk) {
        if (rawLine.trim()) {
          lines.push({ kind: 'meta', oldLine: null, newLine: null, text: rawLine })
        }
        continue
      }

      if (rawLine.startsWith('+')) {
        additions++
        lines.push({ kind: 'add', oldLine: null, newLine: newNo++, text: rawLine.slice(1) })
      } else if (rawLine.startsWith('-')) {
        deletions++
        lines.push({ kind: 'del', oldLine: oldNo++, newLine: null, text: rawLine.slice(1) })
      } else if (rawLine.startsWith('\\ No newline')) {
        lines.push({ kind: 'meta', oldLine: null, newLine: null, text: rawLine })
      } else {
        // Context line (skip synthetic trailing empty line after final newline)
        if (rawLine === '' && sec.raw[sec.raw.length - 1] === rawLine) continue
        lines.push({
          kind: 'ctx',
          oldLine: oldNo++,
          newLine: newNo++,
          text: rawLine.startsWith(' ') ? rawLine.slice(1) : rawLine,
        })
      }
    }

    return {
      path: sec.path,
      status,
      additions,
      deletions,
      lines,
      splitRows: buildSplitRows(lines),
    }
  })

  // Ensure any file listed by API (e.g. empty/untracked file) also appears in file tree
  const existing = new Set(parsed.map(f => f.path))
  for (const f of fallbackFiles) {
    if (!existing.has(f)) {
      parsed.push({
        path: f,
        status: 'modified',
        additions: 0,
        deletions: 0,
        lines: [],
        splitRows: [],
      })
    }
  }

  return parsed
}
