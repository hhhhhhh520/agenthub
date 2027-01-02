/**
 * Wall-clock timeout for async generators (adapter.send()).
 *
 * withTimeout wraps an AsyncIterable with a deadline. If the source
 * doesn't complete within timeoutMs, it throws TimeoutError after
 * calling onTimeout for cleanup (e.g. killing the CLI process).
 */

/** 清理回调自身的硬上限：onTimeout 里的 kill/wait 再慢，也不能让超时语义无限挂起。 */
export const CLEANUP_TIMEOUT_MS = 10_000

async function runCleanupBounded(
  fn: () => Promise<void>,
  timeoutMs: number,
  label = 'cleanup',
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      fn(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[withTimeout] ${label} exceeded ${timeoutMs}ms; timeout still wins`)
          resolve()
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export class TimeoutError extends Error {
  constructor(
    public readonly timeoutMs: number,
    public readonly functionName: string,
  ) {
    super(`[${functionName}] 超时 ${Math.round(timeoutMs / 1000)}s`)
    this.name = 'TimeoutError'
  }
}

export async function* withTimeout<T>(
  source: AsyncIterable<T>,
  timeoutMs: number,
  options?: { onTimeout?: () => Promise<void>; cleanupTimeoutMs?: number },
): AsyncIterable<T> {
  const deadline = Date.now() + timeoutMs
  const iterator = source[Symbol.asyncIterator]()
  const cleanupCap = options?.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS
  let timedOut = false
  let completed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let onTimeoutPromise: Promise<void> | undefined

  const triggerOnTimeout = () => {
    if (!options?.onTimeout || onTimeoutPromise) return
    onTimeoutPromise = runCleanupBounded(
      options.onTimeout,
      cleanupCap,
      'onTimeout cleanup',
    ).catch((err) => {
      console.warn('[withTimeout] onTimeout cleanup failed:', err instanceof Error ? err.message : err)
    })
  }

  try {
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        timedOut = true
        triggerOnTimeout()
        throw new TimeoutError(timeoutMs, 'withTimeout')
      }

      const result = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            // R1/Round 5: 先不可逆地结算超时，再启动清理（finally 会等待其有界收敛）。
            reject(new TimeoutError(timeoutMs, 'withTimeout'))
            triggerOnTimeout()
          }, remaining)
        }),
      ])

      // 正常完成时清除定时器，避免泄漏
      if (timer) { clearTimeout(timer); timer = undefined }

      if (result.done) {
        completed = true
        return
      }
      yield result.value
    }
  } finally {
    if (timer) clearTimeout(timer)
    // Wait for onTimeout cleanup before returning so callers' finally (adapter.close /
    // worktree removal) never race an in-flight terminateByKey.
    if (timedOut && onTimeoutPromise) {
      await onTimeoutPromise
    }
    // Always invoke bounded iterator.return() on any early/error/timeout exit so
    // underlying generators run their finally and release stdout listeners.
    if (!completed && iterator.return) {
      try {
        await runCleanupBounded(
          async () => { await iterator.return!() },
          cleanupCap,
          'iterator.return cleanup',
        )
      } catch (err) {
        console.warn('[withTimeout] iterator.return cleanup failed:', err instanceof Error ? err.message : err)
      }
    }
  }
}

function parseBoundedTimeoutMs(raw: string | undefined, fallbackMs: number, minMs: number, maxMs: number): number {
  if (!raw?.trim()) return fallbackMs
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < minMs || parsed > maxMs) return fallbackMs
  return Math.floor(parsed)
}

/** 超时常量（毫秒） */
export const TIMEOUT = {
  /** 快速 LLM 调用：场景分析、Orchestrator 决策、角色生成、任务拆解 */
  LLM_CALL: 2 * 60 * 1000,
  /** 单个 Agent 任务执行（代码生成、文件编辑） */
  AGENT_TASK: parseBoundedTimeoutMs(process.env.AGENTHUB_AGENT_TASK_TIMEOUT_MS, 15 * 60 * 1000, 1_000, 4 * 60 * 60 * 1000),
  /** 讨论每轮每 Agent */
  DISCUSSION: 3 * 60 * 1000,
  /** 监控/审查调用 */
  MONITORING: 2 * 60 * 1000,
} as const
