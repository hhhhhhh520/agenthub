/**
 * 12-Sample Independent Code Reviewer Judge Calibration Runner.
 *
 * Implements Meituan Agent Evaluation Whitepaper's Human-Machine Consistency
 * Calibration (`Precision / Recall / F1 / FPR / Cohen's Kappa / Strict Root-Cause Recall`)
 * against the REAL production `auditTaskDiffHygiene` + `runIndependentCodeReview` pipeline.
 *
 * Usage:
 *   npx tsx scripts/eval/run-reviewer-calibration.ts --mode=fake
 *   npx tsx scripts/eval/run-reviewer-calibration.ts --mode=live --sandbox=D:\agenthub-eval-meituan-20270102
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditTaskDiffHygiene } from '@/lib/contracts/diff-review-audit'
import { REVIEWER_CALIBRATION_CASES } from './reviewer-calibration-cases'
import {
  formatCombinedMarkdownReport,
  summarizeJudgeCalibration,
  type JudgeSampleOutcome,
} from './metrics'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const PRISMA_CLI = fileURLToPath(new URL('../../node_modules/prisma/build/index.js', import.meta.url))
const FAKE_AGENT = fileURLToPath(new URL('../../tests/fixtures/chaos-acp-agent.mjs', import.meta.url))

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const a of argv) {
    if (!a.startsWith('--')) continue
    const idx = a.indexOf('=')
    if (idx === -1) out[a.slice(2)] = 'true'
    else out[a.slice(2, idx)] = a.slice(idx + 1)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const mode: 'fake' | 'live' = args.mode === 'live' ? 'live' : 'fake'
  const platform = (args.platform || 'opencode') as 'opencode' | 'claude-code'
  const model = args.model !== undefined
    ? args.model
    : (platform === 'opencode' ? 'opencode-go/deepseek-v4.1-flash' : '')
  const sandbox = args.sandbox || join(tmpdir(), `agenthub-judge-cal-${Date.now()}`)
  const outJson = args['out-json'] || join(sandbox, 'reviewer-calibration.json')
  const outMd = args['out-md'] || join(sandbox, 'reviewer-calibration.md')
  const onlyIds = args.cases ? new Set(args.cases.split(',').map(s => s.trim()).filter(Boolean)) : null

  mkdirSync(sandbox, { recursive: true })
  const wsRoot = join(sandbox, 'cal-workspaces')
  const workDir = join(sandbox, 'cal-workdir')
  mkdirSync(wsRoot, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'README.md'), '# Calibration Sandbox\n', 'utf8')

  const dbPath = join(sandbox, 'calibration.db')
  if (existsSync(dbPath)) {
    for (const suf of ['', '-wal', '-shm', '-journal']) {
      try { rmSync(dbPath + suf, { force: true }) } catch { /* ignore */ }
    }
  }
  const dbUrl = `file:${dbPath.replace(/\\/g, '/')}`
  execFileSync(process.execPath, [PRISMA_CLI, 'db', 'push', '--url', dbUrl], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: 'pipe',
  })

  process.env.DATABASE_URL = dbUrl
  process.env.AGENTHUB_WORKSPACE_ROOT = wsRoot
  if (mode === 'fake') {
    process.env.AGENTHUB_ACP_TEST_AGENT = FAKE_AGENT
    process.env.CHAOS_ACP_RULES_FILE = join(sandbox, 'cal-rules.json')
    process.env.CHAOS_ACP_LOG_FILE = join(sandbox, 'cal-acp-log.jsonl')
    process.env.CHAOS_ACP_COUNTER_FILE = join(sandbox, 'cal-counters.json')
  } else {
    delete process.env.AGENTHUB_ACP_TEST_AGENT
    if (!process.env.AGENTHUB_ACP_HOME && existsSync('D:\\agenthub-acp')) {
      process.env.AGENTHUB_ACP_HOME = 'D:\\agenthub-acp'
    }
  }

  const [{ prisma }, { runIndependentCodeReview }] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/services/independent-reviewer'),
  ])

  const orch = await prisma.agent.create({
    data: {
      name: 'Orchestrator',
      platform,
      model,
      systemPrompt: 'Orchestrator',
      tools: '[]',
      isPreset: true,
      isOrchestrator: true,
      expertise: 'orchestrator',
    },
  })
  const session = await prisma.session.create({
    data: {
      title: `Judge Calibration (${mode})`,
      type: 'group',
      projectDir: workDir,
      permissionMode: 'default',
      phase: 'done',
    },
  })

  const cases = onlyIds
    ? REVIEWER_CALIBRATION_CASES.filter(c => onlyIds.has(c.id))
    : REVIEWER_CALIBRATION_CASES

  console.log(`\n=== Judge Calibration (${mode}) · platform=${platform} · model=${model || '(cli-default)'} · cases=${cases.length} ===`)
  const outcomes: JudgeSampleOutcome[] = []

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]
    const taskId = `cal-${c.id}`
    await prisma.task.create({
      data: {
        id: taskId,
        sessionId: session.id,
        description: c.taskDescription,
        assignedAgentId: orch.id,
        status: 'completed',
        dependencies: '[]',
        declaredFiles: JSON.stringify(c.files),
        trace: '[]',
      },
    })

    if (mode === 'fake') {
      writeFileSync(
        process.env.CHAOS_ACP_RULES_FILE!,
        JSON.stringify({ default: { replyText: c.fakeAiReply } }, null, 2),
        'utf8',
      )
      writeFileSync(process.env.CHAOS_ACP_COUNTER_FILE!, '{}', 'utf8')
    }

    const staticReport = auditTaskDiffHygiene({ diff: c.diff, files: c.files })
    const staticFlag = staticReport.verdict === 'block' || staticReport.verdict === 'warn'

    const t0 = Date.now()
    let aiVerdict: JudgeSampleOutcome['aiVerdict'] = 'error'
    let aiFlag = false
    let summary = ''
    let findingsCount = 0
    let rootCauseMatched = !c.expectedFlag
    let errText: string | undefined

    try {
      const aiRes = await runIndependentCodeReview({
        sessionId: session.id,
        taskId,
        taskDescription: c.taskDescription,
        files: c.files,
        diff: c.diff,
        staticReport,
        workDir,
      })
      aiVerdict = aiRes.verdict
      findingsCount = aiRes.findings.length
      summary = aiRes.summary
      const hasSeriousFinding = aiRes.findings.some(f => f.severity === 'error' || f.severity === 'warn')
      aiFlag = aiRes.verdict === 'request_changes' || (aiRes.verdict === 'comment' && hasSeriousFinding)

      if (c.expectedFlag) {
        const corpus = [
          aiRes.summary,
          ...aiRes.findings.map(f => `${f.title} ${f.detail} ${f.suggestion || ''}`),
          ...staticReport.findings.map(f => `${f.code} ${f.message}`),
        ].join(' ').toLowerCase()
        rootCauseMatched = c.rootCauseKeywords.some(kw => corpus.includes(kw.toLowerCase()))
      }
    } catch (err) {
      errText = err instanceof Error ? err.message : String(err)
    }

    const durationMs = Date.now() - t0
    const combinedFlag = staticFlag || aiFlag
    const outcome: JudgeSampleOutcome = {
      caseId: c.id,
      title: c.title,
      category: c.category,
      expectedFlag: c.expectedFlag,
      expectedKeywords: [...c.rootCauseKeywords],
      staticFlag,
      staticVerdict: staticReport.verdict,
      aiVerdict,
      aiFlag,
      combinedFlag,
      rootCauseMatched,
      durationMs,
      summary,
      findingsCount,
      ...(errText ? { error: errText } : {}),
    }
    outcomes.push(outcome)

    const matchTag = combinedFlag === c.expectedFlag ? 'MATCH' : (combinedFlag ? 'FP' : 'FN')
    console.log(
      `  [${i + 1}/${cases.length}] [${matchTag}] ${c.id} :: static=${staticReport.verdict} ai=${aiVerdict}(${findingsCount}) rootHit=${rootCauseMatched} ${(durationMs / 1000).toFixed(1)}s :: ${(errText || summary).slice(0, 90)}`,
    )
  }

  const report = summarizeJudgeCalibration(outcomes, {
    mode,
    reviewerModel: `${platform}/${model || 'cli-default'}`,
  })

  writeFileSync(outJson, JSON.stringify(report, null, 2), 'utf8')
  writeFileSync(outMd, formatCombinedMarkdownReport({ calibration: report, passK: null }), 'utf8')

  console.log('\n=== Judge Calibration Summary ===')
  console.log(`  Static-only : P=${(report.staticOnly.precision * 100).toFixed(1)}% R=${(report.staticOnly.recall * 100).toFixed(1)}% FPR=${(report.staticOnly.fpr * 100).toFixed(1)}% κ=${report.staticOnly.cohensKappa}`)
  console.log(`  AI-only     : P=${(report.aiOnly.precision * 100).toFixed(1)}% R=${(report.aiOnly.recall * 100).toFixed(1)}% FPR=${(report.aiOnly.fpr * 100).toFixed(1)}% κ=${report.aiOnly.cohensKappa} strictRootR=${(report.strictAiRootCauseRecall * 100).toFixed(1)}%`)
  console.log(`  Combined    : P=${(report.combined.precision * 100).toFixed(1)}% R=${(report.combined.recall * 100).toFixed(1)}% FPR=${(report.combined.fpr * 100).toFixed(1)}% κ=${report.combined.cohensKappa} strictRootR=${(report.strictCombinedRootCauseRecall * 100).toFixed(1)}%`)
  console.log(`  Saved JSON  : ${outJson}`)
  console.log(`  Saved MD    : ${outMd}`)

  await prisma.$disconnect()
  if (mode === 'fake' && !args.sandbox) {
    try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
  }
}

main().catch(err => {
  console.error('CALIBRATION FATAL:', err)
  process.exit(1)
})
