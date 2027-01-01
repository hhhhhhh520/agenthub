/**
 * Alignment step 2 (`align_decompose`): architect plan generation, JSON repair loop,
 * Plan Compiler validation, atomic Task + verify + TaskContract persistence, and plan presentation.
 */
import { randomUUID } from 'node:crypto'
import { prisma } from '@/lib/db'
import { executeSingleAgent, decomposeTasks, parseJSON, formatArchitectPlan } from '@/lib/orchestrator'
import { TimeoutError } from '@/lib/orchestrator/timeout'
import { topologicalSort, type ScheduledTask } from '@/lib/orchestrator/scheduler'
import { transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import { appendTrace } from '@/lib/contracts/task-trace'
import {
  deriveTaskContractFromTask,
  saveTaskContract,
  type TaskContract,
} from '@/lib/contracts/task-contract'
import { saveSessionArchitecture } from '@/lib/contracts/session-artifacts'
import { buildProjectMemoryPromptBlock } from '@/lib/contracts/project-memory'
import { expirePendingSteerNotes } from '@/lib/contracts/session-steer'
import { validateTaskAssignment } from '@/lib/contracts/agent-capabilities'
import {
  appendTaskAttempt,
  mergeUsage,
  type TaskAttemptOutcome,
  type TaskAttemptUsage,
} from '@/lib/contracts/run-ledger'
import {
  detectLargeSourceFiles,
  listExistingProjectFiles,
  readProjectSpecIfPresent,
} from '../project-spec'
import type { AgentConfig } from '@/lib/adapter/types'
import type { SendEvent } from '../review'
import {
  buildArchitectPlanPrompt,
  buildArchitectRepairPrompt,
  compilePlan,
  parseArchitectPlanOutput,
} from '../plan-compiler'
import { stripBrokenJsonFences } from '../architect-plan-prompts'
import {
  MAX_REPLAN_ROUNDS,
  buildArchitectRequestContext,
  buildPlanId,
  buildVerifyDescription,
  countConsecutiveReplans,
  formatPlanMessage,
  isCodeTask,
  sendStopped,
  toScheduledTask,
  type RecoveryTask,
} from './plan-protocol'
import { resolveAlignmentWorkDir } from './work-dir'

const MAX_PLAN_REPAIR_ATTEMPTS = 2

export async function handleArchitectPlan(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  opts?: { recordTrace?: boolean; sourcePhase?: string },
): Promise<boolean> {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }
  const history = await prisma.message.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } })
  const lastOrch = [...history].reverse().find(m => m.role === 'orchestrator')
  const lastOrchText = String(lastOrch?.rawContent ?? '')
  const isReplan = lastOrch?.role === 'orchestrator' && (lastOrchText.startsWith('[REPLAN]') || lastOrchText.startsWith('[REPLAN-EXHAUSTED]'))

  if (countConsecutiveReplans(history) >= MAX_REPLAN_ROUNDS) {
    await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN-EXHAUSTED]连续 ${MAX_REPLAN_ROUNDS} 次未能生成有效任务方案（需求可能超出当前能力或模型不稳定），请手动指定任务分工，或换个说法/模型后重试`, sessionId } })
    sendEvent({ agentId: 'orchestrator', type: 'error', content: `连续 ${MAX_REPLAN_ROUNDS} 次拆解失败，已停止自动重试。请手动指定任务分工，或换个说法/模型后重试。` })
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: '' })
    return false
  }
  const originalRequest = buildArchitectRequestContext({
    history,
    currentMessage: message,
    isReplan,
    sourcePhase: opts?.sourcePhase,
  })

  const archAgent = agents.find(a => a.name === '架构师')
  let scheduledTasks: ScheduledTask[] = []
  const contractsByTaskId = new Map<string, TaskContract>()
  let architectureSummary = ''

  if (archAgent) {
    const session = await prisma.session.findUnique({ where: { id: sessionId } })
    const workDir = resolveAlignmentWorkDir(sessionId, session?.projectDir)
    const specInfo = readProjectSpecIfPresent(session?.projectDir, originalRequest)
    const existingFiles = listExistingProjectFiles(session?.projectDir)
    const largeExistingFiles = detectLargeSourceFiles(session?.projectDir, existingFiles)
    const specText = specInfo?.text
    const specPath = specInfo?.relativePath
    const projectMemory = buildProjectMemoryPromptBlock({
      projectDir: session?.projectDir,
      taskDescription: originalRequest,
    })
    const archPrompt = buildArchitectPlanPrompt({
      requestText: originalRequest,
      specText,
      specPath,
      projectMemory,
      largeExistingFiles,
      agents,
    })

    const member = await prisma.sessionMember.findUnique({
      where: { sessionId_agentId: { sessionId, agentId: archAgent.id } },
    })

    const alignRunId = `align-${randomUUID().slice(0, 8)}`
    const recordAlignmentAttempt = (params: {
      attemptNumber: number
      startedAtMs: number
      finishedAtMs: number
      outcome: TaskAttemptOutcome
      usage?: TaskAttemptUsage
      error?: string
    }) => {
      try {
        appendTaskAttempt({
          version: 1,
          attemptId: randomUUID(),
          runId: alignRunId,
          sessionId,
          taskId: 'align-architect',
          stage: 'alignment',
          taskDescription: params.attemptNumber === 1
            ? '架构师规划与计划编译'
            : `架构师修复 plan.json（第 ${params.attemptNumber - 1} 次）`,
          agentName: archAgent.name,
          platform: archAgent.platform || 'claude-code',
          ...(archAgent.model ? { model: archAgent.model } : {}),
          attemptNumber: params.attemptNumber,
          startedAt: new Date(params.startedAtMs).toISOString(),
          finishedAt: new Date(params.finishedAtMs).toISOString(),
          durationMs: Math.max(0, params.finishedAtMs - params.startedAtMs),
          outcome: params.outcome,
          proofOk: params.outcome === 'completed',
          ...(params.usage ? { usage: params.usage } : {}),
          ...(params.error ? { error: params.error } : {}),
        })
      } catch {
        // Best-effort telemetry ledger; never block plan compilation.
      }
    }

    sendEvent({ agentId: archAgent.name, type: 'status', content: '正在拆解任务与编译契约...' })
    let activeAttemptNumber = 1
    let activeAttemptStartMs = Date.now()
    let activeAttemptUsage: TaskAttemptUsage | undefined
    try {
      const firstResponse = await executeSingleAgent(
        { name: archAgent.name, systemPrompt: archAgent.systemPrompt, platform: archAgent.platform, model: archAgent.model, baseUrl: archAgent.baseUrl, apiKey: archAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: archAgent.id, tools: archAgent.tools, sessionId: member?.cliSessionId || undefined },
        archPrompt,
        '',
        (agentId, chunk) => {
          if (chunk.type === 'status' && typeof chunk.data?.retry === 'number') {
            activeAttemptUsage = undefined
          } else if (chunk.type === 'status' && chunk.data?.usage) {
            activeAttemptUsage = mergeUsage(activeAttemptUsage, chunk.data.usage)
          }
          sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data })
        },
        sessionId,
        workDir,
      )
      const { result: firstResult, sessionId: archCliSessionId } = firstResponse
      activeAttemptUsage = activeAttemptUsage ?? firstResponse.usage
      let activeAttemptEndMs = Date.now()

      let currentSessionId = archCliSessionId || member?.cliSessionId || undefined
      let candidateOutput = firstResult
      // Never initialize preservedArchText with raw `firstResult` (which may hold broken
      // or rejected plan.json); extract clean non-JSON prose only.
      let preservedArchText = ''
      let compiledOk = false
      let lastDiagnostics: string[] = []

      for (let attempt = 0; attempt <= MAX_PLAN_REPAIR_ATTEMPTS; attempt++) {
        try {
          const { architectureMd, rawPlan } = parseArchitectPlanOutput(candidateOutput, parseJSON)
          if (architectureMd) preservedArchText = architectureMd
          const compiled = compilePlan({
            rawPlan,
            requestText: originalRequest,
            specText,
            agents,
            existingFiles,
          })
          if (compiled.ok) {
            architectureSummary = architectureMd || preservedArchText
            scheduledTasks = compiled.plan.tasks.map(t => t.scheduled)
            for (const item of compiled.plan.tasks) {
              contractsByTaskId.set(item.scheduled.id, item.contract)
            }
            compiledOk = true
            recordAlignmentAttempt({
              attemptNumber: activeAttemptNumber,
              startedAtMs: activeAttemptStartMs,
              finishedAtMs: activeAttemptEndMs,
              outcome: 'completed',
              usage: activeAttemptUsage,
            })
            break
          }
          lastDiagnostics = compiled.errors.map(e => `[${e.code}] ${e.message}`)
        } catch (parseErr) {
          if (!preservedArchText) {
            const stripped = stripBrokenJsonFences(candidateOutput)
            if (stripped) preservedArchText = stripped
          }
          lastDiagnostics = [`[JSON_PARSE_ERROR] ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`]
        }

        recordAlignmentAttempt({
          attemptNumber: activeAttemptNumber,
          startedAtMs: activeAttemptStartMs,
          finishedAtMs: activeAttemptEndMs,
          outcome: 'proof_failed',
          usage: activeAttemptUsage,
          error: lastDiagnostics.join('；'),
        })

        if (attempt >= MAX_PLAN_REPAIR_ATTEMPTS) break
        if (isSessionCancelled(sessionId)) {
          sendStopped(sendEvent)
          return false
        }

        sendEvent({
          agentId: archAgent.name,
          type: 'status',
          content: `任务计划未通过校验，正在由架构师修复 plan.json（${attempt + 1}/${MAX_PLAN_REPAIR_ATTEMPTS}）...`,
        })
        const repairPrompt = buildArchitectRepairPrompt({
          requestText: originalRequest,
          specText,
          specPath,
          architectureText: preservedArchText,
          agents,
          diagnosticErrors: lastDiagnostics,
        })
        activeAttemptNumber = attempt + 2
        activeAttemptStartMs = Date.now()
        activeAttemptUsage = undefined
        const repaired = await executeSingleAgent(
          { name: archAgent.name, systemPrompt: archAgent.systemPrompt, platform: archAgent.platform, model: archAgent.model, baseUrl: archAgent.baseUrl, apiKey: archAgent.apiKey, workDir, permissionMode: session?.permissionMode || 'default', id: archAgent.id, tools: archAgent.tools, sessionId: currentSessionId },
          repairPrompt,
          '',
          (agentId, chunk) => {
            if (chunk.type === 'status' && typeof chunk.data?.retry === 'number') {
              activeAttemptUsage = undefined
            } else if (chunk.type === 'status' && chunk.data?.usage) {
              activeAttemptUsage = mergeUsage(activeAttemptUsage, chunk.data.usage)
            }
            sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data })
          },
          sessionId,
          workDir,
        )
        activeAttemptUsage = activeAttemptUsage ?? repaired.usage
        activeAttemptEndMs = Date.now()
        if (repaired.sessionId) currentSessionId = repaired.sessionId
        candidateOutput = repaired.result
      }

      if (currentSessionId && member && currentSessionId !== member.cliSessionId && typeof prisma.sessionMember?.update === 'function') {
        try {
          await prisma.sessionMember.update({
            where: { sessionId_agentId: { sessionId, agentId: archAgent.id } },
            data: { cliSessionId: currentSessionId },
          })
        } catch {
          // Best-effort CLI session persistence; never block plan compilation.
        }
      }

      if (compiledOk) {
        if (architectureSummary.trim()) {
          try {
            const savedArch = saveSessionArchitecture(sessionId, architectureSummary)
            console.info(`[alignment] 架构方案已落盘共享事实源：${savedArch.path} (${savedArch.chars} chars)`)
          } catch (archErr) {
            console.warn('[alignment] 架构方案落盘失败（不阻断计划派发）:', archErr instanceof Error ? archErr.message : String(archErr))
          }
        } else {
          console.warn(`[alignment] 架构方案提取为空，跳过 architecture.md 落盘（candidateOutput=${candidateOutput.length} 字符，plan.json 已编译通过）`)
        }
      } else {
        const reasonText = lastDiagnostics.join('；') || '架构师未输出有效 plan.json'
        const planInvalidMsg = `PLAN_INVALID：任务计划校验未通过，已拒绝创建不完整计划（${reasonText}）`
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN]${planInvalidMsg}`, sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'error', content: planInvalidMsg })
        sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
        return false
      }
    } catch (err) {
      recordAlignmentAttempt({
        attemptNumber: activeAttemptNumber,
        startedAtMs: activeAttemptStartMs,
        finishedAtMs: Date.now(),
        outcome: isSessionCancelled(sessionId) ? 'cancelled' : 'runtime_failed',
        usage: activeAttemptUsage,
        error: err instanceof Error ? err.message : String(err),
      })
      if (isSessionCancelled(sessionId)) {
        sendStopped(sendEvent)
        return false
      }
      if (err instanceof TimeoutError) {
        console.error('[TIMEOUT] handleArchitectPlan')
        await prisma.message.create({ data: { role: 'orchestrator', rawContent: '[REPLAN]架构师任务拆解超时，请重试', sessionId } })
        sendEvent({ agentId: 'orchestrator', type: 'error', content: '架构师任务拆解超时，请重试' })
        sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
        return false
      }
      const errReason = err instanceof Error ? err.message : String(err)
      const planInvalidMsg = `PLAN_INVALID：架构师拆解失败（${errReason}）`
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN]${planInvalidMsg}`, sessionId } })
      sendEvent({ agentId: 'orchestrator', type: 'error', content: planInvalidMsg })
      sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
      return false
    }
  } else {
    sendEvent({ agentId: '架构师', type: 'status', content: '正在拆解任务...' })
    scheduledTasks = await decomposeTasks(originalRequest, agents.map(a => ({ name: a.name, expertise: a.expertise })), sessionId)
    for (const task of scheduledTasks) {
      const contract = deriveTaskContractFromTask({
        id: task.id,
        description: task.description,
        declaredFiles: task.declaredFiles,
        outputSchema: task.outputSchema ?? null,
      })
      const matchedAgent = agents.find(a => a.name === task.assignedAgent)
      if (matchedAgent) {
        const cap = validateTaskAssignment(contract, matchedAgent)
        if (!cap.ok) {
          const planInvalidMsg = `PLAN_INVALID：${cap.reason}`
          await prisma.message.create({ data: { role: 'orchestrator', rawContent: `[REPLAN]${planInvalidMsg}`, sessionId } })
          sendEvent({ agentId: 'orchestrator', type: 'error', content: planInvalidMsg })
          sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
          return false
        }
      }
      contractsByTaskId.set(task.id, contract)
    }
  }

  if (scheduledTasks.length === 0) {
    await prisma.message.create({ data: { role: 'orchestrator', rawContent: '[REPLAN]未能生成有效任务方案，请重新描述需求或手动指定任务', sessionId } })
    sendEvent({ agentId: 'orchestrator', type: 'error', content: '未能生成有效任务方案，请重新描述需求或手动指定任务' })
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'replan' })
    return false
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }

  const agentNameToId = new Map(agents.map(a => [a.name, a.id]))
  const codeTasks = scheduledTasks.filter(t => isCodeTask(t) && !t.id.startsWith('verify-'))
  const verifyAgent = agents.find(a => a.name.includes('测试'))
  let verifyNotice: string | null = null

  try {
    const contractTraces = new Map<string, string>()
    for (const task of scheduledTasks) {
      const contract = contractsByTaskId.get(task.id)
      if (!contract) continue
      const saved = saveTaskContract(sessionId, contract)
      contractTraces.set(
        task.id,
        appendTrace('[]', {
          ts: new Date().toISOString(),
          event: 'contract',
          message: `v1 sha256:${saved.hash.slice(0, 12)}`,
          contract: {
            contractId: task.id,
            hash: saved.hash,
            version: 1,
            path: saved.path,
          },
        }),
      )
    }

    await prisma.$transaction(async (tx) => {
      // When replanning during alignment (before any task has executed), clear stale
      // unapproved pending tasks so old draft tasks don't accumulate alongside the new plan.
      if (typeof tx.task.findMany === 'function' && typeof tx.task.deleteMany === 'function') {
        const existingInSession = await tx.task.findMany({
          where: { sessionId },
          select: { id: true, status: true },
        })
        if (
          Array.isArray(existingInSession)
          && existingInSession.length > 0
          && existingInSession.every(t => t.status === 'pending')
        ) {
          await tx.task.deleteMany({ where: { sessionId, status: 'pending' } })
        }
      }

      for (const task of scheduledTasks) {
        const initialTrace = contractTraces.get(task.id)
        await tx.task.create({
          data: {
            id: task.id,
            description: task.description,
            status: 'pending',
            assignedAgentId: agentNameToId.get(task.assignedAgent) || null,
            sessionId,
            dependencies: JSON.stringify(task.dependencies),
            declaredFiles: JSON.stringify(task.declaredFiles),
            outputSchema: task.outputSchema ?? null,
            ...(initialTrace ? { trace: initialTrace } : {}),
          },
        })
      }

      if (codeTasks.length > 0 && process.env.EXPERIMENT_VERIFY !== 'off') {
        const existingVerify = await tx.task.findFirst({ where: { sessionId, id: { startsWith: 'verify-' } } })
        const createVerify = (tasks: ScheduledTask[]) =>
          tx.task.create({
            data: {
              id: `verify-${crypto.randomUUID()}`,
              description: buildVerifyDescription(tasks),
              status: 'pending',
              assignedAgentId: verifyAgent?.id ?? null,
              sessionId,
              dependencies: JSON.stringify(tasks.map(t => t.id)),
              declaredFiles: '[]',
            },
          })
        if (!existingVerify) {
          await createVerify(codeTasks)
          verifyNotice = `已自动创建验证任务：将验证 ${codeTasks.length} 个代码任务的产出物`
        } else if (existingVerify.status === 'pending' || existingVerify.status === 'failed' || existingVerify.status === 'blocked') {
          const oldDeps: string[] = JSON.parse(existingVerify.dependencies || '[]')
          const fresh = codeTasks.filter(t => !oldDeps.includes(t.id))
          const needsReset = existingVerify.status !== 'pending'
          if (fresh.length > 0 || needsReset) {
            const oldTasks = oldDeps.length > 0 ? await tx.task.findMany({ where: { id: { in: oldDeps } } }) : []
            const covered = [
              ...oldTasks.map(t => ({ id: t.id, description: t.description, declaredFiles: JSON.parse(t.declaredFiles || '[]') as string[] })),
              ...fresh,
            ]
            await tx.task.update({
              where: { id: existingVerify.id },
              data: {
                status: 'pending',
                ...(needsReset ? { result: null, correctionCount: 0 } : {}),
                dependencies: JSON.stringify([...oldDeps, ...fresh.map(t => t.id)]),
                description: buildVerifyDescription(covered),
              },
            })
            verifyNotice = fresh.length > 0
              ? `验证任务已扩展：新增 ${fresh.length} 个代码任务纳入验证`
              : `已重置原验证任务并纳入新一轮验证`
          }
        } else {
          await createVerify(codeTasks)
          verifyNotice = `已自动创建验证任务：将验证 ${codeTasks.length} 个代码任务的产出物`
        }
      }
    })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const msg = `任务创建失败，未进入执行：${reason}`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 错误提示落库失败不掩盖原始错误；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return false
  }

  if (verifyNotice) {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: verifyNotice })
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }

  let planTasks: RecoveryTask[] = scheduledTasks.map(t => ({
    id: t.id,
    description: t.description,
    assignedAgentId: agents.find(a => a.name === t.assignedAgent)?.id ?? null,
    dependencies: JSON.stringify(t.dependencies),
    declaredFiles: JSON.stringify(t.declaredFiles),
    outputSchema: t.outputSchema ?? null,
  }))
  try {
    const allTasks = await prisma.task.findMany({
      where: { sessionId },
      select: { id: true, description: true, assignedAgentId: true, dependencies: true, declaredFiles: true, outputSchema: true },
    })
    if (Array.isArray(allTasks) && allTasks.length > 0) planTasks = allTasks
  } catch (err) {
    console.warn('[alignment] 读取完整任务集失败，使用本批任务兜底:', err instanceof Error ? err.message : err)
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }

  const planId = buildPlanId(planTasks.map(t => t.id))
  let planSummary: string
  try {
    const formattedTasks = formatArchitectPlan(topologicalSort(planTasks.map(t => toScheduledTask(t, agents))), agents)
    planSummary = architectureSummary.trim()
      ? `${architectureSummary.trim()}\n\n---\n\n${formattedTasks}`
      : formattedTasks
  } catch (err) {
    const msg = `计划任务依赖异常，未进入执行：${err instanceof Error ? err.message : String(err)}`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 提示落库失败不掩盖原始错误；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return false
  }

  const phaseRes = await transitionPhase(sessionId, 'align_decompose', { recordTrace: opts?.recordTrace ?? true })
  if (!phaseRes.ok) {
    const msg = `任务已创建，但进入对齐状态失败：${phaseRes.reason ?? '未知错误'}，请重试执行。`
    try {
      await prisma.message.create({ data: { role: 'orchestrator', rawContent: msg, sessionId } })
    } catch {
      // 提示落库失败不掩盖 phase 失败；至少保证 SSE 可见。
    }
    sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
    return false
  }
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return false
  }
  try {
    expirePendingSteerNotes(sessionId)
  } catch {
    // Best-effort cleanup of stale pending steers when starting a new plan.
  }

  sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'alignment' })

  const savedPlanMsg = await prisma.message.create({ data: { role: 'agent', rawContent: formatPlanMessage(planSummary, planId), sessionId, agentId: '架构师' } })
  sendEvent({ agentId: '架构师', type: 'done', content: planSummary, messageId: savedPlanMsg?.id })
  sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'architect_plan' })
  return true
}
