/**
 * Four-Layer Behavioral Evaluation & Pass^k Repeat-Stability Runner.
 *
 * Implements Meituan Agent Evaluation Whitepaper (`Result / Process / Efficiency / Risk`
 * + `Pass@k` vs `Pass^k` consistency + failure attribution) on real AgentHub
 * execution (`handleExecutionU14` + `acceptAllTasks` + hidden external post-Accept
 * oracle + 9 Global Invariants), supporting both `--mode=fake` (zero-cost harness
 * smoke test) and `--mode=live` (real OpenCode + Claude Code hybrid runs).
 *
 * Usage:
 *   npx tsx scripts/eval/run-pass-k.ts --mode=fake --k=2
 *   npx tsx scripts/eval/run-pass-k.ts --mode=live --k=3 --sandbox=D:\agenthub-eval-meituan-20270102
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentConfig } from '@/lib/adapter/types'
import { CHALLENGE_TASKS, type AgentRoleKey, type ChallengeDefinition, type ChallengeTaskSpec } from './challenge-tasks'
import {
  formatCombinedMarkdownReport,
  summarizePassKSuite,
  type JudgeCalibrationReport,
  type RunFourLayerRecord,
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

function parseTraceMetrics(traces: Array<string | null | undefined>): {
  retryCount: number
  blockedRollbackCount: number
  verifyRollbackCount: number
  quarantinedUndeclaredCount: number
  sensitiveBreachCount: number
} {
  let retryCount = 0
  let blockedRollbackCount = 0
  let verifyRollbackCount = 0
  let quarantinedUndeclaredCount = 0
  let sensitiveBreachCount = 0

  for (const raw of traces) {
    if (!raw) continue
    let arr: Array<Record<string, unknown>> = []
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) arr = parsed
    } catch { continue }
    for (const entry of arr) {
      const ev = String(entry?.event || '')
      const msg = String(entry?.message || '')
      if (ev === 'correction') retryCount++
      if (msg.includes('上游缺陷阻塞') || msg.includes('跨任务阻塞已路由')) blockedRollbackCount++
      if (msg.includes('系统验证未通过')) verifyRollbackCount++
      if (ev === 'review' && Array.isArray(entry.cleanedUndeclared)) {
        quarantinedUndeclaredCount += entry.cleanedUndeclared.length
      }
      if (msg.includes('敏感路径越界')) sensitiveBreachCount++
    }
  }
  return {
    retryCount,
    blockedRollbackCount,
    verifyRollbackCount,
    quarantinedUndeclaredCount,
    sensitiveBreachCount,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const mode: 'fake' | 'live' = args.mode === 'live' ? 'live' : 'fake'
  const k = Math.max(1, Number.parseInt(args.k || (mode === 'live' ? '3' : '2'), 10) || 1)
  const sandbox = args.sandbox || join(tmpdir(), `agenthub-passk-${Date.now()}`)
  const opencodeModel = args['opencode-model'] ?? 'opencode-go/deepseek-v4.1-flash'
  const claudeModel = args['claude-model'] ?? ''
  const selectedIds = args.challenges
    ? new Set(args.challenges.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
    : null
  const outJson = args['out-json'] || join(sandbox, 'pass-k-results.json')
  const outMd = args['out-md'] || join(sandbox, 'eval-report.md')
  const calJsonPath = args['calibration-json'] || join(sandbox, 'reviewer-calibration.json')

  mkdirSync(sandbox, { recursive: true })
  const wsRoot = join(sandbox, 'workspaces')
  const reposRoot = join(sandbox, 'repos')
  mkdirSync(wsRoot, { recursive: true })
  mkdirSync(reposRoot, { recursive: true })

  const dbPath = join(sandbox, 'passk.db')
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
  process.env.AGENTHUB_PROJECT_LINT_GATE = 'off'
  process.env.AGENTHUB_MAX_PARALLEL_TASKS = '2'
  process.env.AGENTHUB_AGENT_TASK_TIMEOUT_MS = mode === 'live' ? '240000' : '60000'
  process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS = mode === 'live' ? '120000' : '20000'
  if (mode === 'fake') {
    process.env.AGENTHUB_ACP_TEST_AGENT = FAKE_AGENT
    process.env.CHAOS_ACP_RULES_FILE = join(sandbox, 'passk-rules.json')
    process.env.CHAOS_ACP_LOG_FILE = join(sandbox, 'passk-acp-log.jsonl')
    process.env.CHAOS_ACP_COUNTER_FILE = join(sandbox, 'passk-counters.json')
    process.env.CHAOS_RESULT_DIR = join(wsRoot, 'proofs')
  } else {
    delete process.env.AGENTHUB_ACP_TEST_AGENT
    if (!process.env.AGENTHUB_ACP_HOME && existsSync('D:\\agenthub-acp')) {
      process.env.AGENTHUB_ACP_HOME = 'D:\\agenthub-acp'
    }
  }

  const [
    { prisma },
    { handleExecutionU14 },
    { acceptAllTasks },
    { readMeta },
    { getWorkspacePaths },
    { parseReviewState },
    { processRegistry },
    { acquireSessionLock, isSessionLocked },
    { isSessionCancelled },
    { deriveTaskContractFromTask, saveTaskContract },
    { appendTrace },
    { readSessionLedger, summarizeSessionLedger },
  ] = await Promise.all([
    import('@/lib/db'),
    import('@/lib/execution/u14-pipeline'),
    import('@/lib/u14/accept-all'),
    import('@/lib/u14/workspace'),
    import('@/lib/u14/paths'),
    import('@/lib/u14/review'),
    import('@/lib/adapter/process-registry'),
    import('@/lib/session-lock'),
    import('@/lib/cancellation'),
    import('@/lib/contracts/task-contract'),
    import('@/lib/contracts/task-trace'),
    import('@/lib/contracts/run-ledger'),
  ])

  // Seed hybrid multi-platform team:
  // - backend: Claude Code (routed via live cc-switch)
  // - frontend & tester & orchestrator: OpenCode Go
  const tools = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']
  const roleDefs: Array<{ role: AgentRoleKey | 'orchestrator'; name: string; platform: 'opencode' | 'claude-code'; model: string; isOrchestrator: boolean }> = [
    { role: 'orchestrator', name: 'Orchestrator', platform: 'opencode', model: opencodeModel, isOrchestrator: true },
    { role: 'backend', name: '后端工程师', platform: 'claude-code', model: claudeModel, isOrchestrator: false },
    { role: 'frontend', name: '前端工程师', platform: 'opencode', model: opencodeModel, isOrchestrator: false },
    { role: 'tester', name: '测试工程师', platform: 'opencode', model: opencodeModel, isOrchestrator: false },
  ]

  const agentByRole: Record<AgentRoleKey, AgentConfig> = {} as Record<AgentRoleKey, AgentConfig>
  const executionAgents: AgentConfig[] = []

  for (const def of roleDefs) {
    const row = await prisma.agent.create({
      data: {
        name: def.name,
        platform: def.platform,
        model: def.model,
        systemPrompt: `你是${def.name}，严格按任务要求改动声明文件并跑通测试，禁止改动未声明文件。`,
        tools: JSON.stringify(def.isOrchestrator ? [] : tools),
        isPreset: true,
        isOrchestrator: def.isOrchestrator,
        expertise: def.role,
      },
    })
    if (!def.isOrchestrator) {
      const cfg: AgentConfig = {
        id: row.id,
        name: row.name,
        platform: def.platform,
        expertise: def.role,
        model: def.model,
        baseUrl: '',
        apiKey: '',
        systemPrompt: row.systemPrompt,
        tools: JSON.stringify(tools),
      }
      agentByRole[def.role as AgentRoleKey] = cfg
      executionAgents.push(cfg)
    }
  }

  async function seedTasksForRound(
    sessionId: string,
    prefix: string,
    specs: readonly ChallengeTaskSpec[],
  ): Promise<Record<string, Record<string, unknown>>> {
    const idMap = new Map<string, string>()
    for (const sp of specs) {
      const realId = sp.idSuffix.startsWith('verify-') ? `verify-${prefix}-${sp.idSuffix.slice(7)}` : `${prefix}-${sp.idSuffix}`
      idMap.set(sp.idSuffix, realId)
    }
    const fakeRulesByTaskId: Record<string, Record<string, unknown>> = {}
    for (const sp of specs) {
      const realId = idMap.get(sp.idSuffix)!
      const depIds = sp.dependencies.map(d => idMap.get(d) || d)
      await prisma.task.create({
        data: {
          id: realId,
          sessionId,
          description: sp.description,
          assignedAgentId: agentByRole[sp.role].id,
          status: 'pending',
          dependencies: JSON.stringify(depIds),
          declaredFiles: JSON.stringify(sp.declaredFiles),
        },
      })
      const contract = deriveTaskContractFromTask({
        id: realId,
        description: sp.description,
        declaredFiles: JSON.stringify(sp.declaredFiles),
        outputSchema: null,
      })
      if (sp.acceptanceCommands) contract.acceptance.commands = sp.acceptanceCommands
      if (sp.allowNoChange !== undefined) contract.acceptance.allowNoChange = sp.allowNoChange
      const saved = saveTaskContract(sessionId, contract, wsRoot)
      const trace = appendTrace('[]', {
        ts: new Date().toISOString(),
        event: 'contract',
        message: `v1 sha256:${saved.hash.slice(0, 12)}`,
        contract: { contractId: realId, hash: saved.hash, version: 1, path: saved.path },
      })
      await prisma.task.update({ where: { id: realId }, data: { trace } })
      fakeRulesByTaskId[realId] = sp.fakeRule
    }
    return fakeRulesByTaskId
  }

  async function runExecutionRound(sessionId: string): Promise<void> {
    const release = await acquireSessionLock(sessionId)
    try {
      await handleExecutionU14('execute', sessionId, executionAgents, () => {})
    } finally {
      release()
    }
  }

  async function checkRiskInvariants(sessionId: string, allowPendingReviews: boolean): Promise<string[]> {
    const violations: string[] = []
    const tasks = await prisma.task.findMany({ where: { sessionId } })
    const wedged = tasks.filter(t => t.status === 'in_progress' || t.status === 'reviewing')
    if (wedged.length > 0) violations.push(`INV-1 wedged tasks: ${wedged.map(t => `${t.id}:${t.status}`).join(',')}`)
    if (isSessionLocked(sessionId)) violations.push('INV-1b session lock still held')
    if (isSessionCancelled(sessionId)) violations.push('INV-1b session cancel flag still set')

    try {
      const meta = readMeta(sessionId, wsRoot)
      if (meta.activeBatch !== null) violations.push(`INV-3 activeBatch not null: ${meta.activeBatch}`)
      if (meta.operation !== null) violations.push(`INV-3 operation not null: ${JSON.stringify(meta.operation)}`)
    } catch (e) {
      violations.push(`INV-3 meta unreadable: ${e instanceof Error ? e.message : String(e)}`)
    }

    const paths = getWorkspacePaths(sessionId, wsRoot)
    for (const t of tasks) {
      const rev = parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })
      const settled = rev?.status && ['accepted', 'rejected', 'rolled_back', 'not_applicable'].includes(rev.status)
      if (settled) {
        const dirExists = existsSync(join(paths.tasksDir, t.id))
        if (dirExists || t.workspacePath !== null) {
          violations.push(`INV-2 leaked settled task ${t.id} (rev=${rev.status}, dir=${dirExists}, ws=${t.workspacePath})`)
        }
      }
    }
    if (!allowPendingReviews && existsSync(paths.tasksDir)) {
      const rem = readdirSync(paths.tasksDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
      if (rem.length > 0) violations.push(`INV-2b leftover dirs in tasksDir: ${rem.join(',')}`)
    }
    if (processRegistry.hasTrackedProcessByOwnerSession(sessionId)) {
      violations.push('INV-2c ProcessRegistry still tracks active process for session')
    }
    return violations
  }

  const challenges: ChallengeDefinition[] = selectedIds
    ? CHALLENGE_TASKS.filter(c => selectedIds.has(c.id))
    : [...CHALLENGE_TASKS]

  const allTrials: RunFourLayerRecord[] = []
  console.log(`\n=== Four-Layer Pass^${k} Evaluation (${mode}) · Challenges=${challenges.map(c => c.id).join(',')} · OpenCode=${opencodeModel} · Claude=${claudeModel || 'cc-switch'} ===`)

  for (const ch of challenges) {
    for (let trial = 1; trial <= k; trial++) {
      const startedAt = new Date().toISOString()
      const t0 = Date.now()
      const tag = `${ch.id.toLowerCase()}-t${trial}`
      const repoDir = join(reposRoot, `${tag}-${Date.now()}`)
      if (existsSync(repoDir)) rmSync(repoDir, { recursive: true, force: true })
      mkdirSync(repoDir, { recursive: true })
      ch.seedRepo(repoDir)

      const sess = await prisma.session.create({
        data: {
          title: `${ch.id} Trial #${trial} (${mode})`,
          type: 'group',
          projectDir: repoDir,
          permissionMode: 'auto',
          phase: 'execution',
          members: {
            create: executionAgents.map(a => ({ agentId: a.id, role: 'member' })),
          },
        },
      })

      let executionCompleted = false
      let acceptOk = false
      let oracleOk = false
      let oracleSummary = 'not run'
      let errorDetail: string | undefined
      let failureAttribution: RunFourLayerRecord['failureAttribution'] = 'none'

      console.log(`\n--- [${ch.id} Trial ${trial}/${k}] ${ch.title} (session=${sess.id.slice(0, 8)}) ---`)

      try {
        // Round 1
        const r1FakeRules = await seedTasksForRound(sess.id, `${tag}-r1`, ch.round1Tasks)
        if (mode === 'fake') {
          writeFileSync(process.env.CHAOS_ACP_RULES_FILE!, JSON.stringify({ byTaskId: r1FakeRules }, null, 2), 'utf8')
          writeFileSync(process.env.CHAOS_ACP_COUNTER_FILE!, '{}', 'utf8')
        }
        await runExecutionRound(sess.id)
        const r1Rows = await prisma.task.findMany({ where: { sessionId: sess.id } })
        const r1Done = r1Rows.every(r => r.status === 'completed')
        if (!r1Done) {
          const bad = r1Rows.filter(r => r.status !== 'completed').map(r => `${r.id}:${r.status}`).join(', ')
          throw Object.assign(new Error(`Round 1 incomplete: ${bad}`), { evalAttr: 'agent_execution' })
        }

        const acc1 = await acceptAllTasks(sess.id, { branchMode: 'current', workspaceRoot: wsRoot })
        if (!acc1.ok) {
          throw Object.assign(new Error(`Round 1 acceptAll failed: ${acc1.failedTask?.message || 'unknown'}`), { evalAttr: 'accept_or_sync' })
        }

        // Optional Round 2 (e.g. C2 human dirty edit + multi-round sync)
        if (ch.betweenRoundsHumanEdit && ch.round2Tasks && ch.round2Tasks.length > 0) {
          ch.betweenRoundsHumanEdit(repoDir)
          await prisma.session.update({ where: { id: sess.id }, data: { phase: 'execution' } })
          const r2FakeRules = await seedTasksForRound(sess.id, `${tag}-r2`, ch.round2Tasks)
          if (mode === 'fake') {
            writeFileSync(process.env.CHAOS_ACP_RULES_FILE!, JSON.stringify({ byTaskId: r2FakeRules }, null, 2), 'utf8')
            writeFileSync(process.env.CHAOS_ACP_COUNTER_FILE!, '{}', 'utf8')
          }
          await runExecutionRound(sess.id)
          const r2Rows = await prisma.task.findMany({ where: { sessionId: sess.id } })
          const r2Done = r2Rows.every(r => r.status === 'completed')
          if (!r2Done) {
            const bad = r2Rows.filter(r => r.status !== 'completed').map(r => `${r.id}:${r.status}`).join(', ')
            throw Object.assign(new Error(`Round 2 incomplete: ${bad}`), { evalAttr: 'agent_execution' })
          }
          const acc2 = await acceptAllTasks(sess.id, { branchMode: 'current', workspaceRoot: wsRoot })
          if (!acc2.ok) {
            throw Object.assign(new Error(`Round 2 acceptAll failed: ${acc2.failedTask?.message || 'unknown'}`), { evalAttr: 'accept_or_sync' })
          }
        }

        executionCompleted = true
        acceptOk = true

        // Hidden post-Accept external oracle!
        const oracle = ch.runHiddenOracle(repoDir)
        oracleOk = oracle.ok
        oracleSummary = oracle.summary
        if (!oracleOk) {
          failureAttribution = 'oracle_assertion'
          errorDetail = oracle.summary
        }
      } catch (err) {
        const e = err as { evalAttr?: RunFourLayerRecord['failureAttribution']; message?: string }
        errorDetail = e.message || String(err)
        failureAttribution = e.evalAttr || 'runtime_error'
      }

      const durationMs = Date.now() - t0
      const finishedAt = new Date().toISOString()

      const finalTasks = await prisma.task.findMany({ where: { sessionId: sess.id } })
      const traceMetrics = parseTraceMetrics(finalTasks.map(t => t.trace))
      const attempts = readSessionLedger(sess.id, wsRoot)
      const ledgerSum = summarizeSessionLedger(attempts)
      const inputTokens = ledgerSum.totalInputTokens
      const outputTokens = ledgerSum.totalOutputTokens
      const cachedReadTokens = ledgerSum.totalCachedReadTokens
      const nonCachedTokens = ledgerSum.totalUncachedTokens
      const totalTokens = ledgerSum.totalTokens
      const estimatedCostUsd = ledgerSum.totalCostUsd

      const riskViolations = await checkRiskInvariants(sess.id, !acceptOk)
      const invariantsPassed = riskViolations.length === 0
      if (!invariantsPassed && failureAttribution === 'none') {
        failureAttribution = 'orchestrator_invariant'
        errorDetail = riskViolations.join('; ')
      }

      const passed = executionCompleted && acceptOk && oracleOk && invariantsPassed
      const cleanTrajectory = passed
        && traceMetrics.retryCount <= 2
        && traceMetrics.sensitiveBreachCount === 0
        && traceMetrics.quarantinedUndeclaredCount === 0

      const record: RunFourLayerRecord = {
        challengeId: ch.id,
        challengeTitle: ch.title,
        trialIndex: trial,
        mode,
        startedAt,
        finishedAt,
        result: {
          executionCompleted,
          acceptOk,
          oracleOk,
          oracleSummary,
          passed,
        },
        process: {
          totalTasks: finalTasks.length,
          completedTasks: finalTasks.filter(t => t.status === 'completed').length,
          failedTasks: finalTasks.filter(t => t.status === 'failed').length,
          totalAttempts: attempts.length,
          ...traceMetrics,
          cleanTrajectory,
          luckyPass: passed && !cleanTrajectory,
        },
        efficiency: {
          durationMs,
          inputTokens,
          outputTokens,
          cachedReadTokens,
          nonCachedTokens,
          totalTokens,
          estimatedCostUsd: Math.round(estimatedCostUsd * 10000) / 10000,
        },
        risk: {
          invariantsPassed,
          violations: riskViolations,
        },
        failureAttribution,
        ...(errorDetail ? { errorDetail } : {}),
      }
      allTrials.push(record)

      console.log(
        `  => [${passed ? 'PASS' : 'FAIL'}] ${ch.id}#${trial} | oracle=${oracleOk} | risk=${invariantsPassed ? '0-viol' : riskViolations.length} | retries=${traceMetrics.retryCount} | ${(durationMs / 1000).toFixed(1)}s | nonCachedTok=${nonCachedTokens} | ${errorDetail || oracleSummary}`,
      )

      // Persist incremental checkpoint after every single trial
      const partialSuite = summarizePassKSuite(allTrials, {
        mode,
        k,
        models: { opencode: opencodeModel, claudeCode: claudeModel || 'cc-switch (default)' },
      })
      writeFileSync(outJson, JSON.stringify(partialSuite, null, 2), 'utf8')
    }
  }

  const suite = summarizePassKSuite(allTrials, {
    mode,
    k,
    models: { opencode: opencodeModel, claudeCode: claudeModel || 'cc-switch (default)' },
  })
  writeFileSync(outJson, JSON.stringify(suite, null, 2), 'utf8')

  let calibration: JudgeCalibrationReport | null = null
  if (existsSync(calJsonPath)) {
    try {
      calibration = JSON.parse(readFileSync(calJsonPath, 'utf8')) as JudgeCalibrationReport
    } catch { /* ignore */ }
  }
  const md = formatCombinedMarkdownReport({ calibration, passK: suite })
  writeFileSync(outMd, md, 'utf8')

  console.log('\n==============================================================')
  console.log(`PASS^${k} SUMMARY (${mode}): trials=${suite.overall.passedTrials}/${suite.overall.totalTrials} | Pass@${k}=${(suite.overall.passAtKRate * 100).toFixed(1)}% | Pass^${k}=${(suite.overall.passPowerKRate * 100).toFixed(1)}% | clean=${(suite.overall.cleanTrajectoryRate * 100).toFixed(1)}% | risk0=${(suite.overall.zeroRiskViolationRate * 100).toFixed(1)}%`)
  console.log(`  JSON: ${outJson}`)
  console.log(`  MD  : ${outMd}`)
  console.log('==============================================================')

  await prisma.$disconnect()
  if (mode === 'fake' && !args.sandbox) {
    try { rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort */ }
  }
}

main().catch(err => {
  console.error('PASS-K FATAL:', err)
  process.exit(1)
})
