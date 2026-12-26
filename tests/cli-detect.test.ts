import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  claude: '',
  opencode: '',
  codex: '',
}))

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    existsSync: (p: string) => state.allowed.has(String(p)),
  }
})

vi.mock('child_process', () => ({
  execFileSync: vi.fn(),
}))

import { execFileSync } from 'child_process'
import { detectCLIPlatform, detectCLIPlatforms } from '@/lib/cli-detect'

const mockExec = vi.mocked(execFileSync)
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agenthub-cli-detect-'))
  state.claude = join(dir, 'claude.exe')
  state.opencode = join(dir, 'opencode.exe')
  state.codex = join(dir, 'codex.exe')
  for (const file of [state.claude, state.opencode, state.codex]) writeFileSync(file, '')
})

beforeEach(() => {
  vi.clearAllMocks()
  state.allowed.clear()
  delete process.env.AGENTHUB_CLAUDE_EXECUTABLE
  delete process.env.AGENTHUB_OPENCODE_PATH
  delete process.env.AGENTHUB_CODEX_PATH
  delete process.env.CLAUDE_CODE_EXECUTABLE
  delete process.env.CODEX_PATH
  mockExec.mockImplementation((file: string, args?: readonly string[]) => {
    const name = String(file)
    if (name === state.claude && args?.[0] === '--version') return '2.1.0 (Claude Code)' as never
    if (name === state.opencode && args?.[0] === '--version') return '2.3.2' as never
    if (name === state.codex && args?.[0] === '--version') return '0.171.0-alpha.13' as never
    throw new Error('not found')
  })
})

describe('detectCLIPlatforms', () => {
  it('detects all three platforms independently', () => {
    process.env.AGENTHUB_CLAUDE_EXECUTABLE = state.claude
    process.env.AGENTHUB_OPENCODE_PATH = state.opencode
    process.env.AGENTHUB_CODEX_PATH = state.codex
    state.allowed.add(state.claude)
    state.allowed.add(state.opencode)
    state.allowed.add(state.codex)

    const platforms = detectCLIPlatforms()
    expect(platforms.map(p => p.platform)).toEqual(['claude-code', 'opencode', 'codex'])
    expect(platforms.find(p => p.platform === 'claude-code')?.version).toContain('2.1.0')
    expect(platforms.find(p => p.platform === 'opencode')?.version).toBe('2.3.2')
    expect(platforms.find(p => p.platform === 'codex')?.version).toBe('0.171.0-alpha.13')
  })

  it('keeps Claude as the default when several CLIs exist', () => {
    process.env.AGENTHUB_CLAUDE_EXECUTABLE = state.claude
    process.env.AGENTHUB_OPENCODE_PATH = state.opencode
    state.allowed.add(state.claude)
    state.allowed.add(state.opencode)
    expect(detectCLIPlatform()).toBe('claude-code')
  })

  it('returns opencode when Claude is not available', () => {
    process.env.AGENTHUB_OPENCODE_PATH = state.opencode
    state.allowed.add(state.opencode)
    expect(detectCLIPlatform()).toBe('opencode')
  })

  it('returns null when no CLI is available', () => {
    expect(detectCLIPlatform()).toBeNull()
  })

  it.skipIf(process.platform !== 'win32')('P0-3: prefers .exe/.cmd over extensionless Unix shims returned first by where.exe', () => {
    mockExec.mockImplementation((file: string, args?: readonly string[]) => {
      const name = String(file)
      if (name === 'where.exe' && args?.[0] === 'opencode') {
        return 'C:\\Users\\test\\bin\\opencode\r\nC:\\Users\\test\\bin\\opencode.cmd\r\n' as never
      }
      if (name === 'C:\\Users\\test\\bin\\opencode.cmd' && args?.[0] === '--version') {
        return '2.4.0' as never
      }
      throw new Error('not found')
    })
    const platforms = detectCLIPlatforms()
    const oc = platforms.find(p => p.platform === 'opencode')
    expect(oc?.executable).toBe('C:\\Users\\test\\bin\\opencode.cmd')
    expect(oc?.version).toBe('2.4.0')
  })
})
