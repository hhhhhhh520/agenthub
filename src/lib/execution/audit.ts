import * as fs from 'fs'
import * as path from 'path'

import { getChangedFilesDetailed, type GitEvidence } from '@/lib/services/shadow-git'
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

export type BatchAuditResult =
  | { status: 'unavailable'; reason: string }
  | AuditChangedFilesResult

/**
 * 纯函数：按“本批所有任务 declaredFiles 的并集”对已读取的 changedFiles 归责。
 *
 * - 未声明的敏感路径 → violation（整批失败）；
 * - 普通未声明文件 → pass + batchUndeclared（只告警，不删除共享目录文件）；
 * - 本批所有任务 declaredFiles 都为空 → 跳过文件校验（契约 §1.2 b），batchUndeclared 强制为空。
 *
 * 抽成纯函数供 U14 隔离工作区复用；调用方负责 diff 读取（见 auditBatchChanges）。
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

/**
 * 批次级文件审计：一次 diff 结果按“本批所有任务 declaredFiles 的并集”归责。
 *
 * - diff 读取失败 → unavailable，调用方必须整批失败且禁止发布 result/completed；
 * - 未声明的敏感路径 → violation，整批失败；
 * - 普通未声明文件 → pass + batchUndeclared（只告警，不删除共享目录文件）；
 * - 本批所有任务 declaredFiles 都为空 → 跳过文件校验（契约 §1.2 b）。
 */
export function auditBatchChanges(
  projectRoot: string,
  sessionId: string,
  before: Set<string> | GitEvidence,
  batchTasks: Array<{ declaredFiles: string }>,
): BatchAuditResult {
  const changed = getChangedFilesDetailed(projectRoot, sessionId, before)
  if (!changed.ok) return { status: 'unavailable', reason: changed.reason }

  return auditChangedFiles(changed.files, batchTasks)
}

function realPathOrResolved(p: string): string {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

function isSameOrInside(candidate: string, base: string): boolean {
  const normalizeCase = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p
  const c = normalizeCase(candidate)
  const b = normalizeCase(base)
  const prefix = b.endsWith(path.sep) ? b : b + path.sep
  return c === b || c.startsWith(prefix)
}

/**
 * 退役中的隔离工作区清理原语。
 *
 * @deprecated 生产执行路径已改为“只告警、不删除”。本函数仅供 U14 隔离工作区
 * 复用；保留是因为 8 个旧测试编码了“保护其他批次文件/清空 undeclared”的不变量，
 * 删除前应先把这些不变量迁进 U14 设计。见 docs/design/legacy-inventory.md。
 *
 * 安全护栏：projectRoot 必须与 sharedProjectDir 完全分离（不能相等、不能互为祖先/
 * 子目录），且 projectRoot 自身不能是 symlink/junction。共享 projectDir 内调用会
 * 直接抛错，避免误删用户/其他会话文件。
 *
 * @returns cleanedCount: 已清理文件数, protectedCount: 受保护文件数
 */
export function cleanupUndeclared(
  undeclared: string[],
  otherDeclaredFiles: string[],
  projectRoot: string,
  sharedProjectDir: string,
): { cleanedCount: number; protectedCount: number } {
  const isolatedRoot = realPathOrResolved(projectRoot)
  const sharedRoot = realPathOrResolved(sharedProjectDir)
  try {
    if (fs.lstatSync(path.resolve(projectRoot)).isSymbolicLink()) {
      throw new Error('cleanupUndeclared 拒绝 symlink/junction 作为清理根')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (isSameOrInside(isolatedRoot, sharedRoot) || isSameOrInside(sharedRoot, isolatedRoot)) {
    throw new Error('cleanupUndeclared 拒绝在共享项目目录内清理；请传入独立工作区根')
  }

  const otherDeclared = new Set(otherDeclaredFiles.map(normalizePath))
  let cleanedCount = 0
  let protectedCount = 0

  for (const file of undeclared) {
    if (otherDeclared.has(normalizePath(file))) {
      protectedCount++
    } else {
      const fullPath = path.join(projectRoot, file)
      try {
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath)
          cleanedCount++
        }
      } catch (e) {
        console.warn(`[越界清理] 无法删除 ${file}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  // 清空 undeclared，避免监控审查再次看到越界文件触发纠偏重试
  undeclared.splice(0)
  return { cleanedCount, protectedCount }
}
