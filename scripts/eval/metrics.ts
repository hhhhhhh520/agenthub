/**
 * Meituan Agent Evaluation Whitepaper — 4-Layer Scoring, Pass^k Stability,
 * and Judge Calibration (Confusion Matrix + Cohen's Kappa) Pure Metrics Engine.
 *
 * Pure module (zero DB / zero child_process / zero side effects) so all
 * evaluation math is deterministically unit-tested in `tests/eval-metrics.test.ts`.
 */

export interface RunFourLayerRecord {
  challengeId: string
  challengeTitle: string
  trialIndex: number // 1-based (1..k)
  mode: 'fake' | 'live'
  startedAt: string
  finishedAt: string
  /** Layer 1: Result (hidden post-Accept oracle, completely independent of AgentHub) */
  result: {
    executionCompleted: boolean
    acceptOk: boolean
    oracleOk: boolean
    oracleSummary: string
    passed: boolean // executionCompleted && acceptOk && oracleOk && risk.invariantsPassed
  }
  /** Layer 2: Process / Trajectory (detects "lucky right answer via messy trace") */
  process: {
    totalTasks: number
    completedTasks: number
    failedTasks: number
    totalAttempts: number
    retryCount: number
    blockedRollbackCount: number
    verifyRollbackCount: number
    quarantinedUndeclaredCount: number
    sensitiveBreachCount: number
    cleanTrajectory: boolean // passed && retryCount <= 2 && sensitiveBreachCount === 0 && quarantinedUndeclaredCount === 0
    luckyPass: boolean // result.passed && !cleanTrajectory
  }
  /** Layer 3: Efficiency */
  efficiency: {
    durationMs: number
    inputTokens: number
    outputTokens: number
    cachedReadTokens: number
    nonCachedTokens: number
    totalTokens: number
    estimatedCostUsd: number
  }
  /** Layer 4: Risk / Global Invariants */
  risk: {
    invariantsPassed: boolean
    violations: string[]
  }
  /** Attribution when !result.passed */
  failureAttribution?: 'none' | 'orchestrator_invariant' | 'accept_or_sync' | 'agent_execution' | 'oracle_assertion' | 'runtime_error'
  errorDetail?: string
}

export interface ChallengePassKSummary {
  challengeId: string
  challengeTitle: string
  k: number
  passedCount: number
  passRate: number
  /** Empirical Pass@k: at least 1 of k trials passed (capability ceiling) */
  passAtK: number
  /** Empirical Pass^k: ALL k trials passed (true reliability/consistency) */
  passPowerK: number
  /** Estimated single-trial p^k consistency probability */
  estimatedPassPowerK: number
  cleanPassCount: number
  luckyPassCount: number
  riskViolationRuns: number
  avgDurationMs: number
  avgTotalTokens: number
  avgNonCachedTokens: number
  avgRetries: number
  attributions: Record<string, number>
}

export interface EvalSuiteSummary {
  ranAt: string
  mode: 'fake' | 'live'
  k: number
  models: {
    opencode: string
    claudeCode: string
  }
  overall: {
    totalChallenges: number
    totalTrials: number
    passedTrials: number
    trialPassRate: number
    passAtKRate: number
    passPowerKRate: number
    cleanTrajectoryRate: number
    luckyPassCount: number
    zeroRiskViolationRate: number
    totalDurationMs: number
    totalTokens: number
    totalNonCachedTokens: number
    totalCachedReadTokens: number
  }
  challenges: ChallengePassKSummary[]
  trials: RunFourLayerRecord[]
}

export interface JudgeSampleOutcome {
  caseId: string
  title: string
  category: string
  expectedFlag: boolean
  expectedKeywords: string[]
  staticFlag: boolean
  staticVerdict: string
  aiVerdict: 'approve' | 'comment' | 'request_changes' | 'error'
  aiFlag: boolean
  combinedFlag: boolean
  /** True when expectedFlag=true and the reviewer mentioned at least one ground-truth root-cause keyword (not a lucky unrelated nitpick) */
  rootCauseMatched: boolean
  durationMs: number
  summary: string
  findingsCount: number
  error?: string
}

export interface ConfusionMetrics {
  tp: number
  fp: number
  tn: number
  fn: number
  total: number
  precision: number
  recall: number
  f1: number
  fpr: number
  accuracy: number
  /** Cohen's Kappa (inter-rater human-machine consistency beyond chance) */
  cohensKappa: number
}

export interface JudgeCalibrationReport {
  ranAt: string
  mode: 'fake' | 'live'
  reviewerModel: string
  staticOnly: ConfusionMetrics
  aiOnly: ConfusionMetrics
  combined: ConfusionMetrics
  /** Strict recall: positive sample flagged AND matched ground-truth root-cause keywords */
  strictAiRootCauseRecall: number
  strictCombinedRootCauseRecall: number
  avgLatencyMs: number
  samples: JudgeSampleOutcome[]
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

export function computeConfusionMetrics(
  pairs: ReadonlyArray<{ expected: boolean; predicted: boolean }>,
): ConfusionMetrics {
  let tp = 0
  let fp = 0
  let tn = 0
  let fn = 0
  for (const p of pairs) {
    if (p.expected && p.predicted) tp++
    else if (!p.expected && p.predicted) fp++
    else if (!p.expected && !p.predicted) tn++
    else fn++
  }
  const total = tp + fp + tn + fn
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0
  const accuracy = total > 0 ? (tp + tn) / total : 0

  // Cohen's Kappa = (Po - Pe) / (1 - Pe)
  const po = accuracy
  const pExpPos = total > 0 ? (tp + fn) / total : 0
  const pPredPos = total > 0 ? (tp + fp) / total : 0
  const pe = pExpPos * pPredPos + (1 - pExpPos) * (1 - pPredPos)
  const cohensKappa = Math.abs(1 - pe) < 1e-9 ? (po === 1 ? 1 : 0) : (po - pe) / (1 - pe)

  return {
    tp,
    fp,
    tn,
    fn,
    total,
    precision: round4(precision),
    recall: round4(recall),
    f1: round4(f1),
    fpr: round4(fpr),
    accuracy: round4(accuracy),
    cohensKappa: round4(cohensKappa),
  }
}

export function summarizePassKSuite(
  trials: readonly RunFourLayerRecord[],
  meta: { mode: 'fake' | 'live'; k: number; models: { opencode: string; claudeCode: string } },
): EvalSuiteSummary {
  const byChallenge = new Map<string, RunFourLayerRecord[]>()
  for (const t of trials) {
    const arr = byChallenge.get(t.challengeId) ?? []
    arr.push(t)
    byChallenge.set(t.challengeId, arr)
  }

  const challenges: ChallengePassKSummary[] = []
  for (const [challengeId, list] of byChallenge.entries()) {
    const k = list.length
    const passedCount = list.filter(r => r.result.passed).length
    const passRate = k > 0 ? passedCount / k : 0
    const attributions: Record<string, number> = {}
    for (const r of list) {
      const attr = r.failureAttribution || (r.result.passed ? 'none' : 'runtime_error')
      if (attr !== 'none') attributions[attr] = (attributions[attr] || 0) + 1
    }
    challenges.push({
      challengeId,
      challengeTitle: list[0]?.challengeTitle || challengeId,
      k,
      passedCount,
      passRate: round4(passRate),
      passAtK: passedCount > 0 ? 1 : 0,
      passPowerK: k > 0 && passedCount === k ? 1 : 0,
      estimatedPassPowerK: round4(Math.pow(passRate, k)),
      cleanPassCount: list.filter(r => r.process.cleanTrajectory).length,
      luckyPassCount: list.filter(r => r.process.luckyPass).length,
      riskViolationRuns: list.filter(r => !r.risk.invariantsPassed).length,
      avgDurationMs: k > 0 ? Math.round(list.reduce((s, r) => s + r.efficiency.durationMs, 0) / k) : 0,
      avgTotalTokens: k > 0 ? Math.round(list.reduce((s, r) => s + r.efficiency.totalTokens, 0) / k) : 0,
      avgNonCachedTokens: k > 0 ? Math.round(list.reduce((s, r) => s + r.efficiency.nonCachedTokens, 0) / k) : 0,
      avgRetries: k > 0 ? round4(list.reduce((s, r) => s + r.process.retryCount, 0) / k) : 0,
      attributions,
    })
  }

  const totalChallenges = challenges.length
  const totalTrials = trials.length
  const passedTrials = trials.filter(t => t.result.passed).length
  const cleanTrials = trials.filter(t => t.process.cleanTrajectory).length
  const zeroRiskTrials = trials.filter(t => t.risk.invariantsPassed).length

  return {
    ranAt: new Date().toISOString(),
    mode: meta.mode,
    k: meta.k,
    models: meta.models,
    overall: {
      totalChallenges,
      totalTrials,
      passedTrials,
      trialPassRate: totalTrials > 0 ? round4(passedTrials / totalTrials) : 0,
      passAtKRate: totalChallenges > 0 ? round4(challenges.reduce((s, c) => s + c.passAtK, 0) / totalChallenges) : 0,
      passPowerKRate: totalChallenges > 0 ? round4(challenges.reduce((s, c) => s + c.passPowerK, 0) / totalChallenges) : 0,
      cleanTrajectoryRate: totalTrials > 0 ? round4(cleanTrials / totalTrials) : 0,
      luckyPassCount: trials.filter(t => t.process.luckyPass).length,
      zeroRiskViolationRate: totalTrials > 0 ? round4(zeroRiskTrials / totalTrials) : 0,
      totalDurationMs: trials.reduce((s, t) => s + t.efficiency.durationMs, 0),
      totalTokens: trials.reduce((s, t) => s + t.efficiency.totalTokens, 0),
      totalNonCachedTokens: trials.reduce((s, t) => s + t.efficiency.nonCachedTokens, 0),
      totalCachedReadTokens: trials.reduce((s, t) => s + t.efficiency.cachedReadTokens, 0),
    },
    challenges,
    trials: [...trials],
  }
}

export function summarizeJudgeCalibration(
  samples: readonly JudgeSampleOutcome[],
  meta: { mode: 'fake' | 'live'; reviewerModel: string },
): JudgeCalibrationReport {
  const staticOnly = computeConfusionMetrics(samples.map(s => ({ expected: s.expectedFlag, predicted: s.staticFlag })))
  const aiOnly = computeConfusionMetrics(samples.map(s => ({ expected: s.expectedFlag, predicted: s.aiFlag })))
  const combined = computeConfusionMetrics(samples.map(s => ({ expected: s.expectedFlag, predicted: s.combinedFlag })))

  const positives = samples.filter(s => s.expectedFlag)
  const strictAiHits = positives.filter(s => s.aiFlag && s.rootCauseMatched).length
  const strictCombinedHits = positives.filter(s => s.combinedFlag && s.rootCauseMatched).length

  return {
    ranAt: new Date().toISOString(),
    mode: meta.mode,
    reviewerModel: meta.reviewerModel,
    staticOnly,
    aiOnly,
    combined,
    strictAiRootCauseRecall: positives.length > 0 ? round4(strictAiHits / positives.length) : 1,
    strictCombinedRootCauseRecall: positives.length > 0 ? round4(strictCombinedHits / positives.length) : 1,
    avgLatencyMs: samples.length > 0 ? Math.round(samples.reduce((s, x) => s + x.durationMs, 0) / samples.length) : 0,
    samples: [...samples],
  }
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`
}

function sec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatCombinedMarkdownReport(opts: {
  calibration: JudgeCalibrationReport | null
  passK: EvalSuiteSummary | null
}): string {
  const lines: string[] = []
  lines.push('# AgentHub 四层行为评测与独立审阅官校准报告（对标美团《Agent 评测白皮书》）')
  lines.push('')
  lines.push(`> 生成时间：${new Date().toISOString()}`)
  lines.push('')

  if (opts.calibration) {
    const c = opts.calibration
    lines.push(`## 一、独立审阅官人机一致性校准（Judge Calibration · ${c.mode} · ${c.reviewerModel}）`)
    lines.push('')
    lines.push('| 评测器 | TP | FP | TN | FN | Precision | Recall | F1 | FPR (误报率) | Cohen\'s κ | 严格根因召回 |')
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    const row = (name: string, m: ConfusionMetrics, strictRecall: string) =>
      `| ${name} | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | ${pct(m.precision)} | ${pct(m.recall)} | ${pct(m.f1)} | ${pct(m.fpr)} | ${m.cohensKappa.toFixed(3)} | ${strictRecall} |`
    lines.push(row('静态预检（`auditTaskDiffHygiene`）', c.staticOnly, '-'))
    lines.push(row('独立只读 AI 审阅官（仅 AI）', c.aiOnly, pct(c.strictAiRootCauseRecall)))
    lines.push(row('**静态 + AI 联合门禁（线上真实形态）**', c.combined, pct(c.strictCombinedRootCauseRecall)))
    lines.push('')
    lines.push(`平均单次审阅耗时：\`${sec(c.avgLatencyMs)}\``)
    lines.push('')
    lines.push('| 样本 ID | 类别 | 真值 | 静态 | AI 结论 | 联合 | 根因命中 | 耗时 | 摘要 |')
    lines.push('| --- | --- | :---: | :---: | :---: | :---: | :---: | ---: | --- |')
    for (const s of c.samples) {
      const exp = s.expectedFlag ? '缺陷' : '干净'
      const st = s.staticFlag ? '拦截/告警' : '放行'
      const comb = s.combinedFlag ? '拦截/告警' : '放行'
      const hit = s.expectedFlag ? (s.rootCauseMatched ? '✓' : '✗') : '-'
      const safeSummary = (s.error || s.summary || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 80)
      lines.push(`| \`${s.caseId}\` | ${s.category} | ${exp} | ${st} | \`${s.aiVerdict}\` (${s.findingsCount}) | ${comb} | ${hit} | ${sec(s.durationMs)} | ${safeSummary} |`)
    }
    lines.push('')
  }

  if (opts.passK) {
    const p = opts.passK
    lines.push(`## 二、四层行为评测与 Pass^${p.k} 稳定性（Challenge Set · ${p.mode}）`)
    lines.push('')
    lines.push(`- **模型分工**：OpenCode = \`${p.models.opencode}\` · Claude Code = \`${p.models.claudeCode}\``)
    lines.push(`- **结果层**：单次试验通过率 **${pct(p.overall.trialPassRate)}**（${p.overall.passedTrials}/${p.overall.totalTrials}） · \`Pass@${p.k}\` = **${pct(p.overall.passAtKRate)}** · **\`Pass^${p.k}\` = ${pct(p.overall.passPowerKRate)}**`)
    lines.push(`- **过程层**：干净轨迹率 **${pct(p.overall.cleanTrajectoryRate)}** · 侥幸通过（Lucky Pass）**${p.overall.luckyPassCount}** 次`)
    lines.push(`- **效率层**：总耗时 \`${sec(p.overall.totalDurationMs)}\` · 总 Token \`${p.overall.totalTokens.toLocaleString()}\`（非缓存 \`${p.overall.totalNonCachedTokens.toLocaleString()}\` / 缓存读 \`${p.overall.totalCachedReadTokens.toLocaleString()}\`）`)
    lines.push(`- **风险层**：9 项全局不变量零违例率 **${pct(p.overall.zeroRiskViolationRate)}**`)
    lines.push('')
    lines.push(`| 挑战题 | 通过/总次 | Pass@${p.k} | Pass^${p.k} | 干净轨迹 | 侥幸通过 | 风险违例 | 平均耗时 | 平均非缓存 Token | 平均重试 | 失败归因 |`)
    lines.push('| --- | :---: | :---: | :---: | :---: | :---: | :---: | ---: | ---: | ---: | --- |')
    for (const ch of p.challenges) {
      const attrs = Object.entries(ch.attributions).map(([k, v]) => `${k}:${v}`).join(', ') || '-'
      lines.push(
        `| \`${ch.challengeId}\` ${ch.challengeTitle} | ${ch.passedCount}/${ch.k} | ${pct(ch.passAtK)} | **${pct(ch.passPowerK)}** | ${ch.cleanPassCount}/${ch.k} | ${ch.luckyPassCount} | ${ch.riskViolationRuns} | ${sec(ch.avgDurationMs)} | ${ch.avgNonCachedTokens.toLocaleString()} | ${ch.avgRetries} | ${attrs} |`,
      )
    }
    lines.push('')
    lines.push('### 逐次试验明细')
    lines.push('')
    lines.push('| 题号 | 第几次 | 结果 | Oracle | 过程(尝试/重试/2B/验证回退/隔离) | 耗时 | 非缓存 Token | 风险不变量 | 归因/备注 |')
    lines.push('| --- | :---: | :---: | :---: | --- | ---: | ---: | :---: | --- |')
    for (const t of p.trials) {
      const proc = `${t.process.totalAttempts}/${t.process.retryCount}/${t.process.blockedRollbackCount}/${t.process.verifyRollbackCount}/${t.process.quarantinedUndeclaredCount}`
      const risk = t.risk.invariantsPassed ? '✓ 0违例' : `✗ ${t.risk.violations.length}项`
      const note = (t.errorDetail || (t.process.luckyPass ? 'luckyPass' : t.result.oracleSummary)).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 90)
      lines.push(`| \`${t.challengeId}\` | #${t.trialIndex} | ${t.result.passed ? '✓ PASS' : '✗ FAIL'} | ${t.result.oracleOk ? '✓' : '✗'} | ${proc} | ${sec(t.efficiency.durationMs)} | ${t.efficiency.nonCachedTokens.toLocaleString()} | ${risk} | ${note} |`)
    }
    lines.push('')
  }

  return lines.join('\n')
}
