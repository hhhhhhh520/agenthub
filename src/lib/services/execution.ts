/**
 * Public facade for the isolated U14 execution pipeline.
 *
 * Keeps existing callers (`alignment`, `chat-router`, API routes, tests) wired to
 * `handleExecution` while the implementation lives in `src/lib/execution/u14-pipeline.ts`.
 */
// Static guard (tests/cli-session-entrypoint-guard.test.ts) requires this facade to
// import the unified cliSessionId-invalidation entry point literally.
import { invalidateCliSession } from '@/lib/services/cli-session'
export { invalidateCliSession }

export { handleExecutionU14 as handleExecution } from '../execution/u14-pipeline'
export { auditChangedFiles, normalizePath, parseDeclaredFilesForAudit } from '../execution/audit'
export type { AuditChangedFilesResult } from '../execution/audit'
