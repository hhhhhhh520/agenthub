import { describe, it, expect } from 'vitest'

import { auditChangedFiles, normalizePath } from '@/lib/execution/audit'
import { appendTrace, type TraceEntry, type ReviewTraceEntry } from '@/lib/execution/trace'

/**
 *  Characterization tests for the leaf modules extracted out of services/execution.ts.
 *  These lock in the EXISTING behavior so the refactor is provably behavior-preserving.
 *  Written BEFORE the implementation (TDD): the imports must fail until the modules exist.
 */

const tasks = (declaredFiles: string[]) => declaredFiles.map(d => ({ declaredFiles: d }))

describe('auditChangedFiles (pure batch attribution)', () => {
  it('splits changed files into declared / undeclared using normalized paths', () => {
    const result = auditChangedFiles(
      ['src/app/page.tsx', 'src/lib/other.ts', 'docs/README.md'],
      tasks([JSON.stringify(['src/app/page.tsx'])]),
    )

    expect(result).toEqual({
      status: 'pass',
      changedFiles: ['src/app/page.tsx', 'src/lib/other.ts', 'docs/README.md'],
      batchDeclared: ['src/app/page.tsx'],
      batchUndeclared: ['src/lib/other.ts', 'docs/README.md'],
    })
  })

  it('deduplicates declared files and keeps the first original spelling', () => {
    const result = auditChangedFiles(
      ['src/App.tsx'],
      tasks([
        JSON.stringify(['src/App.tsx']),
        JSON.stringify(['./src\\app.tsx', 'src/App.tsx']),
      ]),
    )

    expect(result.status).toBe('pass')
    if (result.status !== 'pass') return
    // normalized key is the same for all three spellings; first original wins
    expect(result.batchDeclared).toEqual(['src/App.tsx'])
    expect(result.batchUndeclared).toEqual([])
  })

  it('normalizes backslashes, leading ./ and case (Windows is case-insensitive)', () => {
    expect(normalizePath('.\\src\\App.tsx')).toBe('src/app.tsx')
    expect(normalizePath('./src/app.tsx')).toBe('src/app.tsx')
    expect(normalizePath('SRC/APP.TSX')).toBe('src/app.tsx')

    const result = auditChangedFiles(['src/app.tsx'], tasks([JSON.stringify(['.\\SRC\\App.tsx'])]))
    expect(result.status).toBe('pass')
    if (result.status !== 'pass') return
    expect(result.batchDeclared).toEqual(['.\\SRC\\App.tsx'])
    expect(result.batchUndeclared).toEqual([])
  })

  it('skips non-sensitive undeclared checks when ALL declaredFiles are empty, but STILL flags sensitive files (P0-6)', () => {
    const clean = auditChangedFiles(
      ['src/anything.ts', 'docs/notes.md'],
      tasks(['[]', '', 'not-json']),
    )
    expect(clean.status).toBe('pass')
    if (clean.status === 'pass') {
      expect(clean.batchDeclared).toEqual([])
      expect(clean.batchUndeclared).toEqual([])
    }

    const sensitive = auditChangedFiles(
      ['package.json', 'secrets/.env', 'anything.ts'],
      tasks(['[]', '', 'not-json']),
    )
    expect(sensitive.status).toBe('violation')
    if (sensitive.status === 'violation') {
      expect(sensitive.sensitiveViolations).toEqual(['package.json', 'secrets/.env'])
      expect(sensitive.batchUndeclared).toEqual(['package.json', 'secrets/.env'])
    }
  })

  it('returns a violation carrying sensitiveViolations when an undeclared sensitive path changed', () => {
    const result = auditChangedFiles(
      ['src/app.tsx', 'package.json', 'secrets/.env', 'README.md'],
      tasks([JSON.stringify(['src/app.tsx'])]),
    )

    expect(result.status).toBe('violation')
    if (result.status !== 'violation') return
    expect(result.sensitiveViolations).toEqual(expect.arrayContaining(['package.json', 'secrets/.env']))
    expect(result.sensitiveViolations).not.toContain('README.md')
    expect(result.batchUndeclared).toEqual(['package.json', 'secrets/.env', 'README.md'])
    expect(result.batchDeclared).toEqual(['src/app.tsx'])
  })

  it('does not flag a sensitive path that was declared', () => {
    const result = auditChangedFiles(
      ['package.json'],
      tasks([JSON.stringify(['package.json'])]),
    )
    expect(result.status).toBe('pass')
  })
})

describe('appendTrace (trace.ts)', () => {
  it('appends to a valid JSON array', () => {
    const existing = JSON.stringify([{ ts: 't0', event: 'start' }])
    const next = appendTrace(existing, { ts: 't1', event: 'success' })
    expect(JSON.parse(next)).toEqual([
      { ts: 't0', event: 'start' },
      { ts: 't1', event: 'success' },
    ])
  })

  it('treats empty / malformed input as a fresh array containing only the entry', () => {
    const entry: TraceEntry = { ts: 't1', event: 'error', message: 'boom' }
    for (const base of ['', 'not-json', '{}']) {
      expect(JSON.parse(appendTrace(base, entry))).toEqual([entry])
    }
  })

  it('supports the reserved review event type (type only, no production wiring)', () => {
    const reviewEntry: ReviewTraceEntry = { ts: 't2', event: 'review', message: 'future U14 review' }
    const next = appendTrace('[]', reviewEntry)
    expect(JSON.parse(next)[0]).toEqual(reviewEntry)
  })
})
