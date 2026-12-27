/**
 * Pure classifier for runtime-transient task failures (Phase 2.10 follow-up).
 *
 * Only explicit runtime interruptions are retryable incrementally. Proof/schema
 * failures, sensitive-path violations, contract/capability errors, same-cause
 * stop-loss, and maxCorrections exhaustion must never be classified here.
 */
export type TransientRuntimeFailureKind = 'acp_idle_timeout' | 'task_timeout' | 'acp_process_exit'

export interface TransientRuntimeFailure {
  kind: TransientRuntimeFailureKind
  label: string
}

const TRANSIENT_PATTERNS: Array<{ kind: TransientRuntimeFailureKind; label: string; re: RegExp }> = [
  { kind: 'acp_idle_timeout', label: 'ACP 空闲无输出超时', re: /ACP 无输出超过\s*\d+\s*ms/ },
  { kind: 'task_timeout', label: '单任务执行超时', re: /\[withTimeout\]\s*超时\s*\d+\s*s/ },
  { kind: 'acp_process_exit', label: 'ACP 进程异常退出', re: /ACP 进程退出\s+code=/ },
]

const NON_TRANSIENT_RE = /敏感路径越界|契约校验失败|能力校验(?:拒绝|失败)|同因止损|纠偏重试已达上限|纠偏次数已达上限|工作区不可用|max_corrections|PLAN_INVALID|CAPABILITY_MISMATCH|Proof of Done 未通过/

export function classifyTransientRuntimeFailure(reason: string | null | undefined): TransientRuntimeFailure | null {
  const text = String(reason || '').trim()
  if (!text) return null
  if (NON_TRANSIENT_RE.test(text)) return null
  for (const pattern of TRANSIENT_PATTERNS) {
    if (pattern.re.test(text)) return { kind: pattern.kind, label: pattern.label }
  }
  return null
}

/** Last `event: 'error'` trace message, used to classify a previously failed task. */
export function lastTraceErrorMessage(trace: string | null | undefined): string {
  let entries: unknown[] = []
  try {
    entries = JSON.parse(trace || '[]')
  } catch {
    return ''
  }
  if (!Array.isArray(entries)) return ''
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { event?: unknown; message?: unknown } | null
    if (entry && typeof entry === 'object' && entry.event === 'error' && typeof entry.message === 'string') {
      return entry.message
    }
  }
  return ''
}

export function buildTransientInterruptionNote(reason: string, failure: TransientRuntimeFailure): string {
  const compactReason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 240)
  return `上次因运行超时/断流中断（${failure.label}），请先检查工作区现有改动与测试状态，只补完剩余项并立刻通过验收命令收工，不要推倒重写。中断原因：${compactReason}`
}
