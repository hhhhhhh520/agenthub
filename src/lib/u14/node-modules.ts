/**
 * U14 per-task node_modules seeding (pure fs + optional pnpm offline helper, no DB/UI).
 *
 * Seeding strategy (Phase 2.11 #1 Monorepo upgrade):
 * 1. When root `pnpm-lock.yaml` exists, prefer `pnpm install --offline --frozen-lockfile --ignore-scripts`
 *    so pnpm natively hardlinks root + all workspace packages from the local content-addressable store.
 * 2. Otherwise (or on offline miss), copy root `node_modules` and 1-to-2-depth nested
 *    workspace `node_modules` (e.g. `frontend/node_modules`, `packages/<pkg>/node_modules`,
 *    `apps/<app>/node_modules`) from `projectDir` within `maxBytes`.
 * 3. Finally, reuse 1-to-2-depth nested `node_modules` from dependency task worktrees
 *    (reverse topological order) whenever manifests match.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  type Dirent,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'

const SKIP_NESTED_DIRS = new Set([
  '.git', 'node_modules', '.next', 'dist', 'build', 'coverage', 'test-results', '.agenthub', 'workspaces',
  '__pycache__', '.pytest_cache', '.venv', 'venv',
])

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'] as const

function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

function directorySize(dir: string): number {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) total += directorySize(full)
    else if (entry.isFile()) {
      try { total += lstatSync(full).size } catch { /* ignore */ }
    }
  }
  return total
}

function isWithinRoot(candidate: string, root: string): boolean {
  const c = process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate)
  const r = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const prefix = r.endsWith(sep) ? r : r + sep
  return c === r || c.startsWith(prefix)
}

function sameNormalizedPath(a: string, b: string): boolean {
  const na = process.platform === 'win32' ? resolve(a).toLowerCase() : resolve(a)
  const nb = process.platform === 'win32' ? resolve(b).toLowerCase() : resolve(b)
  return na === nb
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

interface WorkspaceLinkRemapContext {
  /** Final path of the destination `node_modules` directory (after atomic rename). */
  finalDest: string
  /** Source repository/worktree root used to recognize sibling `file:../pkg` links. */
  srcWorkspaceRoot: string
  /** Destination task worktree root where remapped sibling links must land. */
  destWorkspaceRoot: string
}

interface RemappedWorkspaceLink {
  relInNodeModules: string
  mappedTarget: string
  isDirectory: boolean
}

function copyTreeSafely(
  src: string,
  dest: string,
  remap?: WorkspaceLinkRemapContext,
): void {
  const realSrcRoot = safeRealpath(src)
  const realSrcWs = remap ? safeRealpath(remap.srcWorkspaceRoot) : null
  const remappedLinks: RemappedWorkspaceLink[] = []

  cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (sourcePath) => {
      try {
        const st = lstatSync(sourcePath)
        if (!st.isSymbolicLink()) return true
        // 1. Preserve internal relative symlinks (e.g. pnpm / POSIX .bin) whose
        // resolved target stays strictly inside node_modules.
        const targetReal = realpathSync(sourcePath)
        if (isWithinRoot(targetReal, realSrcRoot)) return true

        // 2. Remap Monorepo local sibling links (e.g. `file:../homerail_protocol`
        // Windows junctions or POSIX symlinks) that point inside the source workspace
        // into the equivalent path inside the isolated destination task worktree.
        if (realSrcWs && remap && isWithinRoot(targetReal, realSrcWs) && !sameNormalizedPath(targetReal, realSrcWs)) {
          const relFromWs = relative(realSrcWs, targetReal)
          const mappedTarget = resolve(remap.destWorkspaceRoot, relFromWs)
          if (isWithinRoot(mappedTarget, remap.destWorkspaceRoot) && existsSync(mappedTarget)) {
            const targetStat = statSync(targetReal)
            remappedLinks.push({
              relInNodeModules: relative(src, sourcePath),
              mappedTarget,
              isDirectory: targetStat.isDirectory(),
            })
          }
        }
        // Skip links pointing outside node_modules during cpSync (either remapped
        // below or blocked as escaping links).
        return false
      } catch {
        return false
      }
    },
  })

  for (const link of remappedLinks) {
    if (!link.relInNodeModules || link.relInNodeModules.startsWith('..')) continue
    const tmpLinkPath = join(dest, link.relInNodeModules)
    if (existsSync(tmpLinkPath)) continue
    try {
      mkdirSync(dirname(tmpLinkPath), { recursive: true })
      if (process.platform === 'win32') {
        symlinkSync(link.mappedTarget, tmpLinkPath, link.isDirectory ? 'junction' : 'file')
      } else {
        const finalLinkPath = join(remap!.finalDest, link.relInNodeModules)
        const relTarget = relative(dirname(finalLinkPath), link.mappedTarget)
        symlinkSync(relTarget, tmpLinkPath, link.isDirectory ? 'dir' : 'file')
      }
    } catch (err) {
      console.warn(
        `[u14] 重映射 Monorepo 本地包链接失败 (${link.relInNodeModules} -> ${link.mappedTarget}):`,
        err instanceof Error ? err.message : String(err),
      )
    }
  }
}

function manifestFingerprint(pkgDir: string, workspaceRootDir?: string): string | null {
  const pkgPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgPath)) return null
  const h = createHash('sha256')
  h.update(readFileSync(pkgPath))
  let hasLocalLock = false
  for (const lock of LOCKFILES) {
    const lockPath = join(pkgDir, lock)
    if (existsSync(lockPath)) {
      hasLocalLock = true
      h.update('\0' + lock + '\0')
      h.update(readFileSync(lockPath))
    }
  }
  if (!hasLocalLock && workspaceRootDir && resolve(workspaceRootDir) !== resolve(pkgDir)) {
    for (const lock of LOCKFILES) {
      const rootLock = join(workspaceRootDir, lock)
      if (existsSync(rootLock)) {
        h.update('\0root:' + lock + '\0')
        h.update(readFileSync(rootLock))
      }
    }
  }
  return h.digest('hex')
}

interface NestedNodeModulesCandidate {
  src: string
  dest: string
  srcPkgDir: string
  destPkgDir: string
}

/**
 * Scan 1-level (`<dir>/<sub1>/node_modules`) and 2-level (`<dir>/<sub1>/<sub2>/node_modules`,
 * e.g. `packages/<pkg>/node_modules`, `apps/<app>/node_modules`) directories
 * whose sibling `package.json` exists in `destRoot`.
 */
function collectNestedNodeModulesCandidates(
  srcRoot: string,
  destRoot: string,
  includeRoot: boolean,
): NestedNodeModulesCandidate[] {
  const candidates: NestedNodeModulesCandidate[] = []

  if (includeRoot) {
    const rootSrc = join(srcRoot, 'node_modules')
    if (isRealDirectory(rootSrc) && existsSync(join(destRoot, 'package.json'))) {
      candidates.push({
        src: rootSrc,
        dest: join(destRoot, 'node_modules'),
        srcPkgDir: srcRoot,
        destPkgDir: destRoot,
      })
    }
  }

  const readSubdirs = (dir: string): Dirent[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.isSymbolicLink() && !SKIP_NESTED_DIRS.has(e.name))
    } catch {
      return []
    }
  }

  for (const lvl1 of readSubdirs(srcRoot)) {
    const srcLvl1 = join(srcRoot, lvl1.name)
    const destLvl1 = join(destRoot, lvl1.name)
    const lvl1Nm = join(srcLvl1, 'node_modules')
    if (isRealDirectory(lvl1Nm) && existsSync(join(destLvl1, 'package.json'))) {
      candidates.push({
        src: lvl1Nm,
        dest: join(destLvl1, 'node_modules'),
        srcPkgDir: srcLvl1,
        destPkgDir: destLvl1,
      })
    }

    for (const lvl2 of readSubdirs(srcLvl1)) {
      const srcLvl2 = join(srcLvl1, lvl2.name)
      const destLvl2 = join(destLvl1, lvl2.name)
      const lvl2Nm = join(srcLvl2, 'node_modules')
      if (isRealDirectory(lvl2Nm) && existsSync(join(destLvl2, 'package.json'))) {
        candidates.push({
          src: lvl2Nm,
          dest: join(destLvl2, 'node_modules'),
          srcPkgDir: srcLvl2,
          destPkgDir: destLvl2,
        })
      }
    }
  }

  return candidates
}

/**
 * Attempt zero-network pnpm store hardlink seeding when `pnpm-lock.yaml` is present.
 * Returns `{ ok: true }` on clean exit 0; failures clean up any partial empty tree
 * and fall back to normal directory copy without blocking the task.
 */
export function trySeedPnpmOffline(
  worktree: string,
  opts?: { timeoutMs?: number; runner?: (worktree: string, timeoutMs: number) => void },
): { ok: boolean; reason?: string } {
  if (process.env.AGENTHUB_PNPM_OFFLINE?.trim().toLowerCase() === 'off') {
    return { ok: false, reason: 'disabled' }
  }
  if (!existsSync(join(worktree, 'pnpm-lock.yaml')) || !existsSync(join(worktree, 'package.json'))) {
    return { ok: false, reason: 'no_pnpm_lock' }
  }
  if (existsSync(join(worktree, 'node_modules'))) {
    return { ok: false, reason: 'already_present' }
  }

  const timeoutMs = opts?.timeoutMs ?? 90_000
  const runPnpm = opts?.runner ?? ((dir: string, ms: number) => {
    const pnpmArgs = ['install', '--offline', '--frozen-lockfile', '--ignore-scripts']
    const isWin = process.platform === 'win32'
    const bin = isWin ? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe') : 'pnpm'
    const args = isWin ? ['/d', '/s', '/c', `"pnpm ${pnpmArgs.join(' ')}"`] : pnpmArgs
    const res = spawnSync(bin, args, {
      cwd: dir,
      timeout: ms,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(isWin ? { windowsVerbatimArguments: true } : {}),
      env: buildSanitizedChildEnv({ CI: 'true' }),
    })
    if (res.error) throw res.error
    if (res.status !== 0) {
      throw new Error((res.stderr || res.stdout || `pnpm exited with ${res.status ?? res.signal}`).trim().slice(0, 300))
    }
  })

  try {
    runPnpm(worktree, timeoutMs)
    if (isRealDirectory(join(worktree, 'node_modules'))) {
      return { ok: true }
    }
    return { ok: false, reason: 'no_node_modules_produced' }
  } catch (err) {
    // Clean partial root node_modules created by an aborted offline attempt so
    // the directory-copy fallback can seed cleanly.
    const partial = join(worktree, 'node_modules')
    if (existsSync(partial)) {
      try { rmSync(partial, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

export function copyRootNodeModules(projectDir: string, worktree: string, maxBytes: number): void {
  const src = join(projectDir, 'node_modules')
  if (!existsSync(src) || existsSync(join(worktree, 'node_modules'))) return
  const size = directorySize(src)
  if (size > maxBytes) {
    throw new Error(`node_modules (${size} bytes) exceeds limit ${maxBytes}; use nodeModulesMode 'none'`)
  }
  const dest = join(worktree, 'node_modules')
  const tmpDest = `${dest}.tmp-${process.pid}-${Date.now()}`
  try {
    copyTreeSafely(src, tmpDest, {
      finalDest: dest,
      srcWorkspaceRoot: projectDir,
      destWorkspaceRoot: worktree,
    })
    renameSync(tmpDest, dest)
  } catch (err) {
    try { rmSync(tmpDest, { recursive: true, force: true }) } catch { /* ignore */ }
    throw err
  }
}

/**
 * Copy 1-to-2-depth pre-existing nested `node_modules` from `projectDir`
 * (e.g. `frontend/node_modules`, `packages/<pkg>/node_modules`, `apps/<app>/node_modules`)
 * whenever manifests match and cumulative size stays within `maxBytes`.
 */
export function copyProjectNestedNodeModules(
  projectDir: string,
  worktree: string,
  maxBytes: number,
): void {
  const candidates = collectNestedNodeModulesCandidates(projectDir, worktree, false)
  let copiedBytes = 0
  for (const candidate of candidates) {
    if (existsSync(candidate.dest)) continue
    const tmpDest = `${candidate.dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    try {
      const srcFp = manifestFingerprint(candidate.srcPkgDir, projectDir)
      const destFp = manifestFingerprint(candidate.destPkgDir, worktree)
      if (srcFp && destFp && srcFp !== destFp) continue
      const size = directorySize(candidate.src)
      if (copiedBytes + size > maxBytes) {
        console.warn(`[u14] 跳过复制项目嵌套 node_modules（${candidate.src}: ${copiedBytes + size} bytes > ${maxBytes}）`)
        continue
      }
      mkdirSync(dirname(candidate.dest), { recursive: true })
      copyTreeSafely(candidate.src, tmpDest, {
        finalDest: candidate.dest,
        srcWorkspaceRoot: projectDir,
        destWorkspaceRoot: worktree,
      })
      renameSync(tmpDest, candidate.dest)
      copiedBytes += size
    } catch (err) {
      try { rmSync(tmpDest, { recursive: true, force: true }) } catch { /* ignore */ }
      console.warn('[u14] 复制项目嵌套 node_modules 失败（不阻断）:', err instanceof Error ? err.message : String(err))
    }
  }
}

export interface NestedNodeModulesReuseOptions {
  worktree: string
  dependencyTaskIds: string[]
  tasksDir: string
  maxBytes: number
}

export function reuseNestedNodeModulesFromDependencies(opts: NestedNodeModulesReuseOptions): void {
  const { worktree, dependencyTaskIds, tasksDir, maxBytes } = opts
  // Iterate newest/closest dependency first (reverse topological order) so an
  // older ancestor's stale node_modules never shadows a newer dependency's install.
  for (const depTaskId of [...dependencyTaskIds].reverse()) {
    const depRoot = join(tasksDir, depTaskId)
    if (!isRealDirectory(depRoot)) continue
    const candidates = collectNestedNodeModulesCandidates(depRoot, worktree, true)

    for (const candidate of candidates) {
      if (existsSync(candidate.dest)) continue
      const tmpDest = `${candidate.dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      try {
        const srcFp = manifestFingerprint(candidate.srcPkgDir, depRoot)
        const destFp = manifestFingerprint(candidate.destPkgDir, worktree)
        if (srcFp && destFp && srcFp !== destFp) {
          continue
        }
        const size = directorySize(candidate.src)
        if (size > maxBytes) {
          console.warn(`[u14] 跳过复用依赖 node_modules（${candidate.src}: ${size} bytes > ${maxBytes}）`)
          continue
        }
        mkdirSync(dirname(candidate.dest), { recursive: true })
        copyTreeSafely(candidate.src, tmpDest, {
          finalDest: candidate.dest,
          srcWorkspaceRoot: depRoot,
          destWorkspaceRoot: worktree,
        })
        renameSync(tmpDest, candidate.dest)
      } catch (err) {
        try { rmSync(tmpDest, { recursive: true, force: true }) } catch { /* ignore */ }
        console.warn('[u14] 复用依赖 node_modules 失败（不阻断）:', err instanceof Error ? err.message : String(err))
      }
    }
  }
}
