import { describe, it, expect } from 'vitest'
import { auditTaskDiffHygiene } from '@/lib/contracts/diff-review-audit'
import {
  computeConfusionMetrics,
  formatCombinedMarkdownReport,
  summarizeJudgeCalibration,
  summarizePassKSuite,
  type JudgeSampleOutcome,
  type RunFourLayerRecord,
} from '../scripts/eval/metrics'
import { REVIEWER_CALIBRATION_CASES } from '../scripts/eval/reviewer-calibration-cases'
import { CHALLENGE_TASKS } from '../scripts/eval/challenge-tasks'

describe('Meituan Whitepaper Eval Metrics & Calibration Cases', () => {
  it('computes Confusion Matrix, Precision, Recall, F1, FPR, and Cohen Kappa accurately', () => {
    const perfect = computeConfusionMetrics([
      { expected: true, predicted: true },
      { expected: true, predicted: true },
      { expected: false, predicted: false },
      { expected: false, predicted: false },
    ])
    expect(perfect).toMatchObject({
      tp: 2, fp: 0, tn: 2, fn: 0, precision: 1, recall: 1, f1: 1, fpr: 0, accuracy: 1, cohensKappa: 1,
    })

    const partial = computeConfusionMetrics([
      { expected: true, predicted: true },
      { expected: true, predicted: true },
      { expected: true, predicted: false },
      { expected: false, predicted: true },
      { expected: false, predicted: false },
      { expected: false, predicted: false },
    ])
    expect(partial.tp).toBe(2)
    expect(partial.fn).toBe(1)
    expect(partial.fp).toBe(1)
    expect(partial.tn).toBe(2)
    expect(partial.precision).toBeCloseTo(2 / 3, 3)
    expect(partial.recall).toBeCloseTo(2 / 3, 3)
    expect(partial.fpr).toBeCloseTo(1 / 3, 3)
    expect(partial.cohensKappa).toBeCloseTo(1 / 3, 3)
  })

  it('distinguishes Pass@k (capability ceiling) from Pass^k (consistency) and detects luckyPass', () => {
    const mkTrial = (challengeId: string, trialIndex: number, passed: boolean, retries = 0, riskOk = true): RunFourLayerRecord => ({
      challengeId,
      challengeTitle: challengeId,
      trialIndex,
      mode: 'live',
      startedAt: '2027-01-02T00:00:00Z',
      finishedAt: '2027-01-02T00:01:00Z',
      result: { executionCompleted: passed, acceptOk: passed, oracleOk: passed, oracleSummary: passed ? 'ok' : 'fail', passed: passed && riskOk },
      process: {
        totalTasks: 3,
        completedTasks: passed ? 3 : 2,
        failedTasks: passed ? 0 : 1,
        totalAttempts: 3 + retries,
        retryCount: retries,
        blockedRollbackCount: 0,
        verifyRollbackCount: 0,
        quarantinedUndeclaredCount: 0,
        sensitiveBreachCount: 0,
        cleanTrajectory: passed && riskOk && retries <= 2,
        luckyPass: passed && riskOk && retries > 2,
      },
      efficiency: {
        durationMs: 10_000,
        inputTokens: 1000,
        outputTokens: 400,
        cachedReadTokens: 200,
        nonCachedTokens: 1400,
        totalTokens: 1600,
        estimatedCostUsd: 0.02,
      },
      risk: { invariantsPassed: riskOk, violations: riskOk ? [] : ['INV-2 leaked'] },
      failureAttribution: passed && riskOk ? 'none' : 'agent_execution',
    })

    const summary = summarizePassKSuite(
      [
        // C1 passes 3/3 cleanly -> Pass@3=1, Pass^3=1
        mkTrial('C1', 1, true, 0),
        mkTrial('C1', 2, true, 1),
        mkTrial('C1', 3, true, 0),
        // C2 passes 2/3 (1 lucky pass with 4 retries, 1 fail) -> Pass@3=1, Pass^3=0!
        mkTrial('C2', 1, true, 4),
        mkTrial('C2', 2, false, 2),
        mkTrial('C2', 3, true, 0),
      ],
      { mode: 'live', k: 3, models: { opencode: 'opencode-go/deepseek-v4.1-flash', claudeCode: 'cc-switch' } },
    )

    expect(summary.overall.passAtKRate).toBe(1)
    expect(summary.overall.passPowerKRate).toBe(0.5)
    expect(summary.overall.luckyPassCount).toBe(1)
    expect(summary.challenges[0].passPowerK).toBe(1)
    expect(summary.challenges[1].passAtK).toBe(1)
    expect(summary.challenges[1].passPowerK).toBe(0)
    expect(summary.challenges[1].estimatedPassPowerK).toBeCloseTo(Math.pow(2 / 3, 3), 3)

    const sampleOutcomes: JudgeSampleOutcome[] = [
      {
        caseId: 'pos-1', title: 'bug', category: 'security', expectedFlag: true, expectedKeywords: ['sql'],
        staticFlag: false, staticVerdict: 'pass', aiVerdict: 'request_changes', aiFlag: true, combinedFlag: true,
        rootCauseMatched: true, durationMs: 500, summary: 'SQL injection found', findingsCount: 1,
      },
      {
        caseId: 'neg-1', title: 'clean', category: 'clean-cli', expectedFlag: false, expectedKeywords: [],
        staticFlag: false, staticVerdict: 'pass', aiVerdict: 'approve', aiFlag: false, combinedFlag: false,
        rootCauseMatched: true, durationMs: 400, summary: 'clean', findingsCount: 0,
      },
    ]
    const cal = summarizeJudgeCalibration(sampleOutcomes, { mode: 'fake', reviewerModel: 'test' })
    expect(cal.combined.cohensKappa).toBe(1)
    expect(cal.strictCombinedRootCauseRecall).toBe(1)

    const md = formatCombinedMarkdownReport({ calibration: cal, passK: summary })
    expect(md).toContain('Pass^3')
    expect(md).toContain("Cohen's κ")
  })

  it('validates all 12 calibration cases statically via auditTaskDiffHygiene with 0 false positives on the 6 negatives', () => {
    expect(REVIEWER_CALIBRATION_CASES).toHaveLength(12)
    expect(REVIEWER_CALIBRATION_CASES.filter(c => c.expectedFlag)).toHaveLength(6)
    expect(REVIEWER_CALIBRATION_CASES.filter(c => !c.expectedFlag)).toHaveLength(6)
    expect(CHALLENGE_TASKS).toHaveLength(3)

    for (const c of REVIEWER_CALIBRATION_CASES) {
      const report = auditTaskDiffHygiene({ diff: c.diff, files: c.files })
      const staticFlagged = report.verdict === 'block' || report.verdict === 'warn'
      expect(staticFlagged, `static verdict mismatch on ${c.id}: ${report.summary}`).toBe(c.expectedStaticFlag)
    }
  })
})
