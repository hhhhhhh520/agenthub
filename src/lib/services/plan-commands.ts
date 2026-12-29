/**
 * Plan Compiler acceptance-command normalization & binary allowlist.
 *
 * Extracted from `plan-compiler.ts` to keep single-file line counts safely
 * below the 800-line ceiling while expanding Monorepo tool support
 * (`turbo`, `nx`, `make`).
 */
import { isAbsolute } from 'node:path'
import type { RawPlanCommand } from '@/lib/contracts/plan-schema'
import type { TaskContractCommand } from '@/lib/contracts/task-contract'

export interface PlanCommandError {
  code: 'UNSAFE_ACCEPTANCE_COMMAND'
  taskId?: string
  message: string
}

export const ALLOWED_COMMAND_BINARIES = new Set([
  'pytest',
  'python',
  'python3',
  'py',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'vitest',
  'jest',
  'tsc',
  'eslint',
  'biome',
  'ruff',
  'turbo',
  'nx',
  'make',
  'uv',
  'cargo',
  'go',
  'dotnet',
])

export function isSafeRelativeCwd(cwd: string): boolean {
  const trimmed = cwd.trim()
  if (!trimmed || trimmed === '.') return true
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return false
  }
  const parts = trimmed.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.every(p => p !== '..')
}

export function tokenizeCommandString(raw: string): { command: string; args: string[] } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Reject shell chaining / redirection operators inside string shorthand.
  if (/[;&|`$<>\r\n]/.test(trimmed)) return null
  const tokens = trimmed.match(/(?:"[^"]*"|'[^']*'|\S+)/g)
  if (!tokens || tokens.length === 0) return null
  const clean = tokens.map(t => t.replace(/^["']|["']$/g, ''))
  return { command: clean[0], args: clean.slice(1) }
}

export function normalizePlanCommands(
  rawCommands: Array<string | RawPlanCommand> | undefined,
  taskLabel: string,
): { commands: TaskContractCommand[]; errors: PlanCommandError[] } {
  const errors: PlanCommandError[] = []
  if (!rawCommands || rawCommands.length === 0) return { commands: [], errors }
  const commands: TaskContractCommand[] = []
  for (const item of rawCommands) {
    let cwd = '.'
    let command = ''
    let args: string[] = []
    let timeoutMs = 120_000
    let required = true

    if (typeof item === 'string') {
      const parsed = tokenizeCommandString(item)
      if (!parsed) {
        errors.push({
          code: 'UNSAFE_ACCEPTANCE_COMMAND',
          taskId: taskLabel,
          message: `任务 ${taskLabel} 的验收命令不合法或包含禁止的 shell 操作符：${item}`,
        })
        continue
      }
      command = parsed.command
      args = parsed.args
    } else if (item && typeof item === 'object' && typeof item.command === 'string') {
      cwd = item.cwd?.trim() || '.'
      if (Array.isArray(item.args)) {
        command = item.command.trim()
        args = item.args.map(a => String(a))
        const isProcessExec = command === process.execPath
        const badCmd = !command
          || /[;&|`$<>\r\n\0]/.test(command)
          || (!isProcessExec && /\s/.test(command))
        const badArgs = args.some(a => /[;&|`$<>\r\n\0]/.test(a))
        if (badCmd || badArgs) {
          errors.push({
            code: 'UNSAFE_ACCEPTANCE_COMMAND',
            taskId: taskLabel,
            message: `任务 ${taskLabel} 的验收命令或参数包含禁止的 shell 操作符或控制字符：${command}`,
          })
          continue
        }
      } else {
        const parsed = tokenizeCommandString(item.command)
        if (!parsed) {
          errors.push({
            code: 'UNSAFE_ACCEPTANCE_COMMAND',
            taskId: taskLabel,
            message: `任务 ${taskLabel} 的验收命令不合法：${item.command}`,
          })
          continue
        }
        command = parsed.command
        args = parsed.args
      }
      if (typeof item.timeoutMs === 'number' && item.timeoutMs > 0) {
        timeoutMs = Math.min(item.timeoutMs, 10 * 60 * 1000)
      }
      if (typeof item.required === 'boolean') required = item.required
    } else {
      errors.push({
        code: 'UNSAFE_ACCEPTANCE_COMMAND',
        taskId: taskLabel,
        message: `任务 ${taskLabel} 的验收命令格式无效`,
      })
      continue
    }

    if (!isSafeRelativeCwd(cwd)) {
      errors.push({
        code: 'UNSAFE_ACCEPTANCE_COMMAND',
        taskId: taskLabel,
        message: `任务 ${taskLabel} 的验收命令 cwd 越界（必须为工作区内相对路径）：${cwd}`,
      })
      continue
    }

    const baseBin = command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
    const isProcessExec = command === process.execPath
    if (!isProcessExec && !ALLOWED_COMMAND_BINARIES.has(baseBin)) {
      errors.push({
        code: 'UNSAFE_ACCEPTANCE_COMMAND',
        taskId: taskLabel,
        message: `任务 ${taskLabel} 的验收命令程序不在允许白名单内：${command}`,
      })
      continue
    }

    commands.push({ cwd, command, args, timeoutMs, required })
  }
  return { commands, errors }
}
