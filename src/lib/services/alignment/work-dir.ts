import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 为对齐阶段（PM 确认 / 架构拆解 / 智能体问答）解析安全工作目录。
 * 绝不回落到 `process.cwd()`（AgentHub 自身源码仓库），避免对齐阶段误读平台源码。
 */
export function resolveAlignmentWorkDir(sessionId: string, projectDir?: string | null): string {
  const trimmed = projectDir?.trim()
  if (trimmed) return trimmed
  const scratchDir = join(tmpdir(), 'agenthub-scratch', sessionId)
  mkdirSync(scratchDir, { recursive: true })
  return scratchDir
}
