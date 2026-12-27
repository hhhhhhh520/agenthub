/**
 * Shared retry-input builder for both execution pipelines (legacy + U14).
 *
 * A corrected task must carry the previous correction note into the next Agent
 * call; otherwise the Agent has no idea what to fix and repeats the same
 * output. This is the input-side half of the correction contract.
 */
export interface TaskRetrySource {
  description: string
  correctionCount?: number | null
  trace?: string | null
}

interface TraceLike {
  event?: string
  message?: string
  mode?: string
}

function lastCorrectionEntry(trace: string | null | undefined): TraceLike | null {
  let entries: unknown[] = []
  try {
    entries = JSON.parse(trace || '[]')
  } catch {
    return null
  }
  if (!Array.isArray(entries)) return null
  const corrections = entries.filter(
    (entry): entry is TraceLike => !!entry && typeof entry === 'object' && (entry as TraceLike).event === 'correction',
  )
  return corrections[corrections.length - 1] ?? null
}

export function lastCorrectionMessage(trace: string | null | undefined): string | null {
  return lastCorrectionEntry(trace)?.message?.trim() || null
}

export function buildTaskAttemptDescription(task: TaskRetrySource): string {
  if ((task.correctionCount ?? 0) <= 0) return task.description
  const entry = lastCorrectionEntry(task.trace)
  const note = entry?.message?.trim()
  if (!note) return task.description
  const prefix = entry?.mode === 'incremental'
    ? '[增量修复] 保留上次工作区改动，只修复以下问题，不要推倒重来。\n'
    : ''
  return `${prefix}[上次问题] ${note}\n请避免重复此错误。\n\n${task.description}`
}
