import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { mergeUsage } from '@/lib/contracts/run-ledger'
import { mapAcpSessionUpdate } from '@/lib/adapter/acp-support'
import { getWorkspaceRoot } from '@/lib/contracts/workspace-config'
import {
  commitTaskChanges,
  createTaskWorktree,
  ensureSessionWorkspace,
  getTaskDiff,
  quarantineUndeclared,
} from '@/lib/u14/workspace'
import { changedPaths } from '@/lib/execution/u14/graph-helpers'

describe('Batch C — Usage Ledger, Workspace Setup/Quarantine & Workspace Config Regressions', () => {
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-batch-c-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('P1-5: chained mergeUsage accumulates totalTokens accurately instead of freezing at chunk #1, and cumulativeCost takes max instead of quadratic sum', () => {
    let acc = mergeUsage(undefined, { inputTokens: 100, outputTokens: 50 })
    expect(acc).toEqual({ inputTokens: 100, outputTokens: 50, totalTokens: 150 })

    acc = mergeUsage(acc, { inputTokens: 5000, outputTokens: 2000 })
    expect(acc).toEqual({ inputTokens: 5100, outputTokens: 2050, totalTokens: 7150 })

    acc = mergeUsage(acc, { inputTokens: 1000, outputTokens: 500 })
    expect(acc?.totalTokens).toBe(8650)

    // ACP v1 cumulative `usage_update` notifications report running session cost ($0.01 -> $0.02 -> $0.10)
    const u1 = mapAcpSessionUpdate({ sessionUpdate: 'usage_update', cost: { amount: 0.01, currency: 'USD' } } as never)
    const u2 = mapAcpSessionUpdate({ sessionUpdate: 'usage_update', cost: { amount: 0.05, currency: 'USD' } } as never)
    const u3 = mapAcpSessionUpdate({ sessionUpdate: 'usage_update', cost: { amount: 0.10, currency: 'USD' } } as never)
    expect(u1?.data?.cumulativeCost).toBe(true)

    let costAcc = mergeUsage(undefined, u1?.data?.usage, { cumulativeCost: u1?.data?.cumulativeCost })
    costAcc = mergeUsage(costAcc, u2?.data?.usage, { cumulativeCost: u2?.data?.cumulativeCost })
    costAcc = mergeUsage(costAcc, u3?.data?.usage, { cumulativeCost: u3?.data?.cumulativeCost })
    expect(costAcc?.costUsd).toBe(0.10)
  })

  it('P1-16: L0 getWorkspaceRoot resolves relative AGENTHUB_WORKSPACE_ROOT into an absolute path', () => {
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', '  ./relative-agenthub-ws  ')
    const resolved = getWorkspaceRoot()
    expect(isAbsolute(resolved)).toBe(true)
    expect(resolved).toBe(resolve('./relative-agenthub-ws'))
  })

  it('P1-9: worktreeSetup untracked outputs are excluded per-worktree so changedPaths/quarantine never delete them before Proof and commitTaskChanges never diffs them', async () => {
    const projectDir = join(tempDir, 'repo')
    const workspaceRoot = join(tempDir, 'ws')
    mkdirSync(join(projectDir, '.agenthub'), { recursive: true })
    mkdirSync(join(projectDir, 'scripts'), { recursive: true })
    writeFileSync(join(projectDir, 'index.ts'), 'export const x = 1\n', 'utf8')
    writeFileSync(
      join(projectDir, 'scripts', 'gen.cjs'),
      "const fs = require('fs')\nfs.mkdirSync('src/generated', { recursive: true })\nfs.writeFileSync('src/generated/client.ts', 'export const gen = 1\\n')\n",
      'utf8',
    )
    writeFileSync(join(projectDir, '.agenthub', 'workspace.json'), JSON.stringify({
      worktreeSetup: [
        { command: 'node', args: ['scripts/gen.cjs'] },
      ],
    }), 'utf8')

    await ensureSessionWorkspace({
      sessionId: 'sess-setup',
      projectDir,
      workspaceRoot,
      workspaceMode: 'copy',
      nodeModulesMode: 'none',
    })

    const wt = await createTaskWorktree({
      sessionId: 'sess-setup',
      taskId: 't-gen',
      dependencies: [],
      projectDir,
      workspaceRoot,
    })

    // Setup artifact exists on disk for Proof/tests
    expect(existsSync(join(wt.path, 'src/generated/client.ts'))).toBe(true)
    // Agent writes its declared file
    writeFileSync(join(wt.path, 'index.ts'), 'export const x = 2\n', 'utf8')

    // changedPaths must see ONLY index.ts — NOT src/generated/client.ts
    const changed = changedPaths(wt.path, wt.baseSha)
    expect(changed).toEqual(['index.ts'])

    // Quarantine runs without deleting src/generated/client.ts
    quarantineUndeclared(wt.path, ['index.ts'], [], projectDir, join(tempDir, 'q'), [], undefined, wt.baseSha)
    expect(existsSync(join(wt.path, 'src/generated/client.ts'))).toBe(true)

    // Commit diff contains ONLY index.ts
    const sha = await commitTaskChanges({ sessionId: 'sess-setup', taskId: 't-gen', baseSha: wt.baseSha, workspaceRoot })
    const diff = await getTaskDiff({ sessionId: 'sess-setup', taskId: 't-gen', baseSha: wt.baseSha, commitSha: sha, workspaceRoot })
    expect(diff.files).toEqual(['index.ts'])
  }, 20_000)

  it('P1-8: quarantineUndeclared handles nested untracked directories cleanly without EISDIR', async () => {
    const projectDir = join(tempDir, 'repo2')
    const workspaceRoot = join(tempDir, 'ws2')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'a.ts'), 'export const a = 1\n', 'utf8')

    await ensureSessionWorkspace({
      sessionId: 'sess-dir',
      projectDir,
      workspaceRoot,
      workspaceMode: 'copy',
      nodeModulesMode: 'none',
    })
    const wt = await createTaskWorktree({
      sessionId: 'sess-dir',
      taskId: 't-dir',
      dependencies: [],
      projectDir,
      workspaceRoot,
    })

    // Simulate nested undeclared directory (e.g. accidental scaffolder subdir)
    const nested = join(wt.path, 'subapp')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'pkg.json'), '{"name":"sub"}\n', 'utf8')

    const qDir = join(tempDir, 'q-dir')
    const res = quarantineUndeclared(wt.path, ['a.ts'], [], projectDir, qDir, ['subapp'], undefined, wt.baseSha)
    expect(res.moved).toEqual(['subapp'])
    expect(existsSync(nested)).toBe(false)
    expect(readFileSync(join(qDir, 'subapp', 'pkg.json'), 'utf8')).toContain('"sub"')
  })
})
