/**
 * Facade for the execution pipeline.
 *
 * The implementation now lives in leaf modules under src/lib/execution/:
 *  - audit.ts          — path normalization, batch audit, legacy cleanup
 *  - trace.ts          — task trace append + trace entry types
 *  - quality-gates.ts  — schema / structured-monitor / LLM review / preflight gates
 *  - pipeline.ts       — handleExecution orchestration
 *
 * These re-exports keep every existing import (API routes, alignment, tests) unchanged.
 */
// Static guard (tests/cli-session-entrypoint-guard.test.ts) requires this facade to
// import the unified cliSessionId-invalidation entry point literally. Keep it as a
// pure re-export: the implementation lives in ../execution/pipeline.
import { invalidateCliSession } from '@/lib/services/cli-session'
export { invalidateCliSession }

import { handleExecution as handleExecutionLegacy } from '../execution/pipeline'
import { handleExecutionU14 } from '../execution/u14-pipeline'
import { isU14Enabled } from '../u14/config'

export async function handleExecution(
  ...args: Parameters<typeof handleExecutionLegacy>
): Promise<ReturnType<typeof handleExecutionLegacy> extends Promise<infer T> ? T : never> {
  return isU14Enabled()
    ? handleExecutionU14(...args)
    : handleExecutionLegacy(...args)
}
export { auditBatchChanges, cleanupUndeclared, normalizePath } from '../execution/audit'
export type { BatchAuditResult } from '../execution/audit'
