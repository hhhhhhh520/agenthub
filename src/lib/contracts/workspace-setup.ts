/**
 * Opt-in `.agenthub/workspace.json` worktree setup contract (Phase 2.11 #1).
 *
 * Pure L0 contract module (zero DB / child_process / upper-layer dependencies).
 * Inspired by Vibe Kanban & Conductor: lets Monorepo / brownfield repos declare
 * non-tracked local files to copy into every fresh task worktree (`copyFiles`)
 * and structured setup commands to bootstrap workspace links/builds
 * (`worktreeSetup`) without allowing arbitrary shell injection.
 *
 * Kill switch: `AGENTHUB_WORKTREE_SETUP=off` disables loading completely.
 */
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export interface WorkspaceSetupCommand {
  command: string
  args: string[]
  cwd: string
  timeoutMs: number
}

export interface WorkspaceSetupConfig {
  copyFiles: string[]
  worktreeSetup: WorkspaceSetupCommand[]
  warnings: string[]
}

export const MAX_WORKSPACE_SETUP_FILE_BYTES = 16 * 1024
export const MAX_COPY_FILES = 32
export const MAX_COPY_FILE_BYTES = 5 * 1024 * 1024
export const MAX_SETUP_COMMANDS = 8
export const DEFAULT_SETUP_TIMEOUT_MS = 120_000
export const MAX_SETUP_TIMEOUT_MS = 300_000

export const ALLOWED_SETUP_BINARIES = new Set([
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'tsc',
  'turbo',
  'nx',
  'make',
  'python',
  'python3',
  'py',
  'pytest',
  'uv',
  'cargo',
  'go',
  'dotnet',
  'prisma',
  'vite',
  'vitest',
  'jest',
])

const FORBIDDEN_COPY_SEGMENTS = new Set(['.git', '.agenthub', 'node_modules', '.ssh', '.aws'])
const FORBIDDEN_COPY_FILE_RE = /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|known_hosts|credentials|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i

function normalizeRelPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed) return null
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return null
  }
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (!cleaned) return null
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some(p => p === '.' || p === '..')) return null
  return parts.join('/')
}

function isSafeRelativeCwd(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '.') return '.'
  return normalizeRelPath(trimmed)
}

function extractBaseBinary(command: string): string {
  const normalized = command.replace(/\\/g, '/').split('/').pop() || ''
  return normalized.replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase()
}

export function isAllowedCopyFilePath(raw: string): { ok: true; path: string } | { ok: false; reason: string } {
  const norm = normalizeRelPath(raw)
  if (!norm) return { ok: false, reason: `非法相对路径: ${raw}` }
  const lower = norm.toLowerCase()
  const parts = lower.split('/')
  if (parts.some(p => FORBIDDEN_COPY_SEGMENTS.has(p))) {
    return { ok: false, reason: `禁止复制受保护目录内文件: ${norm}` }
  }
  if (FORBIDDEN_COPY_FILE_RE.test(lower)) {
    return { ok: false, reason: `禁止复制私钥或凭证文件: ${norm}` }
  }
  return { ok: true, path: norm }
}

/**
 * Load and validate `<projectDir>/.agenthub/workspace.json` if present.
 * Returns `null` when absent or disabled via `AGENTHUB_WORKTREE_SETUP=off`.
 */
export function loadWorkspaceSetupConfig(
  projectDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceSetupConfig | null {
  if (env.AGENTHUB_WORKTREE_SETUP?.trim().toLowerCase() === 'off') return null
  const dir = projectDir?.trim()
  if (!dir) return null

  const agenthubDir = join(dir, '.agenthub')
  const configPath = join(agenthubDir, 'workspace.json')
  if (!existsSync(configPath)) return null

  const warnings: string[] = []
  try {
    if (lstatSync(agenthubDir).isSymbolicLink() || lstatSync(configPath).isSymbolicLink()) {
      warnings.push('拒绝读取符号链接 .agenthub/workspace.json')
      return { copyFiles: [], worktreeSetup: [], warnings }
    }
    const st = statSync(configPath)
    if (!st.isFile() || st.size <= 0) return null
    if (st.size > MAX_WORKSPACE_SETUP_FILE_BYTES) {
      warnings.push(`.agenthub/workspace.json 超过 ${MAX_WORKSPACE_SETUP_FILE_BYTES} 字节上限，已忽略`)
      return { copyFiles: [], worktreeSetup: [], warnings }
    }
  } catch (err) {
    warnings.push(`无法读取 .agenthub/workspace.json: ${err instanceof Error ? err.message : String(err)}`)
    return { copyFiles: [], worktreeSetup: [], warnings }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (err) {
    warnings.push(`.agenthub/workspace.json JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`)
    return { copyFiles: [], worktreeSetup: [], warnings }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnings.push('.agenthub/workspace.json 根节点必须为对象')
    return { copyFiles: [], worktreeSetup: [], warnings }
  }

  const root = parsed as Record<string, unknown>
  const copyFiles: string[] = []
  const seenCopy = new Set<string>()
  const rawCopy = root.copyFiles ?? root.copy_files
  if (Array.isArray(rawCopy)) {
    for (const item of rawCopy) {
      if (copyFiles.length >= MAX_COPY_FILES) {
        warnings.push(`copyFiles 超过上限 ${MAX_COPY_FILES}，已截断`)
        break
      }
      if (typeof item !== 'string') {
        warnings.push('copyFiles 包含非字符串项，已跳过')
        continue
      }
      const checked = isAllowedCopyFilePath(item)
      if (!checked.ok) {
        warnings.push(`copyFiles 跳过: ${checked.reason}`)
        continue
      }
      const key = checked.path.toLowerCase()
      if (!seenCopy.has(key)) {
        seenCopy.add(key)
        copyFiles.push(checked.path)
      }
    }
  }

  const worktreeSetup: WorkspaceSetupCommand[] = []
  const rawSetup = root.worktreeSetup ?? root.worktree_setup
  if (Array.isArray(rawSetup)) {
    for (const item of rawSetup) {
      if (worktreeSetup.length >= MAX_SETUP_COMMANDS) {
        warnings.push(`worktreeSetup 超过上限 ${MAX_SETUP_COMMANDS}，已截断`)
        break
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        warnings.push('worktreeSetup 项必须为对象 { command, args, cwd?, timeoutMs? }，已跳过')
        continue
      }
      const obj = item as Record<string, unknown>
      const rawCommand = typeof obj.command === 'string' ? obj.command.trim() : ''
      if (!rawCommand || /[;&|`$<>\r\n\0\s]/.test(rawCommand)) {
        warnings.push(`worktreeSetup 命令不合法（禁止空格或 shell 元字符）: ${rawCommand || '(空)'}`)
        continue
      }
      if (isAbsolute(rawCommand) || rawCommand.includes('/') || rawCommand.includes('\\')) {
        warnings.push(`worktreeSetup 仅允许白名单命令名，禁止路径: ${rawCommand}`)
        continue
      }
      const baseBin = extractBaseBinary(rawCommand)
      if (!ALLOWED_SETUP_BINARIES.has(baseBin)) {
        warnings.push(`worktreeSetup 命令不在允许白名单内: ${rawCommand}`)
        continue
      }

      const rawArgs = obj.args ?? []
      if (!Array.isArray(rawArgs) || rawArgs.some(a => typeof a !== 'string' || /[;&|`$<>\r\n\0]/.test(a))) {
        warnings.push(`worktreeSetup 命令 ${rawCommand} 的 args 包含非法参数或 shell 元字符，已跳过`)
        continue
      }

      const cwd = isSafeRelativeCwd(typeof obj.cwd === 'string' ? obj.cwd : '.')
      if (!cwd) {
        warnings.push(`worktreeSetup 命令 ${rawCommand} 的 cwd 越界: ${String(obj.cwd)}`)
        continue
      }

      const rawTimeout = typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs) && obj.timeoutMs > 0
        ? obj.timeoutMs
        : DEFAULT_SETUP_TIMEOUT_MS
      const timeoutMs = Math.min(Math.max(1_000, Math.round(rawTimeout)), MAX_SETUP_TIMEOUT_MS)

      worktreeSetup.push({
        command: rawCommand,
        args: rawArgs as string[],
        cwd,
        timeoutMs,
      })
    }
  }

  return { copyFiles, worktreeSetup, warnings }
}
