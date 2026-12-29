/**
 * U14 per-task worktree setup runner (Phase 2.11 #1).
 *
 * Applies opt-in `<projectDir>/.agenthub/workspace.json`:
 * 1. `copyFiles`: copies validated regular files (<= 5 MB, no symlinks) from
 *    `projectDir` into the new task worktree, and appends untracked paths to
 *    `<integration>/.git/info/exclude` so copied local configs never trigger
 *    undeclared-file audit violations in `commitTaskChanges`.
 * 2. `worktreeSetup`: runs structured allowlisted commands with `shell: false`
 *    and `buildSanitizedChildEnv()`. Failures throw so only the affected task
 *    worktree fails closed (sibling tasks stay unaffected).
 */
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'
import {
  loadWorkspaceSetupConfig,
  MAX_COPY_FILE_BYTES,
  type WorkspaceSetupCommand,
} from '@/lib/contracts/workspace-setup'
import { git } from './git'

const WINDOWS_CMD_WRAPPERS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'vitest', 'jest', 'tsc',
  'vite', 'turbo', 'nx', 'prisma',
])

function isWithin(target: string, root: string): boolean {
  const t = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target)
  const r = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const prefix = r.endsWith(sep) ? r : r + sep
  return t === r || t.startsWith(prefix)
}

function resolveWindowsDirectJsEntry(baseName: string, cwdPath: string, worktree: string): string | null {
  const nodeDir = dirname(process.execPath)
  if (baseName === 'npm') {
    const npmCli = join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(npmCli)) return npmCli
  }
  if (baseName === 'npx') {
    const npxCli = join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
    if (existsSync(npxCli)) return npxCli
  }
  const seen = new Set<string>()
  for (const dir of [cwdPath, resolve(worktree)]) {
    const key = dir.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const shimPath = join(dir, 'node_modules', '.bin', `${baseName}.cmd`)
    if (!existsSync(shimPath)) continue
    try {
      const content = readFileSync(shimPath, 'utf8')
      const match = content.match(/["']%dp0%\\([^"'\r\n]+\.(?:m?js|cjs))["']/i)
      if (!match) continue
      const jsPath = resolve(dirname(shimPath), match[1])
      if (existsSync(jsPath)) return jsPath
    } catch {
      // fall through
    }
  }
  return null
}

function quoteWinCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '\\"')}"`
}

function ensureExcludeEntries(integrationDir: string, relPaths: string[]): void {
  if (relPaths.length === 0) return
  const excludePath = join(integrationDir, '.git', 'info', 'exclude')
  if (!existsSync(excludePath)) return
  const existing = readFileSync(excludePath, 'utf8')
  const existingLines = new Set(existing.split(/\r?\n/).map(line => line.trim()))
  const additions: string[] = []
  for (const rel of relPaths) {
    const rule = `/${rel.replace(/\\/g, '/')}`
    if (!existingLines.has(rule) && !existingLines.has(rel)) {
      additions.push(rule)
      existingLines.add(rule)
    }
  }
  if (additions.length === 0) return
  const prefix = existing.endsWith('\n') ? '' : '\n'
  appendFileSync(excludePath, `${prefix}# U14 copyFiles\n${additions.join('\n')}\n`, 'utf8')
}

function isTrackedInWorktree(worktree: string, relPath: string): boolean {
  try {
    git(['-C', worktree, 'ls-files', '--error-unmatch', '--', relPath])
    return true
  } catch {
    return false
  }
}

export function runSetupCommand(cmd: WorkspaceSetupCommand, worktree: string): void {
  const cwdPath = cmd.cwd === '.' ? resolve(worktree) : resolve(worktree, ...cmd.cwd.split('/'))
  if (!isWithin(cwdPath, worktree) || !existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
    throw new Error(`worktreeSetup 工作目录不存在或越界: ${cmd.cwd}`)
  }

  const baseName = cmd.command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
  const hasLocalBin = process.platform === 'win32'
    && (existsSync(join(cwdPath, 'node_modules', '.bin', `${baseName}.cmd`))
      || existsSync(join(resolve(worktree), 'node_modules', '.bin', `${baseName}.cmd`)))
  const needsWindowsWrapper = process.platform === 'win32'
    && (WINDOWS_CMD_WRAPPERS.has(baseName) || hasLocalBin)

  const directJs = needsWindowsWrapper ? resolveWindowsDirectJsEntry(baseName, cwdPath, worktree) : null
  const useCmdShim = needsWindowsWrapper && !directJs

  if (useCmdShim && (/[%&|<>^]/.test(cmd.command) || cmd.args.some(a => /[%&|<>^]/.test(a)))) {
    throw new Error(`worktreeSetup 命令包含 Windows cmd 禁止字符（% 或元字符）: ${cmd.command}`)
  }

  const bin = directJs
    ? process.execPath
    : useCmdShim
      ? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe')
      : cmd.command
  const args = directJs
    ? [directJs, ...cmd.args]
    : useCmdShim
      ? ['/d', '/s', '/c', `"${[cmd.command, ...cmd.args].map(quoteWinCmdArg).join(' ')}"`]
      : cmd.args

  const res = spawnSync(bin, args, {
    cwd: cwdPath,
    timeout: cmd.timeoutMs,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...(useCmdShim ? { windowsVerbatimArguments: true } : {}),
    env: buildSanitizedChildEnv({
      CI: 'true',
      PYTHONIOENCODING: 'utf-8',
    }),
  })
  if (res.error || res.status !== 0) {
    const detail = [res.stderr, res.stdout, res.error?.message]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .join('\n')
      .trim()
      .slice(0, 400)
    throw new Error(
      `worktreeSetup 命令失败 [${cmd.command} ${cmd.args.join(' ')}]${detail ? `: ${detail}` : ` (exit=${res.status ?? res.signal ?? 'unknown'})`}`,
    )
  }
}

export interface ApplyWorktreeSetupResult {
  copiedFiles: string[]
  commandsRun: string[]
  warnings: string[]
}

export function applyWorktreeSetup(opts: {
  projectDir: string
  worktree: string
  integrationDir: string
  commandRunner?: (cmd: WorkspaceSetupCommand, worktree: string) => void
}): ApplyWorktreeSetupResult {
  const config = loadWorkspaceSetupConfig(opts.projectDir)
  if (!config) {
    return { copiedFiles: [], commandsRun: [], warnings: [] }
  }

  const warnings = [...config.warnings]
  for (const w of warnings) {
    console.warn(`[u14:worktree-setup] ${w}`)
  }

  const copiedFiles: string[] = []
  const untrackedExcludePaths: string[] = []
  const absProject = resolve(opts.projectDir)
  const absWorktree = resolve(opts.worktree)
  let realProjectRoot = absProject
  try { realProjectRoot = realpathSync(absProject) } catch { /* ignore */ }

  for (const rel of config.copyFiles) {
    const src = resolve(absProject, ...rel.split('/'))
    const dest = resolve(absWorktree, ...rel.split('/'))
    if (!isWithin(src, absProject) || !isWithin(dest, absWorktree)) {
      warnings.push(`copyFiles 越界跳过: ${rel}`)
      continue
    }
    if (!existsSync(src)) continue
    try {
      const lst = lstatSync(src)
      if (lst.isSymbolicLink() || !lst.isFile()) {
        warnings.push(`copyFiles 跳过符号链接或目录: ${rel}`)
        continue
      }
      const realSrc = realpathSync(src)
      if (!isWithin(realSrc, realProjectRoot)) {
        warnings.push(`copyFiles 符号链接祖先越界跳过: ${rel}`)
        continue
      }
      if (lst.size > MAX_COPY_FILE_BYTES) {
        warnings.push(`copyFiles 超过 ${MAX_COPY_FILE_BYTES} 字节上限，跳过: ${rel}`)
        continue
      }
      // Never clobber a file that is already tracked in git HEAD (which may carry
      // dependency task changes); copyFiles targets untracked local config/fixtures.
      if (isTrackedInWorktree(absWorktree, rel)) {
        warnings.push(`copyFiles 跳过已受 Git 追踪的文件: ${rel}`)
        continue
      }
      if (existsSync(dest) && lstatSync(dest).isSymbolicLink()) {
        warnings.push(`copyFiles 目标为符号链接，跳过: ${rel}`)
        continue
      }
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(src, dest)
      copiedFiles.push(rel)
      untrackedExcludePaths.push(rel)
    } catch (err) {
      warnings.push(`copyFiles 复制失败 (${rel}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  ensureExcludeEntries(opts.integrationDir, untrackedExcludePaths)

  const runner = opts.commandRunner ?? runSetupCommand
  const commandsRun: string[] = []
  for (const cmd of config.worktreeSetup) {
    runner(cmd, absWorktree)
    commandsRun.push([cmd.command, ...cmd.args].join(' ').trim())
  }

  return { copiedFiles, commandsRun, warnings }
}
