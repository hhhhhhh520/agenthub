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
}

export function lastCorrectionMessage(trace: string | null | undefined): string | null {
  let entries: unknown[] = []
  try {
    entries = JSON.parse(trace || '[]')
  } catch {
    return null
  }
  const corrections = entries.filter(
    (entry): entry is TraceLike => !!entry && typeof entry === 'object' && (entry as TraceLike).event === 'correction',
  )
  const last = corrections[corrections.length - 1]
  return last?.message?.trim() || null
}

export function buildTaskAttemptDescription(task: TaskRetrySource): string {
  if ((task.correctionCount ?? 0) <= 0) return task.description
  const note = lastCorrectionMessage(task.trace)
  if (!note) return task.description
  return `[上次问题] ${note}\n请避免重复此错误。\n\n${task.description}`
}
