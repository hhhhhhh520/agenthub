import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  commitTaskChanges,
  createTaskWorktree,
  ensureSessionWorkspace,
  git,
  readMeta,
} from '@/lib/u14/workspace'
import { syncIntegrationWithProjectDir } from '@/lib/u14/workspace-sync'
import { enforceFileOverlap } from '@/lib/orchestrator/scheduler'
import {
  buildArchitectRequestContext,
  countConsecutiveReplans,
  isLastPlanningOutcomeReplan,
  PLAN_APPROVAL_PREFIX,
} from '@/lib/services/alignment/plan-protocol'
import { parseLatestCodeReview } from '@/lib/services/independent-reviewer'
import { canonicalCorrect } from '@/lib/orchestrator/state-machine'

describe('Batch B — Multi-Round Reuse, Overlap DAG, Planning Protocol & Review Cache Regressions', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-batch-b-'))
  })

  afterEach(() => {
    try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('P0-7: syncIntegrationWithProjectDir refreshes Round 2 worktree after manual edits (both copy & git-shared) and records sync:<sha>', async () => {
    const projectDir = join(tempDir, 'project')
    const workspaceRoot = join(tempDir, 'workspaces')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'a.ts'), 'export const v = 1\n', 'utf8')
    writeFileSync(join(projectDir, 'old.ts'), 'export const old = true\n', 'utf8')

    // Round 1 workspace initialization
    await ensureSessionWorkspace({
      sessionId: 'sess-r2',
      projectDir,
      workspaceRoot,
      workspaceMode: 'copy',
      nodeModulesMode: 'none',
    })

    // User manually edits a.ts, deletes old.ts, and adds helper.ts before Round 2
    writeFileSync(join(projectDir, 'a.ts'), 'export const v = 2\n', 'utf8')
    rmSync(join(projectDir, 'old.ts'))
    writeFileSync(join(projectDir, 'helper.ts'), 'export const h = 42\n', 'utf8')

    const syncRes = syncIntegrationWithProjectDir({
      sessionId: 'sess-r2',
      projectDir,
      workspaceRoot,
    })
    expect(syncRes.synced).toBe(true)
    expect(syncRes.commitSha).toBeTruthy()

    const meta = readMeta('sess-r2', workspaceRoot)
    expect(meta.acceptedSha).toBe(syncRes.commitSha)
    expect(meta.acceptedOrder).toContain(`sync:${syncRes.commitSha}`)

    // Second sync with no further edits is a clean no-op
    const noop = syncIntegrationWithProjectDir({ sessionId: 'sess-r2', projectDir, workspaceRoot })
    expect(noop.synced).toBe(false)

    // Round 2 task worktree branches off synced `accepted` and sees manual v2 + helper.ts (and no old.ts)
    const wt = await createTaskWorktree({
      sessionId: 'sess-r2',
      taskId: 'r2-t1',
      dependencies: [],
      projectDir,
      workspaceRoot,
    })
    expect(readFileSync(join(wt.path, 'a.ts'), 'utf8')).toBe('export const v = 2\n')
    expect(readFileSync(join(wt.path, 'helper.ts'), 'utf8')).toBe('export const h = 42\n')
    expect(existsSync(join(wt.path, 'old.ts'))).toBe(false)

    // While live task worktree exists, sync safely skips so baseSha underneath active tasks never shifts
    writeFileSync(join(projectDir, 'a.ts'), 'export const v = 3\n', 'utf8')
    const skipped = syncIntegrationWithProjectDir({ sessionId: 'sess-r2', projectDir, workspaceRoot })
    expect(skipped.synced).toBe(false)
    expect(skipped.reason).toBe('active_worktrees')
  })

  it('P0-7b: git-shared fast sync picks up new commits made in projectDir via alternates', async () => {
    const projectDir = join(tempDir, 'git-repo')
    const workspaceRoot = join(tempDir, 'workspaces-fast')
    mkdirSync(projectDir, { recursive: true })
    git(['init', '-b', 'main'], projectDir)
    git(['config', 'user.email', 'test@example.com'], projectDir)
    git(['config', 'user.name', 'Test'], projectDir)
    writeFileSync(join(projectDir, 'app.ts'), 'export const ver = 1\n', 'utf8')
    git(['add', '-A'], projectDir)
    git(['commit', '-m', 'init'], projectDir)

    await ensureSessionWorkspace({
      sessionId: 'sess-fast',
      projectDir,
      workspaceRoot,
      workspaceMode: 'fast',
      fastThreshold: 0,
      nodeModulesMode: 'none',
    })
    expect(readMeta('sess-fast', workspaceRoot).workspaceMode).toBe('git-shared')

    // User makes a new commit in projectDir between Round 1 and Round 2
    writeFileSync(join(projectDir, 'app.ts'), 'export const ver = 2\n', 'utf8')
    git(['add', '-A'], projectDir)
    git(['commit', '-m', 'user v2'], projectDir)

    const synced = syncIntegrationWithProjectDir({
      sessionId: 'sess-fast',
      projectDir,
      workspaceRoot,
    })
    expect(synced.synced).toBe(true)

    const wt = await createTaskWorktree({
      sessionId: 'sess-fast',
      taskId: 'r2-fast',
      dependencies: [],
      projectDir,
      workspaceRoot,
    })
    expect(readFileSync(join(wt.path, 'app.ts'), 'utf8')).toBe('export const ver = 2\n')
    writeFileSync(join(wt.path, 'app.ts'), 'export const ver = 3\n', 'utf8')
    const commitSha = await commitTaskChanges({ sessionId: 'sess-fast', taskId: 'r2-fast', baseSha: wt.baseSha, workspaceRoot })
    expect(commitSha).not.toBe(wt.baseSha)
  }, 20_000)

  it('P0-8: enforceFileOverlap with fixedTaskIds never adds backwards dependencies onto already-completed Round 1 tasks', () => {
    const tasks = [
      { id: 'r1-t1', description: 'r1 base', assignedAgent: 'BE', dependencies: [], declaredFiles: ['src/a.ts'], batch: 0 },
      { id: 'r1-t2', description: 'r1 child', assignedAgent: 'BE', dependencies: ['r1-t1'], declaredFiles: ['src/b.ts'], batch: 0 },
      { id: 'r2-t1', description: 'r2 edit b', assignedAgent: 'BE', dependencies: [], declaredFiles: ['src/b.ts'], batch: 0 },
    ]
    enforceFileOverlap(tasks, { fixedTaskIds: new Set(['r1-t1', 'r1-t2']) })

    const r1t2 = tasks.find(t => t.id === 'r1-t2')!
    const r2t1 = tasks.find(t => t.id === 'r2-t1')!
    // r1-t2 must NOT depend backwards on r2-t1; r2-t1 must serialize AFTER r1-t2
    expect(r1t2.dependencies).toEqual(['r1-t1'])
    expect(r2t1.dependencies).toContain('r1-t2')
  })

  it('P1-10: architect plan message resets countConsecutiveReplans & isLastPlanningOutcomeReplan, and multi-round context scopes after [PLAN_APPROVED]', () => {
    const history = [
      { role: 'user', rawContent: '做一个 FastAPI + React 全栈应用' },
      { role: 'orchestrator', rawContent: '[REPLAN] 第 1 次失败' },
      { role: 'orchestrator', rawContent: '[REPLAN] 第 2 次失败' },
      { role: 'agent', agentId: '架构师', rawContent: '<!-- plan:p1 -->\n方案 1' },
      { role: 'system', rawContent: `${PLAN_APPROVAL_PREFIX}p1` },
      { role: 'user', rawContent: '只给后端新增 CSV 导出 API' },
      { role: 'agent', agentId: '产品经理', rawContent: '已确认仅后端 CSV 导出' },
    ]

    expect(countConsecutiveReplans(history)).toBe(0)
    expect(isLastPlanningOutcomeReplan(history)).toBe(false)

    // Even when sourcePhase is 'alignment' (done -> align_pm -> align_decompose),
    // Round 1's "FastAPI + React" prompt must NOT pollute Round 2!
    const ctx = buildArchitectRequestContext({
      history,
      currentMessage: '确认需求',
      isReplan: false,
      sourcePhase: 'alignment',
    })
    expect(ctx).toContain('只给后端新增 CSV 导出 API')
    expect(ctx).not.toContain('React')

    // canonicalCorrect Rule 3 must NOT trigger in align_arch after side-chat @agent
    const alignArchSideChat = [
      { role: 'agent', agentId: '架构师', rawContent: '方案' },
      { role: 'agent', agentId: '前端工程师', rawContent: '我可以看下' },
      { role: 'user', rawContent: '请走一遍问答' },
    ]
    expect(canonicalCorrect('align_arch', 'align_qa', alignArchSideChat)).toBeNull()
  })

  it('P1-11: parseLatestCodeReview invalidates stale code_review verdicts after redo/correction/start or commitSha mismatch', () => {
    const staleAfterRedo = JSON.stringify([
      { ts: '2026-12-30T00:00:00Z', event: 'review', status: 'pending', commitSha: 'aaa111' },
      { ts: '2026-12-30T00:01:00Z', event: 'code_review', commitSha: 'aaa111', codeReview: { verdict: 'approve', summary: 'old ok', findings: [] } },
      { ts: '2026-12-30T00:02:00Z', event: 'redo', message: 'user redo' },
      { ts: '2026-12-30T00:03:00Z', event: 'review', status: 'pending', commitSha: 'bbb222' },
    ])
    expect(parseLatestCodeReview(staleAfterRedo, 'bbb222')).toBeNull()

    const mismatchedSha = JSON.stringify([
      { ts: '2026-12-30T00:01:00Z', event: 'code_review', commitSha: 'aaa111', codeReview: { verdict: 'approve', summary: 'old ok', findings: [] } },
    ])
    expect(parseLatestCodeReview(mismatchedSha, 'bbb222')).toBeNull()
    expect(parseLatestCodeReview(mismatchedSha, 'aaa111')?.verdict).toBe('approve')
  })
})
