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

  // The final conclusion wins over per-item "语法通过" in the body. A result
  // like "单项语法验证通过。最终结论：失败..." must not pass.
  const conclusions = [...compact.matchAll(/(?:最终结论|结论)[：:]([^。；;\n]{1,100})/g)]
  if (conclusions.length > 0) {
    const conclusion = conclusions[conclusions.length - 1][1].replace(/[*`_]/g, '')
    if (/^(失败|不通过|未通过|不可用|未满足|有问题|验证不通过)/.test(conclusion)) return false
    if (/^(通过|成功|可用|满足|验证通过|全部通过)/.test(conclusion)) return true
    // Ambiguous explicit conclusion: fail closed.
    return false
  }

  const failure = /验证不通过|存在[^。]{0,16}问题|有[^。]{0,8}问题|未满足|未修复|未通过/.test(compact)
  if (failure) return false
  return compact.includes('验证通过') || compact.includes('全部通过')
}

/** Generated verification tasks have a stable `verify-` id; description is editable. */
export function isVerificationTaskId(id: string): boolean {
  return id.startsWith('verify-')
}

export function evaluateSystemVerification(tasks: VerificationTaskLike[]): VerificationGateResult {
  const verifyTasks = tasks.filter(t => isVerificationTaskId(t.id))
  if (verifyTasks.length === 0) return { ok: true, failedTaskIds: [] }
  const failed = verifyTasks.filter(t => t.status !== 'completed' || !verificationPassed(t.result))
  return failed.length > 0
    ? { ok: false, failedTaskIds: failed.map(t => t.id), reason: '系统验证未通过或未完成' }
    : { ok: true, failedTaskIds: [] }
}
