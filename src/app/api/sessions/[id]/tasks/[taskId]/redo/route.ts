import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { handleExecution } from '@/lib/services/execution'
import { invalidateCliSession } from '@/lib/services/cli-session'
import { createEventLogger } from '@/lib/services/event-log'
import { acquireSessionLock } from '@/lib/session-lock'
import { stateFromSession, applyTransition, transitionPhase } from '@/lib/orchestrator/state-machine'
import { isSessionCancelled } from '@/lib/cancellation'
import { isU14Enabled, getWorkspaceRoot } from '@/lib/u14/config'
import { readMeta } from '@/lib/u14/workspace'
import { destroyTaskWorkspace } from '@/lib/u14/lifecycle'
import { samePath } from '@/lib/u14/paths'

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

  if (isU14Enabled()) {
    try {
      const meta = readMeta(sessionId, getWorkspaceRoot())
      if (meta.operation) {
        return NextResponse.json({ error: 'OPERATION_PENDING', message: '上一审查操作尚未恢复完成，请重启服务或先完成恢复再重做' }, { status: 409 })
      }
      const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { projectDir: true } })
      if (session?.projectDir && !samePath(meta.projectDir, session.projectDir)) {
        return NextResponse.json({ error: 'PROJECT_MISMATCH', message: '隔离工作区属于另一个项目目录，不能重做' }, { status: 409 })
      }
    } catch { /* workspace may not exist */ }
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
  if (task.status !== 'failed' && task.status !== 'blocked') {
    return NextResponse.json({ error: `Cannot redo task with status: ${task.status}` }, { status: 400 })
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

  // U14: a failed task may still own its old worktree. Reusing the same task id
  // would make createTaskWorktree fail with "already exists"; clean it before
  // resetting the task and starting the new attempt.
  //
  // TODO-NEXT Phase 2.7.4: cleanup succeeds only when the worktree directory,
  // the Git worktree registration and task/<id> are all absent. On failure we
  // return 409 without touching task.status or workspacePath.
  if (isU14Enabled()) {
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
  }

  // P2 待办③: 闸门放行后先推进 phase 进 exec（在 reset 之前，fail-closed——transitionPhase 失败则
  // 500 拒绝，不留"reset 了但 phase 没进 exec"的中间态；no-agent 早退路径因此 phase 也一致）。
  // handleExecution 结束的 allDone→done 转移必须从 exec 出发（此前 phase 可能停在对齐态，allDone 时 fail-closed 拒写 done）
  const phaseRes = await transitionPhase(sessionId, 'execute')
  if (!phaseRes.ok) {
    return NextResponse.json({ error: '会话状态校验失败，无法执行重做' }, { status: 500 })
  }

  // 2. ❌-2 修复:重置 task 状态(同时复用 description 修改);cliSessionId 失效走
  //    统一入口(roadmap §2.4)——重做 = 推翻重来,让 agent 起新 session,
  //    不带本次失败的角色感污染
  const updateData: { description?: string; status: string; correctionCount: number; workspacePath: null } = {
    status: 'pending',
    correctionCount: 0,  // 重新计算纠偏次数
    workspacePath: null,
  }
  if (newDescription && newDescription.trim()) {
    updateData.description = newDescription.trim()
  }

  // 3. F3 修复:task + SessionMember 两表更新包事务,保持 ⚠️-C2 一致性
  //    (事务与两表同步语义由统一入口 invalidateCliSession 承载)
  //    §3.2 B6: expectedFrom 前置条件——仅当任务仍是 failed/blocked 时重置才成立，
  //    关闭前置 findUnique 检查与写入之间的 TOCTOU 窗口
  const inv = await invalidateCliSession({
    taskId,
    sessionId,
    agentId: task.assignedAgentId,
    expectedFrom: ['failed', 'blocked'],
    taskData: updateData,
  })
  if (!inv.applied) {
    return NextResponse.json(
      { error: `任务状态已变化（当前不再是 failed/blocked），无法重做` },
      { status: 409 }
    )
  }

  // 4. Unblock downstream tasks that were blocked by this task's failure
  //    §3.2 B7: 条件写——仅当仍为 blocked 时解锁（已被他人转移则不动）
  const allTasks = await prisma.task.findMany({ where: { sessionId } })
  for (const t of allTasks) {
    if (t.status !== 'blocked') continue
    const deps: string[] = JSON.parse(t.dependencies || '[]')
    if (!deps.includes(taskId)) continue
    const otherDepsOk = deps.filter(d => d !== taskId).every(depId => {
      const dep = allTasks.find(t2 => t2.id === depId)
      return dep?.status === 'completed'
    })
    if (otherDepsOk) {
      await prisma.task.updateMany({ where: { id: t.id, status: 'blocked' }, data: { status: 'pending' } })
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
  if (!task.assignedAgentId) {
    return NextResponse.json({
      taskId,
      status: 'pending',
      message: 'Task reset to pending, no agent assigned'
    })
  }

  // 加载所有 agent 信息(handleExecution 需要这个列表)
  const agents = await prisma.agent.findMany()
  const agentsForHandle = agents.map(a => ({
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

  // ❌-2 + §3.1: noopSendEvent 退役——HTTP fire-and-forget 模式不变（前端轮询
  // task_status），但过程事件经 persist-only logger 落库（无 stream 不推流），
  // redo 执行过程经 GET events 流可见、可重放
  const eventLogger = await createEventLogger(sessionId)

  try {
    await handleExecution('[redo]', sessionId, agentsForHandle, eventLogger.sendEvent)
    // 流关闭前排空持久化队列
    await eventLogger.flush()
    // handleExecution 内部已经把 task.status 改成 completed/failed,这里只查最终状态返回
    const finalTask = await prisma.task.findUnique({ where: { id: taskId } })
    return NextResponse.json({
      taskId,
      status: finalTask?.status ?? 'unknown',
      message: `Task redo ${finalTask?.status}`,
    })
  } catch (err) {
    // 失败路径同样排空（已产生的执行事件不丢）
    await eventLogger.flush()
    const errorMsg = err instanceof Error ? err.message : 'Unknown error'
    return NextResponse.json({
      taskId,
      status: 'failed',
      error: errorMsg,
      message: 'Task redo failed'
    }, { status: 500 })
  }
}
