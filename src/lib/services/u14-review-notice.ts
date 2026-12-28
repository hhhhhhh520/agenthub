import { prisma } from '@/lib/db'
import { isU14Enabled } from '@/lib/contracts/workspace-config'
import { parseReviewState } from '@/lib/u14/review'

export interface U14NoticeSender {
  (data: { agentId: string; type: string; content: string }): void
}

/**
 * When U14 isolation is enabled and the session still has completed tasks whose
 * diffs have not been accepted yet (`review.status === 'pending'`), emit a
 * non-blocking reminder before direct `@Agent` chat or `delegateToAgent` writes
 * directly into `projectDir`.
 */
export async function warnIfPendingU14Review(
  sessionId: string,
  sendEvent: U14NoticeSender,
): Promise<boolean> {
  if (!isU14Enabled()) return false
  if (typeof prisma.task?.findMany !== 'function') return false
  try {
    const completed = await prisma.task.findMany({
      where: { sessionId, status: 'completed' },
      select: { id: true, trace: true, workspacePath: true },
    })
    if (!Array.isArray(completed) || completed.length === 0) return false
    const pendingCount = completed.filter(
      t => parseReviewState(t.trace, { hasWorkspace: !!t.workspacePath })?.status === 'pending',
    ).length
    if (pendingCount === 0) return false
    sendEvent({
      agentId: 'orchestrator',
      type: 'text',
      content: `[提醒] 当前会话仍有 ${pendingCount} 个已完成任务待在右侧栏 Accept 合入项目目录；直连对话将直接作用于工作目录，后续合入 Diff 时可能产生冲突。`,
    })
    return true
  } catch {
    return false
  }
}
