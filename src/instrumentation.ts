/**
 * Next.js instrumentation hook：server 启动时执行（§3.3 执行中断恢复 reconcile +
 * U14 孤儿工作树回收与中断 Accept/Rollback 崩溃恢复）。
 * best-effort：DB 未就绪（首次启动未 migrate）或单工作区失败均静默跳过，
 * 不阻塞启动。
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  try {
    const { prisma } = await import('@/lib/db')
    const sessions = await prisma.session.findMany({ select: { id: true } })
    const validIds = new Set(sessions.map(s => s.id))

    // §3.3: 中断恢复先于孤儿清扫（状态收敛是廉价 DB 写，先让会话回到可续跑状态）
    try {
      const { reconcileInterruptedSessions } = await import('@/lib/services/reconcile')
      await reconcileInterruptedSessions(validIds)
    } catch {
      // reconcile best-effort：DB 未就绪等情况直接跳过（下次启动重试）
    }

    // U14: clean orphan workspaces and recover interrupted Accept/Rollback operations.
    try {
      const { reconcileU14Workspaces } = await import('@/lib/u14/reconcile')
      await reconcileU14Workspaces(validIds)
    } catch {
      // best-effort
    }
  } catch {
    // 孤儿清扫是 best-effort：DB 未就绪等情况直接跳过
  }
}
