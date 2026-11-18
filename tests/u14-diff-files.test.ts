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
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'u14-diff-'))
    git(['init', '-q'], dir)
    git(['config', 'user.email', 't@t'], dir)
    git(['config', 'user.name', 't'], dir)
    writeFileSync(join(dir, 'tracked.txt'), 'one\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'base'], dir)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps the first character of modified filenames', () => {
    writeFileSync(join(dir, 'notes.txt'), 'two\n')
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'add notes'], dir)
    writeFileSync(join(dir, 'notes.txt'), 'changed\n')
    expect(changedPaths(dir)).toContain('notes.txt')
  })

  it('expands untracked files inside a new directory', () => {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'main.txt'), 'hello\n')
    expect(changedPaths(dir)).toContain('src/main.txt')
  })

  it('does not report the collapsed directory name', () => {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'main.txt'), 'hello\n')
    expect(changedPaths(dir)).not.toContain('src/')
  })
})
