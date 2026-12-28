/**
 * 会话级合入就绪度判定（纯函数，服务端 Diff/Accept-All 预览与前端审查弹窗共用）。
 * 防止在执行中途或 verify-* 尚未通过时误点 Accept，导致已合入上游锁死后续自动回退。
 */

export interface ReviewReadinessTaskInput {
  id: string
  status: string
  result?: string | null
}

export interface SessionReviewReadiness {
  phase: string
  hasVerifyTask: boolean
  verificationPassed: boolean | null
  unfinishedTaskCount: number
  isReadyToAccept: boolean
  warningMessage: string | null
}

function isVerifyTaskPassed(task: ReviewReadinessTaskInput): boolean {
  if (task.status !== 'completed') return false
  const lastLine = (task.result || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .pop()
  return lastLine === 'VERIFY_RESULT: PASS'
}

export function evaluateSessionReviewReadiness(input: {
  phase?: string | null
  tasks: ReviewReadinessTaskInput[]
}): SessionReviewReadiness {
  const phase = input.phase || 'idle'
  const tasks = input.tasks || []
  const unfinishedTaskCount = tasks.filter(t => t.status !== 'completed' && t.status !== 'blocked').length
  const verifyTasks = tasks.filter(t => t.id.startsWith('verify-'))
  const hasVerifyTask = verifyTasks.length > 0
  const verificationPassed = hasVerifyTask ? verifyTasks.every(isVerifyTaskPassed) : null

  const isReadyToAccept = phase === 'done' && unfinishedTaskCount === 0 && verificationPassed !== false

  let warningMessage: string | null = null
  if (!isReadyToAccept) {
    if (hasVerifyTask && verificationPassed === false) {
      warningMessage = '系统校验（verify-*）尚未通过。现在提前合入后，若后续联调发现接口偏差，系统无法自动回退已合入的上游任务（需手动回滚）。'
    } else if (unfinishedTaskCount > 0 || phase === 'execution') {
      warningMessage = `当前仍有 ${Math.max(1, unfinishedTaskCount)} 项任务未完成。提前合入后若下游联调失败，系统无法自动回退已合入的上游任务。`
    } else {
      warningMessage = '当前会话尚未进入完成态，建议等待全部任务和系统校验结束后再合入。'
    }
  }

  return {
    phase,
    hasVerifyTask,
    verificationPassed,
    unfinishedTaskCount,
    isReadyToAccept,
    warningMessage,
  }
}
