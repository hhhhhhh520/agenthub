/**
 * Regression for U14 task diff file discovery.
 * Porcelain status must preserve the leading status columns and expand new
 * untracked directories into individual files.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { git } from '../src/lib/u14/git'
import { changedPaths } from '../src/lib/execution/u14-pipeline'

describe('U14 changedPaths', () => {
  let dir: string
  let base: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'u14-diff-'))
    git(['init', '-q'], dir)
    git(['config', 'user.email', 't@t'], dir)
    git(['config', 'user.name', 't'], dir)
    writeFileSync(join(dir, 'tracked.txt'), 'one\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'base'], dir)
    base = git(['-C', dir, 'rev-parse', 'HEAD'], dir).trim()
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps the first character of modified filenames', () => {
    writeFileSync(join(dir, 'notes.txt'), 'two\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'add notes'], dir)
    writeFileSync(join(dir, 'notes.txt'), 'changed\n')
    expect(changedPaths(dir, base)).toContain('notes.txt')
  })

  it('expands untracked files inside a new directory', () => {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'main.txt'), 'hello\n')
    expect(changedPaths(dir, base)).toContain('src/main.txt')
  })

  it('does not report the collapsed directory name', () => {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'main.txt'), 'hello\n')
    expect(changedPaths(dir, base)).not.toContain('src/')
  })

  it('includes staged edits relative to the baseline', () => {
    writeFileSync(join(dir, 'tracked.txt'), 'staged\n')
    git(['add', 'tracked.txt'], dir)
    expect(changedPaths(dir, base)).toContain('tracked.txt')
  })

  it('includes deletions of existing files', () => {
    rmSync(join(dir, 'tracked.txt'))
    expect(changedPaths(dir, base)).toContain('tracked.txt')
  })

  it('includes both sides of a git mv', () => {
    git(['mv', 'tracked.txt', 'renamed.txt'], dir)
    const paths = changedPaths(dir, base)
    expect(paths).toContain('tracked.txt')
    expect(paths).toContain('renamed.txt')
  })

  it('preserves the original filename case from Git', () => {
    rmSync(join(dir, 'tracked.txt'))
    writeFileSync(join(dir, 'Notes.txt'), 'one\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'rename case'], dir)
    base = git(['-C', dir, 'rev-parse', 'HEAD'], dir).trim()
    writeFileSync(join(dir, 'Notes.txt'), 'edited\n')
    expect(changedPaths(dir, base)).toContain('Notes.txt')
  })
})
