import { pickSensitive } from '@/lib/services/sensitive-paths'

/** 路径归一化：统一斜杠为正斜杠,去除开头 ./,小写比较(Windows 不区分大小写) */
export const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()

export function parseDeclaredFilesForAudit(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** pass/violation 两种归因结果（diff 已成功读取） */
export type AuditChangedFilesResult =
  | { status: 'pass'; changedFiles: string[]; batchDeclared: string[]; batchUndeclared: string[] }
  | { status: 'violation'; changedFiles: string[]; batchDeclared: string[]; batchUndeclared: string[]; sensitiveViolations: string[] }

/**
 * 纯函数：按“任务 declaredFiles 的并集”对已读取的 changedFiles 归责。
 *
 * - 未声明的敏感路径 → violation（任务失败）；
 * - 普通未声明文件 → pass + batchUndeclared（U14 审查阶段隔离）；
 * - 本批所有任务 declaredFiles 都为空 → 跳过普通文件校验（契约 §1.2 b），敏感路径仍拦截。
 */
export function auditChangedFiles(
  changedFiles: string[],
  batchTasks: Array<{ declaredFiles: string }>,
): AuditChangedFilesResult {
  const declaredByNorm = new Map<string, string>()
  for (const task of batchTasks) {
    for (const file of parseDeclaredFilesForAudit(task.declaredFiles)) {
      const norm = normalizePath(file)
      if (!declaredByNorm.has(norm)) declaredByNorm.set(norm, file)
    }
  }
  const batchDeclared = [...declaredByNorm.values()]
  const sensitiveViolations = batchDeclared.length === 0
    ? pickSensitive(changedFiles)
    : pickSensitive(changedFiles.filter(f => !declaredByNorm.has(normalizePath(f))))
  const batchUndeclared = batchDeclared.length === 0
    ? sensitiveViolations
    : changedFiles.filter(f => !declaredByNorm.has(normalizePath(f)))

  if (sensitiveViolations.length > 0) {
    return { status: 'violation', changedFiles, batchDeclared, batchUndeclared, sensitiveViolations }
  }
  return { status: 'pass', changedFiles, batchDeclared, batchUndeclared }
}
