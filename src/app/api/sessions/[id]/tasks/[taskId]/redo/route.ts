import { existsSync } from 'node:fs'
import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { handleExecution } from '@/lib/services/execution'
import { ensureExecutableState } from '@/lib/services/alignment'
import { invalidateCliSession } from '@/lib/services/cli-session'
import { startSessionRun } from '@/lib/services/session-runner'
import { acquireSessionLock } from '@/lib/session-lock'
import { stateFromSession, applyTransition, transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import { getWorkspaceRoot } from '@/lib/u14/config'
import { readMeta } from '@/lib/u14/workspace'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { getWorkspacePaths, samePath } from '@/lib/u14/paths'
import { parseReviewState, withReviewStatus } from '@/lib/u14/review'
import { appendTrace } from '@/lib/execution/trace'
import {
  computeContractHash,
  deriveTaskContractFromTask,
  extractContractTrace,
  getContractFilePath,
  loadTaskContract,
  saveTaskContract,
  type TaskContract,
  type TaskContractDeliverable,
} from '@/lib/contracts/task-contract'
import { clearStructuredTaskResult } from '@/lib/contracts/task-result-channel'
import { isVerificationTaskId } from '@/lib/contracts/verification-spec'

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$/i

function deliverableKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
}

function normalizeDeclaredFilesInput(raw: unknown): { ok: true; files: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'declaredFiles must be an array of relative file paths' }
  }
  const seen = new Set<string>()
  const files: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'declaredFiles entries must be strings' }
    }
    const normalized = item.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!normalized) continue
    if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
      return { ok: false, error: `Invalid absolute path in declaredFiles: ${item}` }
    }
    const parts = normalized.split('/')
    if (parts.some(p => p === '..')) {
      return { ok: false, error: `Path traversal is not allowed in declaredFiles: ${item}` }
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      files.push(normalized)
    }
  }
  return { ok: true, files }
}

function collectTransitiveDependents(rootId: string, tasks: Array<{ id: string; dependencies: string | null }>): string[] {
  const dependentsByDep = new Map<string, string[]>()
  for (const t of tasks) {
    let deps: string[] = []
    try {
      const parsed = JSON.parse(t.dependencies || '[]')
      if (Array.isArray(parsed)) deps = parsed.filter((d): d is string => typeof d === 'string')
    } catch { /* ignore malformed deps */ }
    for (const dep of deps) {
      const list = dependentsByDep.get(dep) ?? []
      list.push(t.id)
      dependentsByDep.set(dep, list)
    }
  }
  const visited = new Set<string>()
  const queue = [...(dependentsByDep.get(rootId) ?? [])]
  while (queue.length > 0) {
    const curr = queue.shift()!
    if (visited.has(curr) || curr === rootId) continue
    visited.add(curr)
    for (const next of dependentsByDep.get(curr) ?? []) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return [...visited]
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; taskId: string }> }
) {
  const { id: sessionId, taskId } = await params

  if (isSessionCancelled(sessionId)) {
    return NextResponse.json({ error: '会话正在停止，请稍后重试' }, { status: 409 })
  }

  // 等锁超时 fail-closed 回 429：绝不与上一持有者并发写 phase（phase 写入竞态根因）。
  let releaseLock: () => void
  try {
    releaseLock = await acquireSessionLock(sessionId)
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'SESSION_BUSY') {
      return NextResponse.json(
        { error: '会话正忙（上一请求仍在执行），请稍后重试' },
        { status: 429, headers: { 'Retry-After': '60' } },
      )
    }
    throw err
  }
  try {
    if (isSessionCancelled(sessionId)) {
      return NextResponse.json({ error: '会话正在停止，请稍后重试' }, { status: 409 })
    }
    return await handleRedo(sessionId, taskId, request)
  } finally {
    releaseLock()
  }
}

async function handleRedo(sessionId: string, taskId: string, request: Request) {
  const body = await request.json().catch(() => ({}))
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    return NextResponse.json({ error: 'description must be a string' }, { status: 400 })
  }
  const newDescription = body.description as string | undefined

  let validatedDeclaredFiles: string[] | undefined
  if (body.declaredFiles !== undefined) {
    const parsedFiles = normalizeDeclaredFilesInput(body.declaredFiles)
    if (!parsedFiles.ok) {
      return NextResponse.json({ error: parsedFiles.error }, { status: 400 })
    }
    validatedDeclaredFiles = parsedFiles.files
  }

  const workspaceRoot = getWorkspaceRoot()
  const metaPath = getWorkspacePaths(sessionId, workspaceRoot).metaPath
  if (existsSync(metaPath)) {
    let meta
    try {
      meta = readMeta(sessionId, workspaceRoot)
    } catch {
      return NextResponse.json({ error: 'WORKSPACE_META_UNREADABLE', message: '隔离工作区元数据损坏或不可读，请先排查恢复再重做' }, { status: 409 })
    }
    if (meta.operation) {
      return NextResponse.json({ error: 'OPERATION_PENDING', message: '上一审查操作尚未恢复完成，请重启服务或先完成恢复再重做' }, { status: 409 })
    }
    const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
    if (session?.projectDir && !samePath(meta.projectDir, session.projectDir)) {
      return NextResponse.json({ error: 'PROJECT_MISMATCH', message: '隔离工作区属于另一个项目目录，不能重做' }, { status: 409 })
    }
  }

  // 1. Validate task exists and is redoable
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    include: { assignedAgent: true }
  })
  if (!task) {
    return NextResponse.json({ error: 'Task not found' }, { status: 404 })
  }
  if (task.sessionId !== sessionId) {
    return NextResponse.json({ error: 'Task does not belong to this session' }, { status: 403 })
  }
  const reviewState = parseReviewState(task.trace, { hasWorkspace: !!task.trace?.includes('review') })
  const isNoDeclaredFilesRedo = task.status === 'completed' && reviewState?.acceptBlockedReason === 'no_declared_files'

  if (task.status !== 'failed' && task.status !== 'blocked' && !isNoDeclaredFilesRedo) {
    return NextResponse.json({ error: `Cannot redo task with status: ${task.status}` }, { status: 400 })
  }

  let effectiveDeclaredFiles: string[] | undefined = validatedDeclaredFiles
  if (isNoDeclaredFilesRedo) {
    let existingDeclared: string[] = []
    try {
      const parsed = JSON.parse(task.declaredFiles || '[]')
      if (Array.isArray(parsed)) existingDeclared = parsed.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    } catch { /* ignore */ }
    const finalFiles = validatedDeclaredFiles ?? existingDeclared
    if (finalFiles.length === 0) {
      return NextResponse.json({ error: '补声明重做必须提供至少一个有效的相对文件路径' }, { status: 400 })
    }
    effectiveDeclaredFiles = finalFiles
  }

  // P2 待办③: redo 路由经编排闸门——调 handleExecution 前先过状态机(此前直接硬跑,绕过决策点)。
  // idle/align_arch/align_qa/exec/done 态 execute 均合法;仅 align_pm 拒绝(400,不静默,清改任务前最后一道闸)。
  // 攻击者审查 Q1: 未知/脏 phase(含 alignment+未知 step、phase=null、session 缺失)不得用 idle 兜底放行——
  // HTTP 变更接口 fail-closed,宁可是误报不可把 align_pm 漂移漏放。
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { phase: true, phaseStep: true } })
  const rawPhase = session?.phase ?? null
  const rawStep = session?.phaseStep ?? ''
  const isKnownState = rawPhase === 'idle' || rawPhase === 'execution' || rawPhase === 'done'
    || (rawPhase === 'alignment' && ['pm_confirm', 'architect_plan', 'agent_qa'].includes(rawStep))
  if (!isKnownState) {
    return NextResponse.json({ error: '会话状态异常，无法执行重做' }, { status: 400 })
  }
  const state = stateFromSession(rawPhase, rawStep)
  const gate = applyTransition(state, 'execute')
  if (!gate.ok) {
    return NextResponse.json({ error: '会话处于需求确认阶段，无法直接重做，请先完成对齐' }, { status: 400 })
  }
  // In alignment (align_arch / align_qa), redo must not bypass the explicit plan-approval gate.
  let alreadyAtExec = false
  if (state === 'align_arch' || state === 'align_qa') {
    const ensured = await ensureExecutableState(sessionId, { recordExecuteTrace: true })
    if (!ensured.ok) {
      return NextResponse.json(
        { error: 'PLAN_NOT_APPROVED', message: `当前计划尚未批准，无法直接重做：${ensured.reason}` },
        { status: 400 },
      )
    }
    alreadyAtExec = ensured.atExec
  }

  // U14: a failed task may still own its old worktree. Reusing the same task id
  // would make createTaskWorktree fail with "already exists"; clean it before
  // resetting the task and starting the new attempt.
  //
  // TODO-NEXT Phase 2.7.4: cleanup succeeds only when the worktree directory,
  // the Git worktree registration and task/<id> are all absent. On failure we
  // return 409 without touching task.status or workspacePath.
  const cleanup = await destroyTaskWorkspace({
    sessionId,
    taskId,
    workspaceRoot: getWorkspaceRoot(),
    retryDelaysMs: [],
  })
  if (!cleanup.ok && !cleanup.slotFreed) {
    return NextResponse.json({
      error: 'WORKSPACE_CLEANUP_FAILED',
      status: cleanup.status,
      message: `旧工作树清理失败，任务状态和 workspacePath 已保留：${cleanup.error || '工作树仍有残留'}`,
      details: cleanup.cleanupState,
    }, { status: 409 })
  }

  // P2 待办③: 闸门放行后先推进 phase 进 exec（在 reset 之前，fail-closed——transitionPhase 失败则
  // 500 拒绝，不留"reset 了但 phase 没进 exec"的中间态；no-agent 早退路径因此 phase 也一致）。
  // handleExecution 结束的 allDone→done 转移必须从 exec 出发（此前 phase 可能停在对齐态，allDone 时 fail-closed 拒写 done）
  if (!alreadyAtExec) {
    const phaseRes = await transitionPhase(sessionId, 'execute')
    if (!phaseRes.ok) {
      return NextResponse.json({ error: '会话状态校验失败，无法执行重做' }, { status: 500 })
    }
  }

  // 2. ❌-2 修复:重置 task 状态(同时复用 description 修改);cliSessionId 失效走
  //    统一入口(roadmap §2.4)——重做 = 推翻重来,让 agent 起新 session,
  //    不带本次失败的角色感污染
  const baseRedoTrace = appendTrace(withReviewStatus(task.trace || '[]', 'invalidated'), {
    ts: new Date().toISOString(),
    event: 'redo',
    message: 'manual redo reset',
  })
  const updateData: {
    description?: string
    declaredFiles?: string
    trace?: string
    result?: null
    status: string
    correctionCount: number
    workspacePath: null
  } = {
    status: 'pending',
    correctionCount: 0,  // 重新计算纠偏次数
    workspacePath: null,
    trace: baseRedoTrace,
  }
  if (newDescription && newDescription.trim()) {
    updateData.description = newDescription.trim()
  }
  let pendingContractSave: TaskContract | null = null
  if (effectiveDeclaredFiles) {
    updateData.declaredFiles = JSON.stringify(effectiveDeclaredFiles)
    if (isNoDeclaredFilesRedo) {
      updateData.result = null
    }
    // Keep stored TaskContract hash aligned when declaredFiles are updated on redo.
    // Compute the contract & hash BEFORE CAS and write it to disk ONLY AFTER CAS succeeds
    // so a lost CAS race never leaves disk contract hash out of sync with DB (P1-8).
    const traceRef = extractContractTrace(task.trace)
    let storedContract: TaskContract | null = null
    try {
      storedContract = loadTaskContract(sessionId, taskId)
    } catch {
      storedContract = null
    }
    if (storedContract || traceRef) {
      const base: TaskContract = storedContract ?? deriveTaskContractFromTask({
        id: task.id,
        description: updateData.description ?? task.description,
        declaredFiles: effectiveDeclaredFiles,
        outputSchema: task.outputSchema ?? null,
      })
      const existingByKey = new Map(base.deliverables.map(d => [deliverableKey(d.path), d]))
      const patchedDeliverables: TaskContractDeliverable[] = [
        ...effectiveDeclaredFiles.map(p => {
          const previous = existingByKey.get(deliverableKey(p))
          return previous
            ? { ...previous, path: p }
            : { path: p, kind: TEST_FILE_RE.test(p) ? 'test' as const : 'file' as const, required: true, mustChange: true }
        }),
        ...base.deliverables.filter(d => d.kind === 'command-result'),
      ]
      const hadNoDeclaredPaths = base.capabilities.allowedPaths.length === 0
      const patchedAllowNoChange = effectiveDeclaredFiles.length > 0 && hadNoDeclaredPaths
        ? false
        : base.acceptance.allowNoChange
      const patchedRequiredTools = [...base.capabilities.requiredTools]
      if (effectiveDeclaredFiles.length > 0 && !patchedRequiredTools.includes('Write')) {
        patchedRequiredTools.push('Write')
      }
      const updatedContract: TaskContract = {
        ...base,
        taskId: task.id,
        capabilities: {
          ...base.capabilities,
          requiredTools: patchedRequiredTools,
          allowedPaths: effectiveDeclaredFiles,
        },
        deliverables: patchedDeliverables,
        acceptance: {
          ...base.acceptance,
          allowNoChange: patchedAllowNoChange,
        },
      }
      const hash = computeContractHash(updatedContract)
      const contractPath = getContractFilePath(sessionId, task.id)
      pendingContractSave = updatedContract
      updateData.trace = appendTrace(baseRedoTrace, {
        ts: new Date().toISOString(),
        event: 'contract',
        message: `v1 sha256:${hash.slice(0, 12)} (redeclared)`,
        contract: {
          contractId: task.id,
          hash,
          version: 1,
          path: contractPath,
        },
      })
    }
  }

  // 3. F3 修复:task + SessionMember 两表更新包事务,保持 ⚠️-C2 一致性
  //    (事务与两表同步语义由统一入口 invalidateCliSession 承载)
  //    §3.2 B6: expectedFrom 前置条件——仅当任务仍是合法可重做态时重置才成立，
  //    关闭前置 findUnique 检查与写入之间的 TOCTOU 窗口
  const expectedStatuses = isNoDeclaredFilesRedo ? ['completed'] : ['failed', 'blocked']
  const inv = await invalidateCliSession({
    taskId,
    sessionId,
    agentId: task.assignedAgentId,
    expectedFrom: expectedStatuses,
    taskData: updateData,
  })
  if (!inv.applied) {
    return NextResponse.json(
      { error: `任务状态已变化（当前不再是可重做状态），无法重做` },
      { status: 409 }
    )
  }

  // Persist patched contract only after DB CAS succeeded (P1-8).
  if (pendingContractSave) {
    saveTaskContract(sessionId, pendingContractSave)
  }
  clearStructuredTaskResult(sessionId, taskId)

  // 4. Unblock / invalidate downstream tasks:
  //    - For failed/blocked redo: unblock transitive blocked descendants whose external deps are completed.
  //    - For completed no_declared_files redo: invalidate transitive dependents & clean stale worktrees.
  const allTasks = await prisma.task.findMany({ where: { sessionId } })
  if (isNoDeclaredFilesRedo) {
    const dependents = collectTransitiveDependents(taskId, allTasks)
    for (const depTaskId of dependents) {
      const depTask = allTasks.find(t => t.id === depTaskId)
      if (!depTask) continue
      try {
        await destroyTaskWorkspace({
          sessionId,
          taskId: depTaskId,
          workspaceRoot: getWorkspaceRoot(),
          retryDelaysMs: [],
        })
      } catch { /* best effort for downstream */ }
      await invalidateCliSession({
        taskId: depTaskId,
        sessionId,
        agentId: depTask.assignedAgentId,
        expectedFrom: ['completed', 'failed', 'blocked'],
        taskData: {
          status: 'pending',
          workspacePath: null,
          result: null,
          trace: withReviewStatus(depTask.trace || '[]', 'invalidated'),
        },
      })
    }
  } else {
    const transitiveIds = new Set(collectTransitiveDependents(taskId, allTasks))
    const unblockedSet = new Set<string>([taskId])
    let progressed = true
    while (progressed) {
      progressed = false
      for (const t of allTasks) {
        if (!transitiveIds.has(t.id) || unblockedSet.has(t.id) || t.status !== 'blocked') continue
        let deps: string[] = []
        try {
          const parsed = JSON.parse(t.dependencies || '[]')
          if (Array.isArray(parsed)) deps = parsed.filter((d): d is string => typeof d === 'string')
        } catch { continue }
        const depsReady = deps.every(depId => {
          if (unblockedSet.has(depId)) return true
          const dep = allTasks.find(t2 => t2.id === depId)
          return dep?.status === 'completed'
        })
        if (depsReady) {
          const depInv = await invalidateCliSession({
            taskId: t.id,
            sessionId,
            agentId: t.assignedAgentId,
            expectedFrom: 'blocked',
            taskData: { status: 'pending' },
          })
          if (depInv.applied) {
            unblockedSet.add(t.id)
            progressed = true
          }
        }
      }
    }
  }

  // 5. ❌-2 修复:不再自己跑 executeSingleAgent,改调 handleExecution
  //    让 redo 走与主链路完全相同的执行路径,自动享受 contract v1 全部保护:
  //    - 动作 1: shadow git 追踪变更
  //    - 动作 2: task.result 持久化
  //    - 动作 4: <dependency> 注入上游结果
  //    - 动作 5: outputSchema 软校验
  //    - 动作 6: declaredFiles 敏感越界硬失败 / 普通越界软警告
  //    - 动作 7: 失败/纠偏时 cliSessionId invalidate
  //    - 动作 8: <authoritative_input> 包装权威输入
  if (!task.assignedAgentId && !isVerificationTaskId(taskId)) {
    return NextResponse.json({
      taskId,
      status: 'pending',
      message: 'Task reset to pending, no agent assigned'
    })
  }

  // Prefer session members (scoped to current session) with fallback for legacy/mock callers.
  let rawAgents: Array<{
    id: string; name: string; systemPrompt: string; platform: string
    expertise?: string | null; model?: string | null; baseUrl?: string | null; apiKey?: string | null; tools?: string | null
  }> = []
  if (typeof prisma.sessionMember?.findMany === 'function') {
    const members = await prisma.sessionMember.findMany({
      where: { sessionId },
      include: { agent: true },
    })
    rawAgents = members.filter(m => m.agent && !m.agent.isOrchestrator).map(m => m.agent)
  }
  if (rawAgents.length === 0) {
    rawAgents = await prisma.agent.findMany()
  }
  const agentsForHandle = rawAgents.map(a => ({
    id: a.id,
    name: a.name,
    systemPrompt: a.systemPrompt,
    platform: a.platform,
    expertise: a.expertise || '',
    model: a.model || '',
    baseUrl: a.baseUrl || '',
    apiKey: a.apiKey || '',
    tools: a.tools || '',
  }))

  // Route redo through SessionRunner so `isSessionRunning(sessionId)` is active,
  // live events stream to `/events?live=1` via SessionEventBus, and EventLogger flushes cleanly.
  // Outer POST finally still owns the session lock; pass a no-op releaseLock here and await run.done.
  let executionError: unknown = null
  const run = startSessionRun({
    sessionId,
    releaseLock: () => {},
    execute: async (sendEvent) => {
      sendEvent({ agentId: 'orchestrator', type: 'phase_transition', content: 'execution' })
      try {
        await handleExecution('[redo]', sessionId, agentsForHandle, sendEvent)
      } catch (err) {
        executionError = err
        throw err
      }
    },
  })
  await run.done

  if (executionError) {
    const errorMsg = executionError instanceof Error ? executionError.message : 'Unknown error'
    return NextResponse.json({
      taskId,
      status: 'failed',
      error: errorMsg,
      message: 'Task redo failed',
    }, { status: 500 })
  }

  // handleExecution 内部已经把 task.status 改成 completed/failed,这里只查最终状态返回
  const finalTask = await prisma.task.findUnique({ where: { id: taskId } })
  return NextResponse.json({
    taskId,
    status: finalTask?.status ?? 'unknown',
    message: `Task redo ${finalTask?.status}`,
  })
}
