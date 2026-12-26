/**
 * U14 per-task node_modules seeding (pure fs helpers, no DB/UI).
 *
 * Root node_modules comes from projectDir and is bounded strictly. Nested
 * package node_modules (e.g. frontend/node_modules, path depth 2) can be
 * reused read-only from dependency task worktrees when the new worktree has
 * the sibling package.json; failures only warn and never block the task.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, type Dirent } from 'fs'
import { dirname, join } from 'path'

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

function copyTreeSkippingSymlinks(src: string, dest: string): void {
  cpSync(src, dest, {
    recursive: true,
    filter: (sourcePath) => {
      try {
        return !lstatSync(sourcePath).isSymbolicLink()
      } catch {
        return false
      }
    },
  })
}

export function copyRootNodeModules(projectDir: string, worktree: string, maxBytes: number): void {
  const src = join(projectDir, 'node_modules')
  if (!existsSync(src)) return
  const size = directorySize(src)
  if (size > maxBytes) {
    throw new Error(`node_modules (${size} bytes) exceeds limit ${maxBytes}; use nodeModulesMode 'none'`)
  }
  copyTreeSkippingSymlinks(src, join(worktree, 'node_modules'))
}

export interface NestedNodeModulesReuseOptions {
  worktree: string
  dependencyTaskIds: string[]
  tasksDir: string
  maxBytes: number
}

export function reuseNestedNodeModulesFromDependencies(opts: NestedNodeModulesReuseOptions): void {
  const { worktree, dependencyTaskIds, tasksDir, maxBytes } = opts
  for (const depTaskId of dependencyTaskIds) {
    const depRoot = join(tasksDir, depTaskId)
    if (!isRealDirectory(depRoot)) continue
    const candidates: Array<{ src: string; dest: string }> = []

    const rootSrc = join(depRoot, 'node_modules')
    if (isRealDirectory(rootSrc) && existsSync(join(worktree, 'package.json'))) {
      candidates.push({ src: rootSrc, dest: join(worktree, 'node_modules') })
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
      candidates.push({ src: nestedSrc, dest: join(worktree, entry.name, 'node_modules') })
    }

    for (const candidate of candidates) {
      if (existsSync(candidate.dest)) continue
      try {
        const size = directorySize(candidate.src)
        if (size > maxBytes) {
          console.warn(`[u14] 跳过复用依赖 node_modules（${candidate.src}: ${size} bytes > ${maxBytes}）`)
          continue
        }
        mkdirSync(dirname(candidate.dest), { recursive: true })
        copyTreeSkippingSymlinks(candidate.src, candidate.dest)
      } catch (err) {
        console.warn('[u14] 复用依赖 node_modules 失败（不阻断）:', err instanceof Error ? err.message : String(err))
      }
    }
  }
}
