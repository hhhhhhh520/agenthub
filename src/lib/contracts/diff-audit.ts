/**
 * Tri-state classification of workspace/git diff audit results.
 * Shared L0 contract used by Proof of Done (`task-proof.ts`) and legacy quality gates.
 */
export type DiffAuditTriState = 'audit_unavailable' | 'no_change' | 'changed'
