/**
 * U14 per-task node_modules seeding (pure fs helpers, no DB/UI).
 *
 * Root node_modules comes from projectDir and is bounded strictly. Nested
 * package node_modules (e.g. frontend/node_modules, path depth 2) can be
 * reused read-only from dependency task worktrees when the new worktree has
 * the sibling package.json; failures only warn and never block the task.
 */
import { createHash } from 'crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, type Dirent } from 'fs'
import { dirname, join, resolve, sep } from 'path'

const SKIP_NESTED_DIRS = new Set([
  '.git', 'node_modules', '.next', 'dist', 'build', 'coverage', 'test-results', '.agenthub', 'workspaces',
  '__pycache__', '.pytest_cache', '.venv', 'venv',
])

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

function copyTreeSafely(src: string, dest: string): void {
  let realSrcRoot: string
  try {
    realSrcRoot = realpathSync(src)
  } catch {
    realSrcRoot = resolve(src)
  }
  cpSync(src, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (sourcePath) => {
      try {
        const st = lstatSync(sourcePath)
        if (!st.isSymbolicLink()) return true
        // Preserve internal relative symlinks (e.g. pnpm / POSIX .bin) whose
        // resolved target stays strictly inside node_modules; skip escaping links.
        const targetReal = realpathSync(sourcePath)
        return isWithinRoot(targetReal, realSrcRoot)
      } catch {
        return false
      }
    },
  })
}

function manifestFingerprint(pkgDir: string): string | null {
  const pkgPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgPath)) return null
  const h = createHash('sha256')
  h.update(readFileSync(pkgPath))
  for (const lock of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    const lockPath = join(pkgDir, lock)
    if (existsSync(lockPath)) {
      h.update('\0' + lock + '\0')
      h.update(readFileSync(lockPath))
    }
  }
  return h.digest('hex')
}

export function copyRootNodeModules(projectDir: string, worktree: string, maxBytes: number): void {
  const src = join(projectDir, 'node_modules')
  if (!existsSync(src)) return
  const size = directorySize(src)
  if (size > maxBytes) {
    throw new Error(`node_modules (${size} bytes) exceeds limit ${maxBytes}; use nodeModulesMode 'none'`)
  }
  const dest = join(worktree, 'node_modules')
  const tmpDest = `${dest}.tmp-${process.pid}-${Date.now()}`
  try {
    copyTreeSafely(src, tmpDest)
    renameSync(tmpDest, dest)
  } catch (err) {
    try { rmSync(tmpDest, { recursive: true, force: true }) } catch { /* ignore */ }
    throw err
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
    const candidates: Array<{ src: string; dest: string; srcPkgDir: string; destPkgDir: string }> = []

    const rootSrc = join(depRoot, 'node_modules')
    if (isRealDirectory(rootSrc) && existsSync(join(worktree, 'package.json'))) {
      candidates.push({
        src: rootSrc,
        dest: join(worktree, 'node_modules'),
        srcPkgDir: depRoot,
        destPkgDir: worktree,
      })
    }

    let entries: Dirent[] = []
    try {
      entries = readdirSync(depRoot, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP_NESTED_DIRS.has(entry.name)) continue
      const nestedSrc = join(depRoot, entry.name, 'node_modules')
      if (!isRealDirectory(nestedSrc)) continue
      // The new worktree must already have the sibling package.json (after dependency cherry-pick).
      if (!existsSync(join(worktree, entry.name, 'package.json'))) continue
      candidates.push({
        src: nestedSrc,
        dest: join(worktree, entry.name, 'node_modules'),
        srcPkgDir: join(depRoot, entry.name),
        destPkgDir: join(worktree, entry.name),
      })
    }

    for (const candidate of candidates) {
      if (existsSync(candidate.dest)) continue
      const tmpDest = `${candidate.dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      try {
        const srcFp = manifestFingerprint(candidate.srcPkgDir)
        const destFp = manifestFingerprint(candidate.destPkgDir)
        if (srcFp && destFp && srcFp !== destFp) {
          continue
        }
        const size = directorySize(candidate.src)
        if (size > maxBytes) {
          console.warn(`[u14] 跳过复用依赖 node_modules（${candidate.src}: ${size} bytes > ${maxBytes}）`)
          continue
        }
        mkdirSync(dirname(candidate.dest), { recursive: true })
        copyTreeSafely(candidate.src, tmpDest)
        renameSync(tmpDest, candidate.dest)
      } catch (err) {
        try { rmSync(tmpDest, { recursive: true, force: true }) } catch { /* ignore */ }
        console.warn('[u14] 复用依赖 node_modules 失败（不阻断）:', err instanceof Error ? err.message : String(err))
      }
    }
  }
}
