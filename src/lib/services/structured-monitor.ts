/**
 * §3.4 monitoring 结构化——信号层纯函数。
 * 结构化监控为固定生产逻辑（结构化 correction 直接触发纠偏，pass 时 legacy 管线继续跑 LLM 审查）。
 *
 * 信号定义：
 *   S1 declared_files_untouched——declaredFiles 非空且声明∩实际变更为空（声称完成但无产出）。
 *      防御：仅当 changedFiles.length > 0 时判定——batch diff 整体为空可能是快照链路故障
 *      而非任务没产出，避免系统性误报（ISSUE-011 F3 记录过 batch 快照差异的已知限制）。
 *   S2 output_schema_violation——validateAgainstSchema 不通过（no-json/parse-error/missing-fields；
 *      no-schema = 未声明 schema，不参与）。
 *
 * 纯函数，不写库不调 LLM。
 */

import type { DiffAuditTriState } from '@/lib/contracts/diff-audit'
import type { SchemaValidationResult } from '@/lib/services/schema-validator'

export type { DiffAuditTriState }

export interface MonitorSignal {
  kind: 'declared_files_untouched' | 'output_schema_violation'
  detail: string
}

export interface StructuredMonitorInput {
  declaredFiles: string[]
  /** batch 级 shadow-git 快照差异或 task commit diff */
  changedFiles: string[]
  /** validateAgainstSchema 的结果（execution.ts 已算好，传入避免重复校验） */
  schemaCheck: SchemaValidationResult
  /** Phase 2.9 空 diff 三态：显式区分审计不可用 vs 真实零变更 vs 有变更 */
  diffState?: DiffAuditTriState
  /** Phase 2.9 契约级零变更许可：为 false 时，no_change 不再跳过 S1 */
  allowNoChange?: boolean
  /** Phase 2.9 schema 校验模式：soft/none 时 S2 绝不触发硬纠偏，避免架空 TaskContract */
  schemaMode?: 'hard' | 'soft' | 'none'
}

export interface StructuredMonitorVerdict {
  verdict: 'pass' | 'correction' | 'audit_unavailable'
  signals: MonitorSignal[]
}

/** S1/S2 判定：支持 Phase 2.9 空 diff 三态，命中任一信号 → correction */
export function structuredMonitorVerdict(input: StructuredMonitorInput): StructuredMonitorVerdict {
  const signals: MonitorSignal[] = []
  const { declaredFiles, changedFiles, schemaCheck, diffState, allowNoChange, schemaMode } = input

  if (diffState === 'audit_unavailable') {
    return { verdict: 'audit_unavailable', signals: [] }
  }

  const normalize = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()

  if (diffState === 'no_change' || (diffState === undefined && allowNoChange === false && changedFiles.length === 0)) {
    if (declaredFiles.length > 0 && !allowNoChange) {
      signals.push({ kind: 'declared_files_untouched', detail: declaredFiles.join(', ') })
    }
  } else if (declaredFiles.length > 0 && changedFiles.length > 0 && !allowNoChange) {
    // S1：git-truth 完成性——声明了文件、diff 非空、但声明∩变更=空
    const changedSet = new Set(changedFiles.map(normalize))
    const touched = declaredFiles.filter(f => changedSet.has(normalize(f)))
    if (touched.length === 0) {
      signals.push({ kind: 'declared_files_untouched', detail: declaredFiles.join(', ') })
    }
  }

  // S2：outputSchema 校验失败（no-schema = 未声明，不参与；schemaMode 为 soft/none 时只警告或跳过，不触发纠偏）
  const enforceSchemaCorrection = schemaMode === undefined || schemaMode === 'hard'
  if (enforceSchemaCorrection && !schemaCheck.valid && schemaCheck.status !== 'no-schema') {
    signals.push({ kind: 'output_schema_violation', detail: schemaCheck.message })
  }

  return { verdict: signals.length > 0 ? 'correction' : 'pass', signals }
}

/** 信号 → 纠偏 prompt 摘要（correctionNote 风格，LLM 第二道 / trace 事件共用） */
export function describeSignal(signal: MonitorSignal): string {
  if (signal.kind === 'declared_files_untouched') {
    return `声明的产出文件（${signal.detail}）在 git 快照中未变更——任务声称完成但无文件产出`
  }
  return `产出物未通过声明的字段校验：${signal.detail}`
}
