/**
 * Project-native Lint & Typecheck hard gate detector (Phase 2.11 #2).
 *
 * Pure L0 contract module (zero DB / child_process / upper-layer dependencies).
 * Detects and reuses the target project's own linting & typechecking toolchain
 * (`eslint --quiet <touched>`, `npm run lint`, `tsc --noEmit` / `npm run typecheck`,
 * `ruff check <touched>`) without inventing custom linters or breaking repos
 * whose tools are not installed.
 *
 * Escape hatch: `AGENTHUB_PROJECT_LINT_GATE=off` disables auto-injection.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { TaskContractCommand } from './task-contract'

const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i
const TS_EXT_RE = /\.[cm]?tsx?$/i
const TS_TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?tsx?$/i
const PY_EXT_RE = /\.py$/i
const WORKSPACE_SCAN_SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', '.turbo', '.agenthub'])
const ESLINT_CONFIG_NAMES = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
  '.eslintrc.yml',
  '.eslintrc.yaml',
] as const

export interface DetectProjectLintCommandsOptions {
  worktree: string
  changedFiles: readonly string[]
  existingCommands?: readonly TaskContractCommand[]
  env?: NodeJS.ProcessEnv
  /** Optional host binary probe (e.g. for `ruff`) injected by the caller so L0 stays subprocess-free. */
  hasHostBinary?: (binary: string) => boolean
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function normalizeCwd(cwd: string | undefined): string {
  const norm = normalizeRel(cwd || '.')
  return norm || '.'
}

function cmdBase(command: string): string {
  return command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
}

function hasNodeBin(dir: string, bin: string): boolean {
  const binDir = join(dir, 'node_modules', '.bin')
  return existsSync(join(binDir, bin)) || existsSync(join(binDir, `${bin}.cmd`))
}

function readPackageJson(dir: string): Record<string, unknown> | null {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(/*turbopackIgnore: true*/ pkgPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function hasEslintConfig(dir: string, pkg: Record<string, unknown> | null): boolean {
  if (pkg && 'eslintConfig' in pkg && pkg.eslintConfig) return true
  return ESLINT_CONFIG_NAMES.some(name => existsSync(join(dir, name)))
}

function hasRuffConfig(dir: string): boolean {
  if (existsSync(join(dir, 'ruff.toml')) || existsSync(join(dir, '.ruff.toml'))) return true
  const pyproject = join(dir, 'pyproject.toml')
  if (!existsSync(pyproject)) return false
  try {
    const text = readFileSync(/*turbopackIgnore: true*/ pyproject, 'utf8')
    return /^\s*\[tool\.ruff(?:\.|\])/m.test(text)
  } catch {
    return false
  }
}

function findNearestDirWithFile(worktree: string, relFile: string, markers: readonly string[]): string {
  const absWorktree = resolve(worktree)
  let current = dirname(resolve(absWorktree, relFile))
  while (true) {
    if (markers.some(m => existsSync(join(current, m)))) {
      const rel = normalizeRel(relative(absWorktree, current))
      return rel || '.'
    }
    if (current === absWorktree) break
    const parent = dirname(current)
    if (parent === current || !parent.toLowerCase().startsWith(absWorktree.toLowerCase())) break
    current = parent
  }
  return '.'
}

function existingCoversLint(commands: readonly TaskContractCommand[], cwd: string): boolean {
  const targetCwd = normalizeCwd(cwd).toLowerCase()
  return commands.some(cmd => {
    if (normalizeCwd(cmd.cwd).toLowerCase() !== targetCwd) return false
    const base = cmdBase(cmd.command)
    const args = cmd.args.map(a => a.toLowerCase())
    if (base === 'eslint' || base === 'biome') return true
    if ((base === 'npm' || base === 'pnpm' || base === 'yarn' || base === 'npx') && args.some(a => a === 'lint' || a === 'eslint' || a === 'biome')) {
      return true
    }
    return false
  })
}

function isTypecheckCommand(cmd: TaskContractCommand): boolean {
  const base = cmdBase(cmd.command)
  const args = cmd.args.map(a => a.toLowerCase())
  if (base === 'tsc') return true
  if ((base === 'npm' || base === 'pnpm' || base === 'yarn' || base === 'npx') && args.some(a => a === 'typecheck' || a === 'type-check' || a === 'tsc')) {
    return true
  }
  return false
}

function isNarrowedRootFilterCommand(cmd: TaskContractCommand): boolean {
  return cmd.args.some(a => /^(--filter|-f|--workspace|-w|--prefix)$/i.test(a) || a.startsWith('--filter=') || a.startsWith('--workspace=') || a.startsWith('--prefix='))
}

function existingCoversTypecheck(commands: readonly TaskContractCommand[], cwd: string): boolean {
  const targetCwd = normalizeCwd(cwd).toLowerCase()
  return commands.some(cmd => {
    if (!isTypecheckCommand(cmd)) return false
    const cmdCwd = normalizeCwd(cmd.cwd).toLowerCase()
    if (cmdCwd === targetCwd) return true
    // A workspace-wide root `typecheck` (e.g. `cwd: "."` without single-package filter) already covers subpackages.
    if (targetCwd !== '.' && cmdCwd === '.' && !isNarrowedRootFilterCommand(cmd)) {
      return true
    }
    return false
  })
}

interface WorkspacePackageInfo {
  cwd: string
  absDir: string
  pkg: Record<string, unknown>
}

function discoverWorkspaceSubpackages(absWorktree: string): WorkspacePackageInfo[] {
  const out: WorkspacePackageInfo[] = []
  const seen = new Set<string>()
  const addIfPkg = (relDir: string) => {
    const norm = normalizeCwd(relDir)
    if (norm === '.' || seen.has(norm.toLowerCase())) return
    const absDir = join(absWorktree, norm)
    const pkg = readPackageJson(absDir)
    if (!pkg) return
    seen.add(norm.toLowerCase())
    out.push({ cwd: norm, absDir, pkg })
  }

  const scanContainer = (relContainer: string) => {
    const containerAbs = relContainer === '.' ? absWorktree : join(absWorktree, relContainer)
    if (!existsSync(containerAbs)) return
    let entries
    try {
      entries = readdirSync(/*turbopackIgnore: true*/ containerAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue
      if (ent.name.startsWith('.') || WORKSPACE_SCAN_SKIP.has(ent.name)) continue
      const childRel = relContainer === '.' ? ent.name : `${relContainer}/${ent.name}`
      addIfPkg(childRel)
    }
  }

  const rootPkg = readPackageJson(absWorktree)
  const rawWorkspaces = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : rootPkg?.workspaces && typeof rootPkg.workspaces === 'object' && Array.isArray((rootPkg.workspaces as { packages?: unknown }).packages)
      ? (rootPkg.workspaces as { packages: unknown[] }).packages
      : []

  for (const raw of rawWorkspaces) {
    if (typeof raw !== 'string') continue
    const pattern = normalizeRel(raw)
    if (!pattern || pattern.startsWith('!')) continue
    if (pattern.endsWith('/*')) {
      scanContainer(pattern.slice(0, -2))
    } else if (!pattern.includes('*')) {
      addIfPkg(pattern)
    }
  }

  // Fallback scan for non-npm-workspaces Monorepos (e.g. sibling `file:../` packages)
  scanContainer('.')
  for (const commonParent of ['packages', 'apps', 'services', 'libs']) {
    scanContainer(commonParent)
  }
  return out
}

function packageDependsOn(
  consumer: WorkspacePackageInfo,
  targetCwd: string,
  targetPkgName: string | undefined,
  absWorktree: string,
): boolean {
  const targetAbsLower = resolve(absWorktree, targetCwd).toLowerCase()
  const depBlocks = [consumer.pkg.dependencies, consumer.pkg.devDependencies, consumer.pkg.peerDependencies]
  for (const block of depBlocks) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue
    for (const [depName, rawSpec] of Object.entries(block as Record<string, unknown>)) {
      if (typeof rawSpec !== 'string') continue
      const spec = rawSpec.trim()
      if (spec.startsWith('file:')) {
        const relTarget = spec.slice('file:'.length).trim()
        if (relTarget && resolve(consumer.absDir, relTarget).toLowerCase() === targetAbsLower) {
          return true
        }
      }
      if (targetPkgName && depName === targetPkgName) {
        if (spec.startsWith('workspace:') || spec.startsWith('link:') || spec === '*' || spec === '') {
          return true
        }
      }
    }
  }
  return false
}

function buildTypecheckCommandForDir(
  dirCwd: string,
  dirAbs: string,
  absWorktree: string,
  pkg: Record<string, unknown> | null,
): TaskContractCommand | null {
  const hasTscBin = hasNodeBin(dirAbs, 'tsc') || hasNodeBin(absWorktree, 'tsc')
  const hasTsConfig = existsSync(join(dirAbs, 'tsconfig.json'))
  if (!hasTscBin || !hasTsConfig) return null
  const scripts = (pkg?.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts))
    ? (pkg.scripts as Record<string, unknown>)
    : {}
  if (isSafeNonWatchScript(scripts.typecheck)) {
    return {
      cwd: dirCwd,
      command: 'npm',
      args: ['run', 'typecheck'],
      timeoutMs: 120_000,
      required: true,
    }
  }
  return {
    cwd: dirCwd,
    command: 'tsc',
    args: ['--noEmit'],
    timeoutMs: 120_000,
    required: true,
  }
}

function existingCoversRuff(commands: readonly TaskContractCommand[], cwd: string): boolean {
  const targetCwd = normalizeCwd(cwd).toLowerCase()
  return commands.some(cmd => {
    if (normalizeCwd(cmd.cwd).toLowerCase() !== targetCwd) return false
    const base = cmdBase(cmd.command)
    const args = cmd.args.map(a => a.toLowerCase())
    return base === 'ruff' || args.includes('ruff')
  })
}

function isSafeNonWatchScript(script: unknown): script is string {
  if (typeof script !== 'string') return false
  const trimmed = script.trim()
  if (!trimmed) return false
  return !/(?:--watch|--fix\b|-w\b)/i.test(trimmed)
}

function relToCwd(fileRel: string, cwdRel: string): string {
  const normFile = normalizeRel(fileRel)
  const normCwd = normalizeCwd(cwdRel)
  if (normCwd === '.') return normFile
  const prefix = `${normCwd}/`
  return normFile.toLowerCase().startsWith(prefix.toLowerCase()) ? normFile.slice(prefix.length) : normFile
}

/**
 * Auto-detect project-native lint / typecheck hard-gate commands scoped strictly
 * to directories and files touched by the current task.
 */
export function detectProjectLintCommands(
  opts: DetectProjectLintCommandsOptions,
): TaskContractCommand[] {
  const env = opts.env ?? process.env
  if (env.AGENTHUB_PROJECT_LINT_GATE?.trim().toLowerCase() === 'off') return []

  const absWorktree = resolve(opts.worktree)
  const existing = opts.existingCommands ?? []
  const presentChanged = opts.changedFiles
    .map(normalizeRel)
    .filter(f => Boolean(f) && existsSync(join(absWorktree, f)))

  if (presentChanged.length === 0) return []

  const commands: TaskContractCommand[] = []

  // 1. JS / TS packages (grouped by nearest package.json)
  const jsFilesByPkg = new Map<string, string[]>()
  for (const file of presentChanged) {
    if (!JS_TS_EXT_RE.test(file)) continue
    const pkgCwd = findNearestDirWithFile(absWorktree, file, ['package.json'])
    const list = jsFilesByPkg.get(pkgCwd) ?? []
    list.push(file)
    jsFilesByPkg.set(pkgCwd, list)
  }

  const touchedPkgCwds = new Set([...jsFilesByPkg.keys()].map(c => normalizeCwd(c).toLowerCase()))
  const addedTypecheckCwds = new Set<string>()
  let workspaceSubpackages: WorkspacePackageInfo[] | null = null

  for (const [pkgCwd, files] of jsFilesByPkg.entries()) {
    const pkgAbs = pkgCwd === '.' ? absWorktree : join(absWorktree, pkgCwd)
    const pkg = readPackageJson(pkgAbs)
    const hasDepsInstalled = existsSync(join(pkgAbs, 'node_modules')) || existsSync(join(absWorktree, 'node_modules'))
    if (!pkg || !hasDepsInstalled) continue

    const scripts = (pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts))
      ? (pkg.scripts as Record<string, unknown>)
      : {}

    // 1a. Lint (prefer file-scoped `eslint --quiet <touched>` so pre-existing debt in untouched files never blocks)
    if (!existingCoversLint(existing, pkgCwd)) {
      const hasEslintBin = hasNodeBin(pkgAbs, 'eslint') || hasNodeBin(absWorktree, 'eslint')
      const hasEslintCfg = hasEslintConfig(pkgAbs, pkg) || (pkgCwd !== '.' && hasEslintConfig(absWorktree, readPackageJson(absWorktree)))
      if (hasEslintBin && hasEslintCfg) {
        const scopedFiles = files.map(f => relToCwd(f, pkgCwd)).slice(0, 32)
        commands.push({
          cwd: pkgCwd,
          command: 'eslint',
          args: ['--quiet', ...scopedFiles],
          timeoutMs: 90_000,
          required: true,
        })
      } else if (isSafeNonWatchScript(scripts.lint)) {
        commands.push({
          cwd: pkgCwd,
          command: 'npm',
          args: ['run', 'lint'],
          timeoutMs: 120_000,
          required: true,
        })
      }
    }

    // 1b. TypeScript typecheck when `.ts/.tsx` files changed and tsconfig + tsc exist
    const hasTsChanged = files.some(f => TS_EXT_RE.test(f))
    if (hasTsChanged && !existingCoversTypecheck(existing, pkgCwd)) {
      const tcCmd = buildTypecheckCommandForDir(pkgCwd, pkgAbs, absWorktree, pkg)
      if (tcCmd) {
        commands.push(tcCmd)
        addedTypecheckCwds.add(normalizeCwd(pkgCwd).toLowerCase())
      }
    }

    // 1c. Monorepo shared-package contract impact check: when non-test TS source
    // inside a subpackage changes and sibling packages depend on it, typecheck
    // dependent consumers (or fallback to root typecheck) immediately inside this task.
    const hasNonTestTsChanged = files.some(f => TS_EXT_RE.test(f) && !TS_TEST_FILE_RE.test(f))
    if (pkgCwd !== '.' && hasNonTestTsChanged) {
      if (workspaceSubpackages === null) {
        workspaceSubpackages = discoverWorkspaceSubpackages(absWorktree)
      }
      const pkgName = typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : undefined
      const consumers = workspaceSubpackages.filter(sub =>
        sub.cwd.toLowerCase() !== pkgCwd.toLowerCase()
        && packageDependsOn(sub, pkgCwd, pkgName, absWorktree),
      )
      if (consumers.length > 0) {
        let addedAnyConsumerCheck = false
        for (const consumer of consumers) {
          const consumerKey = consumer.cwd.toLowerCase()
          if (touchedPkgCwds.has(consumerKey) || addedTypecheckCwds.has(consumerKey)) {
            addedAnyConsumerCheck = true
            continue
          }
          if (existingCoversTypecheck(existing, consumer.cwd)) {
            addedAnyConsumerCheck = true
            continue
          }
          const consumerHasDeps = existsSync(join(consumer.absDir, 'node_modules')) || existsSync(join(absWorktree, 'node_modules'))
          if (!consumerHasDeps) continue
          const consumerCmd = buildTypecheckCommandForDir(consumer.cwd, consumer.absDir, absWorktree, consumer.pkg)
          if (consumerCmd) {
            commands.push(consumerCmd)
            addedTypecheckCwds.add(consumerKey)
            addedAnyConsumerCheck = true
          }
        }
        // Fallback: if dependent consumers lack standalone tsconfig/typecheck scripts,
        // run root `npm run typecheck` when available and not already covered.
        if (!addedAnyConsumerCheck && !addedTypecheckCwds.has('.') && !existingCoversTypecheck(existing, '.')) {
          const rootPkg = readPackageJson(absWorktree)
          const rootScripts = (rootPkg?.scripts && typeof rootPkg.scripts === 'object' && !Array.isArray(rootPkg.scripts))
            ? (rootPkg.scripts as Record<string, unknown>)
            : {}
          if (isSafeNonWatchScript(rootScripts.typecheck)) {
            commands.push({
              cwd: '.',
              command: 'npm',
              args: ['run', 'typecheck'],
              timeoutMs: 120_000,
              required: true,
            })
            addedTypecheckCwds.add('.')
          }
        }
      }
    }
  }

  // 2. Python packages (`ruff check <touched .py>` when project configures ruff and host has `ruff`)
  const pyFilesByDir = new Map<string, string[]>()
  for (const file of presentChanged) {
    if (!PY_EXT_RE.test(file)) continue
    const pyCwd = findNearestDirWithFile(absWorktree, file, ['ruff.toml', '.ruff.toml', 'pyproject.toml'])
    const list = pyFilesByDir.get(pyCwd) ?? []
    list.push(file)
    pyFilesByDir.set(pyCwd, list)
  }

  if (pyFilesByDir.size > 0 && opts.hasHostBinary?.('ruff')) {
    for (const [pyCwd, files] of pyFilesByDir.entries()) {
      const pyAbs = pyCwd === '.' ? absWorktree : join(absWorktree, pyCwd)
      if (!hasRuffConfig(pyAbs)) continue
      if (existingCoversRuff(existing, pyCwd)) continue
      const scopedFiles = files.map(f => relToCwd(f, pyCwd)).slice(0, 32)
      commands.push({
        cwd: pyCwd,
        command: 'ruff',
        args: ['check', ...scopedFiles],
        timeoutMs: 60_000,
        required: true,
      })
    }
  }

  return commands
}

/** Concise lint/typecheck verification checklist injected into `verify-*` task prompts. */
export function buildLintVerifyGuidance(
  codeTasks: ReadonlyArray<{ declaredFiles: readonly string[] }>,
): string {
  const allFiles = codeTasks.flatMap(t => t.declaredFiles)
  const hasJsTs = allFiles.some(f => JS_TS_EXT_RE.test(f))
  const hasPy = allFiles.some(f => PY_EXT_RE.test(f))
  if (!hasJsTs && !hasPy) return ''
  const tools: string[] = []
  if (hasJsTs) tools.push('项目自带的 lint / typecheck 脚本（如 `npm run lint`、`tsc --noEmit`）')
  if (hasPy) tools.push('Python 静态检查（如项目配置了 `ruff check`）')
  return `[项目自带 Lint / 类型门禁] 若工作区已配置并安装了 ${tools.join('、')}，请一并执行并确认修改涉及的文件 0 error；存在静态检查报错时不得输出 PASS。`
}
