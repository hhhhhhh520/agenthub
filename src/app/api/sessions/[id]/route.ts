import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { hasLoneSurrogates } from '@/lib/utils'
import { cleanupAttachmentFiles } from '@/lib/attachment-cleanup'
import { cleanupShadowGit } from '@/lib/services/shadow-git'
import { existsSync } from 'fs'
import { isU14Enabled, getWorkspaceRoot } from '@/lib/u14/config'
import { readMeta, getWorkspacePaths } from '@/lib/u14/workspace'
import { destroySessionWorkspace } from '@/lib/u14/lifecycle'
import { requestSessionCancel, clearSessionCancel } from '@/lib/cancellation'
import { markSessionDeleting, clearSessionDeleting, isSessionDeleting } from '@/lib/session-lifecycle'
import { acquireSessionLock, isSessionLocked, waitForSessionUnlock } from '@/lib/session-lock'
import { isSessionRunning } from '@/lib/services/session-runner'
import { clearEventLogSession } from '@/lib/services/event-log'
import { sessionEventBus } from '@/lib/services/session-event-bus'
import { isPermissionMode } from '@/lib/permission-mode'
import { samePath } from '@/lib/u14/paths'
import { ACCESS_COOKIE_NAME, evaluateAccessRequest } from '@/lib/contracts/access-auth'

function readCookieValue(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim())
  }
  return null
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const session = await prisma.session.findUnique({
    where: { id },
    // P4 T5: decisionTrace 是内部 analytics（决策审计），不回给客户端——前端不需要，且挖掘数据
    // 将由 /api/sessions/[id]/process 端点提供（P4 T4 落地）。GET 是前端轮询端点，外泄审计数据无益。
    omit: { decisionTrace: true },
    include: {
      members: {
        include: {
          agent: {
            select: { id:true, name:true, expertise:true, platform:true, model:true, baseUrl:true, tools:true, isPreset:true, accentColor:true, capabilities:true, status:true },
          },
        },
      },
      tasks: true,
      // [PLAN_APPROVED] 等内部审批记录只供服务端 gate 使用，不回给聊天 UI。
      messages: { where: { role: { not: 'system' } }, orderBy: { createdAt: 'asc' } },
    },
  })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  const accessDecision = evaluateAccessRequest({
    pathname: `/api/sessions/${id}`,
    method: 'GET',
    authorizationHeader: request.headers.get('authorization'),
    cookieValue: readCookieValue(request.headers.get('cookie'), ACCESS_COOKIE_NAME),
  })
  const isReadOnlyViewer = request.headers.get('x-agenthub-access-role') === 'readonly'
    || (accessDecision.enabled && accessDecision.role === 'readonly')

  // 断点续跑：仅在非只读请求且会话无活跃执行锁/后台 Runner 时重置超过 5 分钟未更新的卡死任务
  // （避免把正在执行长耗时验收命令的 reviewing/in_progress 任务误打回 pending）。
  const STUCK_THRESHOLD_MS = 5 * 60 * 1000
  let recoveredCount = 0
  if (!isReadOnlyViewer && !isSessionLocked(id) && !isSessionRunning(id)) {
    const stuckTasks = await prisma.task.findMany({
      where: {
        sessionId: id,
        status: 'in_progress',
        updatedAt: { lt: new Date(Date.now() - STUCK_THRESHOLD_MS) },
      },
      select: { id: true },
    })
    if (stuckTasks.length > 0) {
      const stuckIds = stuckTasks.map(t => t.id)
      const inProgRes = await prisma.task.updateMany({
        // §3.2: status 前置条件——findMany 与 updateMany 之间执行流可能已把任务写 completed，
        // 无条件重置会丢结果 + 造成 DB pending / 内存 completed 漂移（审查抓出）
        where: { id: { in: stuckIds }, status: 'in_progress' },
        data: { status: 'pending' },
      })
      if (inProgRes.count > 0) {
        for (const task of session.tasks) {
          if (stuckIds.includes(task.id) && task.status === 'in_progress') task.status = 'pending'
        }
        recoveredCount += inProgRes.count
      }
    }

    const stuckReviewing = (session.tasks || []).filter(t => {
      if (t.status !== 'reviewing' || !t.updatedAt) return false
      return new Date(t.updatedAt).getTime() < Date.now() - STUCK_THRESHOLD_MS
    })
    if (stuckReviewing.length > 0) {
      const revIds = stuckReviewing.map(t => t.id)
      const revRes = await prisma.task.updateMany({
        where: { id: { in: revIds }, status: 'reviewing' },
        data: { status: 'pending' },
      })
      if (revRes.count > 0) {
        for (const task of session.tasks) {
          if (revIds.includes(task.id) && task.status === 'reviewing') task.status = 'pending'
        }
        recoveredCount += revRes.count
      }
    }
  }

  const isRunning = isSessionLocked(id) || isSessionRunning(id)
  let pendingPermissions: Array<{
    requestId: string
    agentId: string
    toolName: string
    toolInput: Record<string, unknown>
  }> = []
  if (isRunning) {
    try {
      const { processRegistry } = await import('@/lib/adapter/process-registry')
      if (typeof processRegistry.getPendingPermissionsByOwnerSession === 'function') {
        pendingPermissions = processRegistry.getPendingPermissionsByOwnerSession(id).map(p => ({
          requestId: p.requestId,
          agentId: p.agentId,
          toolName: p.toolName,
          toolInput: p.toolInput,
        }))
      }
    } catch {
      // ignore registry read errors
    }
  }

  // decisionTrace 已由 findUnique omit 排除（P4 T5 审查整改: 同 class 泄漏面全收敛——GET/PUT/list 三处）
  return NextResponse.json({
    ...session,
    recoveredTaskCount: recoveredCount,
    isRunning,
    pendingPermissions,
  })
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  let body: Record<string, unknown>
  try {
    const parsed = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const { projectDir } = body
  if (projectDir !== undefined) {
    if (typeof projectDir !== 'string') {
      return NextResponse.json({ error: 'projectDir must be a string' }, { status: 400 })
    }
    if (hasLoneSurrogates(projectDir)) {
      return NextResponse.json({ error: '项目目录包含无效编码，请使用 UTF-8 编码发送请求' }, { status: 400 })
    }
  }
  if (body.isPinned !== undefined && typeof body.isPinned !== 'boolean') {
    return NextResponse.json({ error: 'isPinned must be a boolean' }, { status: 400 })
  }
  if (body.isArchived !== undefined && typeof body.isArchived !== 'boolean') {
    return NextResponse.json({ error: 'isArchived must be a boolean' }, { status: 400 })
  }

  // projectDir changes race with review actions; hold the same session lock.
  let release: (() => void) | undefined
  if (projectDir !== undefined) {
    try {
      release = await acquireSessionLock(id)
    } catch {
      return NextResponse.json({ error: 'SESSION_BUSY' }, { status: 429 })
    }
  }
  try {
    return await updateSession(id, body)
  } finally {
    release?.()
  }
}

async function updateSession(id: string, body: Record<string, unknown>) {
  const { title, projectDir, permissionMode, isPinned, isArchived } = body
  if (projectDir !== undefined && isU14Enabled()) {
    try {
      const meta = readMeta(id, getWorkspaceRoot())
      const boundDir = typeof meta.operation?.projectDir === 'string' ? meta.operation.projectDir : meta.projectDir
      if (typeof projectDir === 'string' && boundDir && !samePath(projectDir, boundDir)) {
        return NextResponse.json({
          error: 'PROJECT_BOUND',
          message: `该会话的隔离工作区绑定在 ${boundDir}，只能改回该目录；如需换项目请新建会话`,
        }, { status: 409 })
      }
    } catch { /* no workspace yet */ }
  }
  if (permissionMode !== undefined && !isPermissionMode(permissionMode)) {
    return NextResponse.json({ error: 'permissionMode must be default or auto' }, { status: 400 })
  }
  let normalizedTitle: string | undefined
  if (title !== undefined) {
    if (typeof title !== 'string') {
      return NextResponse.json({ error: 'title must be a string' }, { status: 400 })
    }
    normalizedTitle = title.trim()
    if (!normalizedTitle) {
      return NextResponse.json({ error: 'title cannot be empty' }, { status: 400 })
    }
    if (Array.from(normalizedTitle).length > 120) {
      return NextResponse.json({ error: 'title is too long (max 120 characters)' }, { status: 400 })
    }
    if (hasLoneSurrogates(normalizedTitle)) {
      return NextResponse.json({ error: '标题包含无效编码，请使用 UTF-8 编码发送请求' }, { status: 400 })
    }
  }
  const data: Record<string, unknown> = {}
  if (normalizedTitle !== undefined) data.title = normalizedTitle
  if (projectDir !== undefined) data.projectDir = projectDir
  if (permissionMode !== undefined) data.permissionMode = permissionMode
  if (isPinned !== undefined) data.isPinned = isPinned
  if (isArchived !== undefined) data.isArchived = isArchived
  const session = await prisma.session.update({
    where: { id },
    data,
    // P4 T5 审查整改: PUT 返回体同样排除 decisionTrace（前端 PUT 调用方不消费响应体,泄漏无益）
    omit: { decisionTrace: true },
  })
  return NextResponse.json(session)
}

/**
 * Never delete a workspace that still holds an unfinished review operation or
 * unreadable recovery metadata — that would destroy the journal and backups
 * needed to repair project files. This check is independent of the current
 * AGENTHUB_U14_ISOLATION value: a workspace created while the flag was on still
 * needs its recovery data after the flag is switched off.
 */
function workspaceDeleteBlock(id: string) {
  try {
    const metaPath = getWorkspacePaths(id, getWorkspaceRoot()).metaPath
    if (!existsSync(metaPath)) return null
    const meta = readMeta(id, getWorkspaceRoot())
    if (!meta.operation || meta.operation.stage === 'done') return null
    return NextResponse.json({
      error: 'OPERATION_PENDING',
      message: '该会话有未完成的审查操作，请先恢复（重启服务）后再删除',
    }, { status: 409 })
  } catch {
    return NextResponse.json({
      error: 'WORKSPACE_META_UNREADABLE',
      message: '隔离工作区元数据不可读，已拒绝删除以保留恢复现场',
    }, { status: 409 })
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  // ❌-3 修复:删 session 前先查 projectDir,以便清理影子 git 目录
  // 防止 .agenthub/shadow-git/{sessionId}/ 在用户 projectRoot 下永久驻留
  const sess = await prisma.session.findUnique({
    where: { id },
    select: { projectDir: true },
  })
  if (!sess) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  // Fast-fail before cancelling processes. The same check runs again after the
  // execution lock is released: Accept may have been interrupted while waiting.
  const blockedBeforeStop = workspaceDeleteBlock(id)
  if (blockedBeforeStop) return blockedBeforeStop

  // 删除 = 标记 deleting → 取消 → 阻止重建 → 杀并等待真实退出 → 等业务 finally → 再删数据。
  // 任一步未确认都返回 409/500，不删 DB，避免“进程还在写、记录已消失”。
  // deleting 必须在取消前建立，并保持到 DB 删除完成；失败路径由 finally 清理以便重试。
  // F5: 同一 session 的并发 DELETE 只允许第一个持有 deleting。第二个若继续走并失败，
  // 其 finally 会清掉第一个的公共标记，随后 stop 会误清取消标记并放行新执行。
  if (isSessionDeleting(id)) {
    return NextResponse.json({ error: '会话正在删除中，请稍后重试' }, { status: 409 })
  }
  markSessionDeleting(id)
  let deleteLock: (() => void) | undefined
  try {
    requestSessionCancel(id)
    const { processRegistry } = await import('@/lib/adapter/process-registry')
    const kill = await processRegistry.cancelByOwnerSession(id, { graceMs: 5_000, forceMs: 5_000 })
    const unlocked = await waitForSessionUnlock(id, 30_000)
    if (kill.unconfirmed.length > 0 || !unlocked) {
      return NextResponse.json(
        {
          error: '会话仍在停止中，未删除',
          total: kill.total,
          exited: kill.exited,
          unconfirmed: kill.unconfirmed,
          unlocked,
        },
        { status: 409 },
      )
    }

    // Hold the same lock as Accept/Reject/Rollback while deleting. This closes
    // the check-then-act window: an action that passed its deleting guard before
    // markSessionDeleting either holds the lock (we waited above) or blocks here.
    try {
      deleteLock = await acquireSessionLock(id)
    } catch {
      return NextResponse.json({
        error: 'SESSION_BUSY',
        message: '会话仍在执行，未删除',
      }, { status: 409 })
    }

    // An Accept/Reject/Rollback may have written its journal while DELETE was
    // waiting for the lock. Check again before any irreversible cleanup.
    const blockedAfterUnlock = workspaceDeleteBlock(id)
    if (blockedAfterUnlock) return blockedAfterUnlock

    // Clean up attachment files before deleting session (cascade deletes DB records)
    const attachments = await prisma.attachment.findMany({
      where: { sessionId: id },
      select: { path: true },
    })
    await cleanupAttachmentFiles(attachments)

    // ❌-3: 清影子 git。失败不阻塞删除(用户已选择删 session)
    if (sess.projectDir) {
      try {
        cleanupShadowGit(sess.projectDir, id)
      } catch (e) {
        console.warn(`[DELETE /sessions/${id}] cleanupShadowGit 失败,目录可能需手动清理:`, e)
      }
    }

    // Remove the isolated workspace if one exists, even when the U14 flag is now
    // off, so an old workspace is not orphaned after its session row disappears.
    try {
      await destroySessionWorkspace({ sessionId: id, workspaceRoot: getWorkspaceRoot(), retryDelaysMs: [] })
    } catch (e) {
      // A journal may have appeared after the check above, or metadata may
      // have become unreadable. Keep the DB row so recovery remains possible.
      const blockedDuringCleanup = workspaceDeleteBlock(id)
      if (blockedDuringCleanup) return blockedDuringCleanup
      console.warn(`[DELETE /sessions/${id}] destroySessionWorkspace 失败,启动时会重试:`, e)
    }

    await prisma.session.delete({ where: { id } })
    clearEventLogSession(id)
    sessionEventBus.clearRecentTerminal(id)
    clearSessionCancel(id)
    return NextResponse.json({ success: true })
  } finally {
    // 成功时此时 DB 已删、取消标记已清；失败时保留取消标记（防止旧进程重建），
    // 但必须清 deleting，否则该会话无法重试删除、stop 也会永远认为它在删除中。
    deleteLock?.()
    clearSessionDeleting(id)
  }
}
