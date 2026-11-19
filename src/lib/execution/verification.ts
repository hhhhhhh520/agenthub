import { isSystemTask } from '@/lib/task-board'

export interface VerificationTaskLike {
  id: string
  description: string
  status: string
  result: string | null
}

export interface VerificationGateResult {
  ok: boolean
  failedTaskIds: string[]
  reason?: string
}

/**
 * System verification tasks are natural-language checks. Treat only an
 * explicit pass as success; a missing result, a non-completed task, or a
 * result that says it failed blocks the session from entering done.
 */
export function verificationPassed(result: string | null | undefined): boolean {
  if (!result) return false
  const compact = result.replace(/\s+/g, '')
  const failure = /验证不通过|结论[：:]\s*不通过|存在[^。]{0,16}问题|有[^。]{0,8}问题|未满足|未修复|未通过/.test(compact)
  if (failure) return false
  return compact.includes('验证通过') || compact.includes('全部通过')
}

export function evaluateSystemVerification(tasks: VerificationTaskLike[]): VerificationGateResult {
  const verifyTasks = tasks.filter(t => isSystemTask(t.description))
  if (verifyTasks.length === 0) return { ok: true, failedTaskIds: [] }
  const failed = verifyTasks.filter(t => t.status !== 'completed' || !verificationPassed(t.result))
  return failed.length > 0
    ? { ok: false, failedTaskIds: failed.map(t => t.id), reason: '系统验证未通过或未完成' }
    : { ok: true, failedTaskIds: [] }
}
