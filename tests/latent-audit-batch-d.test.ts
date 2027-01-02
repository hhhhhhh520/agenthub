import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureSessionWorkspace, git, readMeta } from '@/lib/u14/workspace'
import { evaluateSessionReviewReadiness } from '@/lib/review-readiness'
import { parseIndependentReviewOutput } from '@/lib/services/independent-reviewer'
import {
  clearSessionArchitecture,
  loadSessionArchitecture,
  saveSessionArchitecture,
} from '@/lib/contracts/session-artifacts'
import { resolveExplicitIntentAction } from '@/lib/services/explicit-intent'

describe('Batch D — P2 Boundary & Hygiene Regressions', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-batch-d-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('P2-1: git-shared fast mode succeeds when projectDir is checked out on branch named "base"', async () => {
    const projectDir = join(tempDir, 'base-repo')
    const workspaceRoot = join(tempDir, 'ws')
    mkdirSync(projectDir, { recursive: true })
    git(['init', '-b', 'base'], projectDir)
    git(['config', 'user.email', 'test@example.com'], projectDir)
    git(['config', 'user.name', 'Test'], projectDir)
    writeFileSync(join(projectDir, 'index.ts'), 'export const ok = true\n', 'utf8')
    git(['add', '-A'], projectDir)
    git(['commit', '-m', 'init on base branch'], projectDir)

    await ensureSessionWorkspace({
      sessionId: 'sess-base-branch',
      projectDir,
      workspaceRoot,
      workspaceMode: 'fast',
      fastThreshold: 0,
      nodeModulesMode: 'none',
    })

    const meta = readMeta('sess-base-branch', workspaceRoot)
    expect(meta.workspaceMode).toBe('git-shared')
    expect(meta.acceptedSha).toBeTruthy()
  })

  it('P2-5a: evaluateSessionReviewReadiness uses verification-spec (catches conflicting FAIL+PASS) and counts blocked tasks as unfinished', () => {
    const conflicting = evaluateSessionReviewReadiness({
      phase: 'done',
      tasks: [
        { id: 't1', status: 'completed', result: 'ok' },
        { id: 'verify-1', status: 'completed', result: 'VERIFY_RESULT: FAIL\nVERIFY_RESULT: PASS' },
      ],
    })
    expect(conflicting.verificationPassed).toBe(false)
    expect(conflicting.isReadyToAccept).toBe(false)

    const withBlocked = evaluateSessionReviewReadiness({
      phase: 'done',
      tasks: [
        { id: 't1', status: 'completed', result: 'ok' },
        { id: 't2', status: 'blocked', result: null },
      ],
    })
    expect(withBlocked.unfinishedTaskCount).toBe(1)
    expect(withBlocked.isReadyToAccept).toBe(false)
  })

  it('P2-5b: parseIndependentReviewOutput ignores unrelated prose JSON, supports description alias, and never says clean on request_changes', () => {
    const unrelatedJson = '检查时注意到配置 {"timeout": 3000}，但后续 JSON 截断 {"verdict":"request_changes'
    const res1 = parseIndependentReviewOutput(unrelatedJson)
    expect(res1.verdict).toBe('comment')
    expect(res1.summary).not.toBe('独立审阅未发现明显缺陷')
    expect(res1.summary).toContain('timeout')

    const withDescription = '```json\n{"verdict":"request_changes","findings":[{"severity":"error","file":"src/a.ts","title":"bug","description":"null deref"}]}\n```'
    const res2 = parseIndependentReviewOutput(withDescription)
    expect(res2.verdict).toBe('request_changes')
    expect(res2.findings).toHaveLength(1)
    expect(res2.findings[0].detail).toBe('null deref')

    const emptyRequestChanges = '```json\n{"verdict":"request_changes","findings":[]}\n```'
    const res3 = parseIndependentReviewOutput(emptyRequestChanges)
    expect(res3.verdict).toBe('request_changes')
    expect(res3.summary).not.toBe('独立审阅未发现明显缺陷')
  })

  it('P2-5c: clearSessionArchitecture deletes stale Round 1 architecture.md cleanly', () => {
    const wsRoot = join(tempDir, 'arch-ws')
    const saved = saveSessionArchitecture('sess-arch', '# Round 1 Architecture', wsRoot)
    expect(existsSync(saved.path)).toBe(true)
    expect(loadSessionArchitecture('sess-arch', wsRoot)).toContain('Round 1')

    clearSessionArchitecture('sess-arch', wsRoot)
    expect(existsSync(saved.path)).toBe(false)
    expect(loadSessionArchitecture('sess-arch', wsRoot)).toBeNull()
  })

  it('P2-6: resolveExplicitIntentAction requires explicit plan approval in done state (does not direct-route bare "继续")', () => {
    const bareContinue = resolveExplicitIntentAction('resume_execution', {
      state: 'done',
      pendingTasks: 1,
      executeTransitionAllowed: true,
      message: '继续',
    })
    expect(bareContinue).toBeNull()

    const explicitApprove = resolveExplicitIntentAction('confirm_execution', {
      state: 'done',
      pendingTasks: 1,
      executeTransitionAllowed: true,
      message: '批准并开始执行',
    })
    expect(explicitApprove?.action).toBe('execute')
  })
})
