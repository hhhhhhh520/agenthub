import { describe, expect, it } from 'vitest'
import {
  buildProofFailureFingerprintString,
  computeProofFailureFingerprint,
  countConsecutiveSameProofFailures,
} from '@/lib/execution/proof-fingerprint'

type ProofInput = Parameters<typeof buildProofFailureFingerprintString>[0]

function proof(overrides: Partial<ProofInput> = {}): ProofInput {
  return {
    commands: [],
    deliverables: [],
    failureReasons: [],
    blockedReasons: [],
    schema: 'skipped',
    audit: 'pass',
    diffState: 'changed',
    ...overrides,
  }
}

describe('Phase 2.10 P0: proof failure fingerprints', () => {
  it('normalizes failed commands to cmd:<bin>:exit=<code> and classifies as implementation failure', () => {
    const fp = computeProofFailureFingerprint(proof({
      commands: [
        { command: 'pytest -q', cwd: '.', exitCode: 5, durationMs: 10, required: true, outputSummary: 'failed' },
      ],
      failureReasons: ['验收命令失败 [pytest -q] (exit=5) — failed'],
    }))
    expect(fp.fingerprint).toBe('cmd:pytest:exit=5')
    expect(fp.classification).toBe('implementation_failure')
    expect(fp.label).toBe('实现故障')
    expect(fp.hint).toContain('实现故障')
  })

  it('classifies missing/unchanged deliverables and schema failures as contract gaps', () => {
    const missing = computeProofFailureFingerprint(proof({
      deliverables: [{ path: 'frontend\\src\\App.tsx', kind: 'file', required: true, mustChange: true, exists: false, changed: false }],
      failureReasons: ['必需交付文件不存在: frontend/src/App.tsx'],
    }))
    expect(missing.fingerprint).toBe('deliverable:missing:frontend/src/app.tsx')
    expect(missing.classification).toBe('contract_gap')
    expect(missing.label).toBe('契约/交付缺口')

    const unchanged = computeProofFailureFingerprint(proof({
      deliverables: [{ path: 'docs/a.md', kind: 'file', required: true, mustChange: true, exists: true, changed: false }],
      failureReasons: ['交付文件未在本次任务 diff 中发生变更: docs/a.md'],
    }))
    expect(unchanged.fingerprint).toBe('deliverable:unchanged:docs/a.md')
    expect(unchanged.classification).toBe('contract_gap')

    const schema = computeProofFailureFingerprint(proof({ schema: 'failed', failureReasons: ['structured output invalid'] }))
    expect(schema.fingerprint).toBe('schema:failed')
    expect(schema.classification).toBe('contract_gap')
  })

  it('is stable and order-insensitive across multiple causes; timed-out commands use TIMEOUT', () => {
    const a = proof({
      commands: [
        { command: 'npm test', cwd: '.', exitCode: 1, durationMs: 1, required: true, outputSummary: '' },
        { command: 'C:\\tools\\pytest.exe -q', cwd: '.', exitCode: null, durationMs: 1, timedOut: true, required: true, outputSummary: '' },
      ],
    })
    const fpA = buildProofFailureFingerprintString(a)
    expect(fpA).toBe('cmd:npm:exit=1|cmd:pytest:exit=TIMEOUT')
    const b = proof({ commands: [...a.commands].reverse() })
    expect(buildProofFailureFingerprintString(b)).toBe(fpA)

    // Optional (non-required) command failure does not enter the fingerprint.
    const optional = proof({
      commands: [{ command: 'pytest', cwd: '.', exitCode: 5, durationMs: 1, required: false, outputSummary: '' }],
      failureReasons: ['something else'],
    })
    expect(buildProofFailureFingerprintString(optional)).not.toContain('cmd:pytest')
  })

  it('hashes blocked_reason and falls back to hashed failure reasons', () => {
    const blocked1 = buildProofFailureFingerprintString(proof({ blockedReasons: ['API key missing'] }))
    const blocked2 = buildProofFailureFingerprintString(proof({ blockedReasons: ['API KEY MISSING '] }))
    expect(blocked1).toBe(blocked2)
    expect(blocked1).toMatch(/^blocked_reason:[0-9a-f]{12}$/)
    expect(computeProofFailureFingerprint(proof({ blockedReasons: ['x'] })).classification).toBe('blocked')

    const fallback = buildProofFailureFingerprintString(proof({ failureReasons: ['unknown failure'] }))
    expect(fallback).toMatch(/^proof:[0-9a-f]{12}$/)
    expect(computeProofFailureFingerprint(proof({ failureReasons: ['unknown failure'] })).classification).toBe('contract_gap')
  })

  it('normalizes rephrased blockedReasons pointing to the same blocked target file or failed command (P0-1)', () => {
    const attempt1 = computeProofFailureFingerprint(proof({
      commands: [
        { command: 'npm run typecheck', cwd: 'packages/web', exitCode: 2, durationMs: 120, required: true, outputSummary: 'packages/web/tests/board.test.ts(14,5): error TS2739: missing priority' },
      ],
      blockedReasons: ['全仓 typecheck 在 packages/web/tests/board.test.ts 报 TS2739，无法修改老测试'],
      blockedTargets: [{ files: ['packages/web/tests/board.test.ts'], reason: 'TS2739 missing fields' }],
    }))
    const attempt2 = computeProofFailureFingerprint(proof({
      commands: [
        { command: 'npm run typecheck', cwd: 'packages/web', exitCode: 2, durationMs: 118, required: true, outputSummary: 'packages/web/tests/board.test.ts(14,5): error TS2739' },
      ],
      blockedReasons: ['依然因为既有红线文件 packages/web/tests/board.test.ts 编译报错 TS2739 阻塞，换个说法描述'],
      blockedTargets: [{ files: ['packages\\web\\tests\\board.test.ts'], reason: 'Still failing TS2739' }],
    }))

    expect(attempt1.fingerprint).toBe(attempt2.fingerprint)
    expect(attempt1.fingerprint).toContain('blocked_targets:packages/web/tests/board.test.ts')
    expect(attempt1.fingerprint).toContain('cmd:npm:exit=2')
    expect(attempt1.fingerprint).toContain('diag:TS2739')
    expect(attempt1.classification).toBe('blocked')

    // Rephrased prose with same failed command (no file paths extracted) must still match identically.
    const cmdOnly1 = buildProofFailureFingerprintString(proof({
      commands: [{ command: 'vitest run', cwd: '.', exitCode: 1, durationMs: 50, required: true, outputSummary: 'failed' }],
      blockedReasons: ['第一次尝试发现接口未就绪'],
    }))
    const cmdOnly2 = buildProofFailureFingerprintString(proof({
      commands: [{ command: 'vitest run', cwd: '.', exitCode: 1, durationMs: 52, required: true, outputSummary: 'failed' }],
      blockedReasons: ['第二次重试换了一种措辞描述同一个阻塞'],
    }))
    expect(cmdOnly1).toBe(cmdOnly2)
  })
})

describe('Phase 2.10 P0: consecutive same-proof-failure detection', () => {
  const trace = (entries: Array<Record<string, unknown>>) => JSON.stringify(entries)

  it('counts consecutive failed proof entries with the same fingerprint, ignoring correction/start events', () => {
    const raw = trace([
      { event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { ok: false } },
      { event: 'correction', message: 'fix it', attempt: 1 },
      { event: 'start' },
      { event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { ok: false } },
    ])
    expect(countConsecutiveSameProofFailures(raw, 'cmd:pytest:exit=5')).toBe(2)
  })

  it('stops counting on a passing proof or a different fingerprint', () => {
    const passed = trace([
      { event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { ok: false } },
      { event: 'proof', proof: { ok: true } },
      { event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { ok: false } },
    ])
    expect(countConsecutiveSameProofFailures(passed, 'cmd:pytest:exit=5')).toBe(1)

    const different = trace([
      { event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { ok: false } },
      { event: 'proof', fingerprint: 'cmd:npm:exit=1', proof: { ok: false } },
      { event: 'proof', fingerprint: 'cmd:pytest:exit=5', proof: { ok: false } },
    ])
    expect(countConsecutiveSameProofFailures(different, 'cmd:pytest:exit=5')).toBe(1)
  })

  it('returns 0 for malformed/empty traces', () => {
    expect(countConsecutiveSameProofFailures('[]', 'x')).toBe(0)
    expect(countConsecutiveSameProofFailures('not-json', 'x')).toBe(0)
    expect(countConsecutiveSameProofFailures(null, 'x')).toBe(0)
  })
})
