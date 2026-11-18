import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { git } from '../src/lib/u14/git'
import { quarantineUndeclared } from '../src/lib/u14/workspace'

describe('quarantineUndeclared keeps tracked files intact', () => {
  let shared: string
  let worktree: string
  let quarantine: string
  beforeEach(() => {
    shared = mkdtempSync(join(tmpdir(), 'u14-shared-'))
    worktree = mkdtempSync(join(tmpdir(), 'u14-wt-'))
    quarantine = mkdtempSync(join(tmpdir(), 'u14-q-'))
    git(['init', '-q'], worktree)
    git(['config', 'user.email', 't@t'], worktree)
    git(['config', 'user.name', 't'], worktree)
    writeFileSync(join(worktree, 'notes.txt'), 'baseline\n')
    git(['add', '-A'], worktree)
    git(['commit', '-qm', 'base'], worktree)
    writeFileSync(join(worktree, 'notes.txt'), 'agent edit\n')
  })
  afterEach(() => {
    rmSync(shared, { recursive: true, force: true })
    rmSync(worktree, { recursive: true, force: true })
    rmSync(quarantine, { recursive: true, force: true })
  })

  it('copies the edit but restores the tracked file in the worktree', () => {
    const undeclared = ['notes.txt']
    quarantineUndeclared(worktree, [], [], shared, quarantine, undeclared)

    expect(undeclared).toHaveLength(0)
    expect(existsSync(join(quarantine, 'notes.txt'))).toBe(true)
    expect(readFileSync(join(quarantine, 'notes.txt'), 'utf8')).toBe('agent edit\n')
    expect(existsSync(join(worktree, 'notes.txt'))).toBe(true)
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('baseline\n')
  })

  it('discards a staged edit as well as the worktree edit', () => {
    git(['add', 'notes.txt'], worktree)
    const undeclared = ['notes.txt']
    quarantineUndeclared(worktree, [], [], shared, quarantine, undeclared)
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('baseline\n')
    expect(git(['-C', worktree, 'status', '--porcelain', '-z']).replace(/\0/g, '')).toBe('')
  })

  it('restores a tracked file that the agent deleted', () => {
    rmSync(join(worktree, 'notes.txt'))
    const undeclared = ['notes.txt']
    quarantineUndeclared(worktree, [], [], shared, quarantine, undeclared)
    expect(existsSync(join(worktree, 'notes.txt'))).toBe(true)
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('baseline\n')
  })
})
