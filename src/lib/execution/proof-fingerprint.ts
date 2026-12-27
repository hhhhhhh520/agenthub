/**
 * Normalized Proof-of-Done failure fingerprints and stop-loss classification
 * (Phase 2.10 P0).
 *
 * Same fingerprint on two consecutive proof failures of one task means a
 * correction loop is not converging -> stop and classify (contract gap vs
 * implementation failure) instead of burning the whole batch deadline.
 */
import { createHash } from 'node:crypto'
import type { TaskProof } from '@/lib/services/task-proof'

export type ProofFailureClassification = 'implementation_failure' | 'contract_gap' | 'blocked'

export interface ProofFailureFingerprint {
  fingerprint: string
  classification: ProofFailureClassification
  label: string
  hint: string
}

type FingerprintInput = Pick<
  TaskProof,
  'commands' | 'deliverables' | 'failureReasons' | 'blockedReasons' | 'schema' | 'audit' | 'diffState'
>

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function normalizeCommandName(display: string): string {
  const first = display.trim().split(/\s+/)[0] || 'command'
  return first.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || 'command'
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
}

export function buildProofFailureFingerprintString(proof: FingerprintInput): string {
  const parts = new Set<string>()

  for (const cmd of proof.commands) {
    if (!cmd.required) continue
    if (cmd.timedOut || cmd.exitCode === null || cmd.exitCode !== 0) {
      const exit = cmd.timedOut || cmd.exitCode === null ? 'TIMEOUT' : String(cmd.exitCode)
      parts.add(`cmd:${normalizeCommandName(cmd.command)}:exit=${exit}`)
    }
  }

  const reasonsJoined = proof.failureReasons.join('\n')
  for (const d of proof.deliverables) {
    const pathKey = normalizePath(d.path)
    if (d.required && !d.exists) {
      parts.add(`deliverable:missing:${pathKey}`)
    } else if (
      d.mustChange
      && d.exists
      && !d.changed
      && reasonsJoined.includes(d.path)
    ) {
      parts.add(`deliverable:unchanged:${pathKey}`)
    }
  }

  if (proof.blockedReasons.length > 0) {
    parts.add(`blocked_reason:${shortHash(proof.blockedReasons.join('|').trim().toLowerCase())}`)
  }
  if (proof.schema === 'failed') {
    parts.add('schema:failed')
  }
  if (proof.audit === 'violation') {
    parts.add('audit:violation')
  }
  if (proof.diffState === 'no_change' && /no_change/.test(reasonsJoined)) {
    parts.add('diff:no_change')
  }

  if (parts.size === 0) {
    const fallback = proof.failureReasons.join('|').trim().toLowerCase() || 'unknown'
    parts.add(`proof:${shortHash(fallback)}`)
  }

  return [...parts].sort().join('|')
}

export function computeProofFailureFingerprint(proof: FingerprintInput): ProofFailureFingerprint {
  const fingerprint = buildProofFailureFingerprintString(proof)
  const hasDeliverableGap = /(?:^|\|)(?:deliverable:(?:missing|unchanged):|diff:no_change|schema:failed)/.test(fingerprint)
  const hasCommandFailure = /(?:^|\|)cmd:/.test(fingerprint)

  let classification: ProofFailureClassification
  if (hasDeliverableGap) classification = 'contract_gap'
  else if (hasCommandFailure) classification = 'implementation_failure'
  else if (/(?:^|\|)blocked_reason:/.test(fingerprint)) classification = 'blocked'
  else classification = 'contract_gap'

  if (classification === 'implementation_failure') {
    return {
      fingerprint,
      classification,
      label: '实现故障',
      hint: '同一验收命令连续两次相同退出码，判定为实现故障而非契约缺口；请人工检查测试/代码或更换更强模型后 redo，勿继续空转。',
    }
  }
  if (classification === 'blocked') {
    return {
      fingerprint,
      classification,
      label: '阻塞/契约缺口',
      hint: '同一阻塞原因连续两次出现，判定为外部阻塞或契约缺口；请人工核查阻塞原因、补正任务契约或修复上游后 redo。',
    }
  }
  return {
    fingerprint,
    classification,
    label: '契约/交付缺口',
    hint: '连续两次出现相同交付物/格式缺口，判定为契约缺口（声明文件与实际产出不一致或规格未被任务覆盖）；请补正 declared_files/任务描述或拆分任务后 redo。',
  }
}

/**
 * Count consecutive prior proof failures with the same fingerprint, scanning
 * backwards from the latest proof trace entry. A passing proof or a different
 * fingerprint ends the streak.
 */
export function countConsecutiveSameProofFailures(
  traceRaw: string | null | undefined,
  fingerprint: string,
): number {
  let entries: unknown[] = []
  try {
    const parsed = JSON.parse(traceRaw || '[]')
    entries = Array.isArray(parsed) ? parsed : []
  } catch {
    return 0
  }

  let count = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (!entry || typeof entry !== 'object') continue
    const record = entry as {
      event?: string
      status?: string
      fingerprint?: string
      ok?: boolean
      proof?: { ok?: boolean; fingerprint?: string }
    }
    // Redo / manual rejection / rollback / invalidation resets the consecutive stop-loss streak.
    if (record.event === 'redo') break
    if (
      record.event === 'review'
      && (record.status === 'rejected' || record.status === 'rolled_back' || record.status === 'invalidated')
    ) {
      break
    }
    if (record.event !== 'proof') continue
    const ok = record.proof?.ok ?? record.ok
    if (ok === true) break
    const fp = record.fingerprint ?? record.proof?.fingerprint
    if (fp !== fingerprint) break
    count++
  }
  return count
}
