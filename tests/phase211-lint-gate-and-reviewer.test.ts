import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildLintVerifyGuidance,
  detectProjectLintCommands,
} from '@/lib/contracts/project-lint-gate'
import { auditTaskDiffHygiene } from '@/lib/contracts/diff-review-audit'
import {
  parseIndependentReviewOutput,
  parseLatestCodeReview,
  runIndependentCodeReview,
} from '@/lib/services/independent-reviewer'
import { verifyTaskProof } from '@/lib/services/task-proof'
import { buildVerifyDescription } from '@/lib/services/alignment/plan-protocol'
import { compilePlan } from '@/lib/services/plan-compiler'
import type { TaskContract } from '@/lib/contracts/task-contract'

function makeContract(overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    version: 1,
    taskId: 'task-code',
    requirementIds: ['req-1'],
    intent: { goal: '实现业务模块', nonGoals: [] },
    capabilities: {
      requiredTools: ['Read', 'Write', 'Bash'],
      allowedPaths: ['src/app.ts'],
      allowNetwork: false,
      allowBackgroundProcesses: false,
    },
    deliverables: [
      { path: 'src/app.ts', kind: 'file', required: true, mustChange: true },
    ],
    acceptance: {
      commands: [],
      schemaMode: 'none',
      allowNoChange: false,
    },
    budget: { maxCorrections: 3, deadlineMs: 300_000 },
    cleanup: { worktree: true, terminateProcesses: true },
    ...overrides,
  }
}

describe('Phase 2.11 #2: Project-native Lint & Typecheck hard gate', () => {
  let wt = ''

  beforeEach(() => {
    wt = mkdtempSync(join(tmpdir(), 'agenthub-p211-lint-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    try { rmSync(wt, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('detects file-scoped eslint --quiet + tsc --noEmit when installed, skips when node_modules absent, and deduplicates existing commands', () => {
    mkdirSync(join(wt, 'src'), { recursive: true })
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'demo', scripts: { lint: 'eslint .' } }))
    writeFileSync(join(wt, 'eslint.config.mjs'), 'export default []\n')
    writeFileSync(join(wt, 'tsconfig.json'), '{}\n')
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const x = 1\n')

    // No node_modules installed -> skips safely without breaking un-installed fixtures
    expect(detectProjectLintCommands({ worktree: wt, changedFiles: ['src/app.ts'] })).toEqual([])

    // Install fake local bin shims -> emits scoped eslint --quiet + tsc --noEmit
    mkdirSync(join(wt, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(wt, 'node_modules', '.bin', 'eslint'), '')
    writeFileSync(join(wt, 'node_modules', '.bin', 'tsc'), '')

    const detected = detectProjectLintCommands({ worktree: wt, changedFiles: ['src/app.ts'] })
    expect(detected).toEqual([
      expect.objectContaining({ cwd: '.', command: 'eslint', args: ['--quiet', 'src/app.ts'], required: true }),
      expect.objectContaining({ cwd: '.', command: 'tsc', args: ['--noEmit'], required: true }),
    ])

    // Already covered by contract acceptance commands -> zero duplicate execution
    const deduped = detectProjectLintCommands({
      worktree: wt,
      changedFiles: ['src/app.ts'],
      existingCommands: [
        { cwd: '.', command: 'npm', args: ['run', 'lint'], timeoutMs: 60_000, required: true },
        { cwd: '.', command: 'tsc', args: ['--noEmit'], timeoutMs: 60_000, required: true },
      ],
    })
    expect(deduped).toEqual([])

    // Escape hatch disables auto-injection
    expect(detectProjectLintCommands({
      worktree: wt,
      changedFiles: ['src/app.ts'],
      env: { AGENTHUB_PROJECT_LINT_GATE: 'off' },
    })).toEqual([])
  })

  it('detects package.json scripts.lint/typecheck fallback and scoped Python ruff check when ruff is available', () => {
    mkdirSync(join(wt, 'frontend', 'node_modules', '.bin'), { recursive: true })
    mkdirSync(join(wt, 'frontend', 'src'), { recursive: true })
    writeFileSync(join(wt, 'frontend', 'package.json'), JSON.stringify({
      name: 'fe',
      scripts: { lint: 'biome check src', typecheck: 'tsc -b --noEmit' },
    }))
    writeFileSync(join(wt, 'frontend', 'tsconfig.json'), '{}\n')
    writeFileSync(join(wt, 'frontend', 'node_modules', '.bin', 'tsc.cmd'), '')
    writeFileSync(join(wt, 'frontend', 'src', 'App.tsx'), 'export const App = () => null\n')

    mkdirSync(join(wt, 'backend', 'app'), { recursive: true })
    writeFileSync(join(wt, 'backend', 'pyproject.toml'), '[tool.ruff]\nline-length = 100\n')
    writeFileSync(join(wt, 'backend', 'app', 'main.py'), 'x = 1\n')

    // Host has ruff -> emits npm run lint, npm run typecheck, and scoped ruff check
    const cmds = detectProjectLintCommands({
      worktree: wt,
      changedFiles: ['frontend/src/App.tsx', 'backend/app/main.py'],
      hasHostBinary: (bin) => bin === 'ruff',
    })
    expect(cmds).toEqual([
      expect.objectContaining({ cwd: 'frontend', command: 'npm', args: ['run', 'lint'], required: true }),
      expect.objectContaining({ cwd: 'frontend', command: 'npm', args: ['run', 'typecheck'], required: true }),
      expect.objectContaining({ cwd: 'backend', command: 'ruff', args: ['check', 'app/main.py'], required: true }),
    ])

    // Host lacks ruff -> skips ruff cleanly without error
    const noRuff = detectProjectLintCommands({
      worktree: wt,
      changedFiles: ['backend/app/main.py'],
      hasHostBinary: () => false,
    })
    expect(noRuff).toEqual([])
  })

  it('fails verifyTaskProof hard when autoProjectLintGate detects a failing project lint/typecheck command', async () => {
    mkdirSync(join(wt, 'src'), { recursive: true })
    mkdirSync(join(wt, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'demo', scripts: { lint: 'eslint .' } }))
    writeFileSync(join(wt, 'eslint.config.mjs'), 'export default []\n')
    writeFileSync(join(wt, 'node_modules', '.bin', 'eslint'), '')
    writeFileSync(join(wt, 'src', 'app.ts'), 'export const x = 1\n')

    const executed: string[] = []
    const proof = await verifyTaskProof({
      contract: makeContract(),
      worktree: wt,
      baseSha: 'a',
      commitSha: 'b',
      result: 'done',
      changedFiles: ['src/app.ts'],
      autoProjectLintGate: true,
      commandRunner: async (cmd) => {
        const label = [cmd.command, ...cmd.args].join(' ')
        executed.push(label)
        return {
          command: label,
          cwd: cmd.cwd,
          exitCode: 1,
          durationMs: 12,
          required: cmd.required,
          outputSummary: 'src/app.ts:1:1 error no-unused-vars',
        }
      },
    })

    expect(executed).toEqual(['eslint --quiet src/app.ts'])
    expect(proof.ok).toBe(false)
    expect(proof.failureReasons.join(' | ')).toContain('eslint --quiet src/app.ts')
  })

  it('allows eslint/ruff/biome in plan-compiler and injects lint guidance into verify-* descriptions', () => {
    const res = compilePlan({
      requestText: '修改后端 Python 接口与前端组件',
      agents: [
        { id: 'be', name: '后端工程师', expertise: 'Python', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
      ],
      existingFiles: ['backend/pyproject.toml', 'backend/tests/test_api.py'],
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'r1', summary: '接口更新', kind: 'backend' }],
        tasks: [{
          id: 1,
          requirementIds: ['r1'],
          description: '更新接口并跑 ruff + pytest',
          assignedAgent: '后端工程师',
          dependencies: [],
          declared_files: ['backend/app.py'],
          acceptance_commands: [
            { cwd: 'backend', command: 'ruff', args: ['check', 'app.py'], timeoutMs: 30_000, required: true },
            { cwd: 'backend', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true },
          ],
        }],
      },
    })
    expect(res.ok, JSON.stringify(!res.ok ? res.errors : [])).toBe(true)

    const verifyDesc = buildVerifyDescription([
      { id: 't1', description: '后端', declaredFiles: ['backend/app.py'] },
    ])
    expect(verifyDesc).toContain('[项目自带 Lint / 类型门禁]')
    expect(verifyDesc).toContain('ruff check')
    expect(buildLintVerifyGuidance([{ declaredFiles: ['docs/readme.md'] }])).toBe('')
  })
})

describe('Phase 2.11 #2: Pre-Accept deterministic diff audit & Independent Read-Only Reviewer', () => {
  it('flags monolithic file bloat, bare except, debug leftovers, TODO stubs, and @ts-ignore while staying clean on healthy diffs', () => {
    const addedLines = Array.from({ length: 130 }, (_, i) => `+def step_${i}(): return ${i}`).join('\n')
    const dirtyDiff = [
      'diff --git a/backend/interview.py b/backend/interview.py',
      '--- a/backend/interview.py',
      '+++ b/backend/interview.py',
      '@@ -500,0 +501,134 @@',
      addedLines,
      '+def risky():',
      '+    breakpoint()',
      '+    try:',
      '+        raise NotImplementedError()',
      '+    except:',
      '+        pass',
      'diff --git a/src/ui.ts b/src/ui.ts',
      '--- a/src/ui.ts',
      '+++ b/src/ui.ts',
      '@@ -1,0 +1,5 @@',
      '+// @ts-ignore',
      '+export const a = (x as any) + (y as any) + (z as any)',
      '+console.log("debug")',
    ].join('\n')

    const report = auditTaskDiffHygiene({
      diff: dirtyDiff,
      files: ['backend/interview.py', 'src/ui.ts'],
      postFileLineCounts: { 'backend/interview.py': 720, 'src/ui.ts': 40 },
    })

    expect(report.verdict).toBe('warn')
    const codes = new Set(report.findings.map(f => f.code))
    expect(codes.has('LARGE_FILE_BLOAT')).toBe(true)
    expect(codes.has('DEBUG_LEFTOVER')).toBe(true)
    expect(codes.has('EMPTY_CATCH_OR_BARE_EXCEPT')).toBe(true)
    expect(codes.has('TODO_OR_STUB_PLACEHOLDER')).toBe(true)
    expect(codes.has('UNSAFE_TYPE_ESCAPE')).toBe(true)

    const cleanDiff = [
      'diff --git a/src/math.ts b/src/math.ts',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,0 +1,2 @@',
      '+export function add(a: number, b: number): number {',
      '+  return a + b',
      '+}',
    ].join('\n')
    const clean = auditTaskDiffHygiene({
      diff: cleanDiff,
      files: ['src/math.ts'],
      postFileLineCounts: { 'src/math.ts': 3 },
    })
    expect(clean.verdict).toBe('pass')
    expect(clean.findings).toEqual([])
  })

  it('blocks completion in verifyTaskProof when non-test diff introduces a hardcoded secret literal', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'agenthub-p211-sec-'))
    try {
      mkdirSync(join(wt, 'src'), { recursive: true })
      writeFileSync(join(wt, 'src', 'app.ts'), 'export const k = "ghp_1234567890abcdef1234567890abcdef"\n')
      const secretDiff = [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -0,0 +1,1 @@',
        '+export const k = "ghp_1234567890abcdef1234567890abcdef"',
      ].join('\n')

      const proof = await verifyTaskProof({
        contract: makeContract(),
        worktree: wt,
        baseSha: 'a',
        commitSha: 'b',
        result: 'done',
        changedFiles: ['src/app.ts'],
        diffText: secretDiff,
      })

      expect(proof.ok).toBe(false)
      expect(proof.reviewAudit?.verdict).toBe('block')
      expect(proof.failureReasons.join(' | ')).toContain('静态审阅拦截高风险代码')
    } finally {
      rmSync(wt, { recursive: true, force: true })
    }
  })

  it('parses structured read-only reviewer JSON and round-trips through Task.trace helper', async () => {
    const review = await runIndependentCodeReview({
      sessionId: 'sess-review-1',
      taskId: 'nonexistent-task-id-for-unit-test',
      taskDescription: '新增历史面试筛选接口',
      files: ['backend/routes.py'],
      diff: 'diff --git a/backend/routes.py b/backend/routes.py\n+def list_items(): pass',
      staticReport: auditTaskDiffHygiene({ diff: '', files: ['backend/routes.py'] }),
      workDir: tmpdir(),
      agentRunner: async (prompt) => {
        expect(prompt).toContain('只读')
        expect(prompt).toContain('backend/routes.py')
        return {
          reviewerName: '独立只读审阅官',
          result: '审阅完成：\n```json\n{"verdict":"request_changes","summary":"分页边界未校验负偏移","findings":[{"severity":"warn","file":"backend/routes.py","title":"offset 缺少下界校验","detail":"offset 为负数时会触发 SQLite 异常","suggestion":"使用 Query(0, ge=0)"}]}\n```',
        }
      },
    })

    expect(review.verdict).toBe('request_changes')
    expect(review.summary).toContain('分页边界')
    expect(review.findings).toHaveLength(1)
    expect(review.findings[0].file).toBe('backend/routes.py')

    const parsedFallback = parseIndependentReviewOutput('普通文本无 JSON', 'Bot')
    expect(parsedFallback.verdict).toBe('comment')

    const trace = JSON.stringify([{ ts: review.reviewedAt, event: 'code_review', codeReview: review }])
    expect(parseLatestCodeReview(trace)?.verdict).toBe('request_changes')
  })

  it('allows legitimate stdout console.log in CLI command files while still catching breakpoints and server console.log', () => {
    const cliDiff = [
      'diff --git a/homerail_cli/src/commands/compare.ts b/homerail_cli/src/commands/compare.ts',
      '--- a/homerail_cli/src/commands/compare.ts',
      '+++ b/homerail_cli/src/commands/compare.ts',
      '@@ -1,0 +1,2 @@',
      '+export function printReport(text: string) {',
      '+  console.log(text)',
      '+}',
      'diff --git a/packages/tool/src/cli.ts b/packages/tool/src/cli.ts',
      '--- a/packages/tool/src/cli.ts',
      '+++ b/packages/tool/src/cli.ts',
      '@@ -1,0 +1,1 @@',
      '+console.log("usage")',
    ].join('\n')
    const cliReport = auditTaskDiffHygiene({
      diff: cliDiff,
      files: ['homerail_cli/src/commands/compare.ts', 'packages/tool/src/cli.ts'],
    })
    expect(cliReport.verdict).toBe('pass')
    expect(cliReport.findings).toEqual([])

    const cliBreakpointDiff = [
      'diff --git a/homerail_cli/src/commands/compare.ts b/homerail_cli/src/commands/compare.ts',
      '--- a/homerail_cli/src/commands/compare.ts',
      '+++ b/homerail_cli/src/commands/compare.ts',
      '@@ -1,0 +1,1 @@',
      '+debugger;',
    ].join('\n')
    const bpReport = auditTaskDiffHygiene({
      diff: cliBreakpointDiff,
      files: ['homerail_cli/src/commands/compare.ts'],
    })
    expect(bpReport.verdict).toBe('warn')
    expect(bpReport.findings[0]?.code).toBe('DEBUG_LEFTOVER')
  })

  it('auto-adds consumer package typecheck when a shared Monorepo package changes and deduplicates root typecheck (P0-2)', () => {
    const mono = mkdtempSync(join(tmpdir(), 'agenthub-p211-mono-'))
    try {
      mkdirSync(join(mono, 'node_modules', '.bin'), { recursive: true })
      writeFileSync(join(mono, 'node_modules', '.bin', 'tsc'), '')
      writeFileSync(join(mono, 'package.json'), JSON.stringify({
        name: 'mono-root',
        workspaces: ['packages/*'],
        scripts: { typecheck: 'npm run --workspaces typecheck' },
      }))

      // packages/shared (changed)
      mkdirSync(join(mono, 'packages', 'shared', 'src'), { recursive: true })
      writeFileSync(join(mono, 'packages', 'shared', 'package.json'), JSON.stringify({
        name: '@mono/shared',
        scripts: { typecheck: 'tsc --noEmit' },
      }))
      writeFileSync(join(mono, 'packages', 'shared', 'tsconfig.json'), '{}\n')
      writeFileSync(join(mono, 'packages', 'shared', 'src', 'index.ts'), 'export interface TaskRecord { id: string }\n')

      // packages/web (depends on @mono/shared via workspace:*)
      mkdirSync(join(mono, 'packages', 'web', 'src'), { recursive: true })
      writeFileSync(join(mono, 'packages', 'web', 'package.json'), JSON.stringify({
        name: '@mono/web',
        dependencies: { '@mono/shared': 'workspace:*' },
        scripts: { typecheck: 'tsc --noEmit' },
      }))
      writeFileSync(join(mono, 'packages', 'web', 'tsconfig.json'), '{}\n')

      // packages/server (depends on packages/shared via file:../shared)
      mkdirSync(join(mono, 'packages', 'server', 'src'), { recursive: true })
      writeFileSync(join(mono, 'packages', 'server', 'package.json'), JSON.stringify({
        name: '@mono/server',
        dependencies: { '@mono/shared': 'file:../shared' },
      }))
      writeFileSync(join(mono, 'packages', 'server', 'tsconfig.json'), '{}\n')

      // packages/unrelated (does NOT depend on shared -> must NOT be injected)
      mkdirSync(join(mono, 'packages', 'unrelated', 'src'), { recursive: true })
      writeFileSync(join(mono, 'packages', 'unrelated', 'package.json'), JSON.stringify({
        name: '@mono/unrelated',
        scripts: { typecheck: 'tsc --noEmit' },
      }))
      writeFileSync(join(mono, 'packages', 'unrelated', 'tsconfig.json'), '{}\n')

      const detected = detectProjectLintCommands({
        worktree: mono,
        changedFiles: ['packages/shared/src/index.ts'],
      })
      const cwds = detected.map(c => `${c.cwd}:${c.command} ${c.args.join(' ')}`)
      expect(cwds).toContain('packages/shared:npm run typecheck')
      expect(cwds).toContain('packages/web:npm run typecheck')
      expect(cwds).toContain('packages/server:tsc --noEmit')
      expect(cwds.some(c => c.startsWith('packages/unrelated:'))).toBe(false)

      // When root `cwd: "."` already runs workspace-wide typecheck, subpackage typecheck must NOT be duplicated.
      const deduped = detectProjectLintCommands({
        worktree: mono,
        changedFiles: ['packages/server/src/app.ts'],
        existingCommands: [
          { cwd: '.', command: 'npm', args: ['run', 'typecheck'], timeoutMs: 120_000, required: true },
        ],
      })
      expect(deduped.some(c => c.cwd === 'packages/server' && (c.command === 'tsc' || c.args.includes('typecheck')))).toBe(false)
    } finally {
      try { rmSync(mono, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
    }
  })
})
