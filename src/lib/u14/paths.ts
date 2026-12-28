/**
 * U14 path layout + safety guards. Self-contained on purpose: the guards
 * mirror src/lib/path-safety.ts and src/lib/services/sensitive-paths.ts but
 * live in this module so the core stays independently testable/integratable.
 */
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, resolve, sep } from 'path'
import { lstatSync, realpathSync } from 'fs'
import type { WorkspacePaths } from './types'

export function getWorkspaceRoot(workspaceRoot?: string): string {
  const configured = workspaceRoot || process.env.AGENTHUB_WORKSPACE_ROOT
  return resolve(configured || join(tmpdir(), 'agenthub-workspaces'))
}

/**
 * Top-level subdirectories inside `<workspaceRoot>` that store shared platform
 * artifacts rather than individual U14 session worktree roots.
 */
export const RESERVED_WORKSPACE_DIRS: ReadonlySet<string> = new Set([
  'contracts',
  'proofs',
  'runs',
  'memory',
  'projects',
  '.opencode-isolated-config',
])

function isWithin(candidate: string, base: string): boolean {
  const c = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const b = process.platform === 'win32' ? base.toLowerCase() : base
  const prefix = b.endsWith(sep) ? b : b + sep
  return c === b || c.startsWith(prefix)
}

/**
 * Session directory name. Long absolute paths are shortened deterministically
 * (docs §3.2) so Windows MAX_PATH issues do not break worktree creation.
 */
export function sessionDirName(sessionId: string, baseRoot: string): string {
  const full = join(baseRoot, sessionId)
  if (full.length <= 220) return sessionId
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 8)
  return `s-${sessionId.slice(0, 8)}-${hash}`
}

export function getWorkspacePaths(sessionId: string, workspaceRoot?: string): WorkspacePaths {
  const baseRoot = getWorkspaceRoot(workspaceRoot)
  const root = join(baseRoot, sessionDirName(sessionId, baseRoot))
  return {
    sessionId,
    root,
    integration: join(root, 'integration'),
    tasksDir: join(root, 'tasks'),
    backupsDir: join(root, 'backups'),
    metaPath: join(root, 'meta.json'),
    manifestPath: join(root, 'manifest.json'),
    emptyHooksDir: join(root, 'empty-hooks'),
  }
}

/**
 * Workspace root guard (docs §5.1 + §9):
 * - must not be the shared projectDir, inside it, or an ancestor of it
 * - must not live inside the application source tree
 * - must not itself be a symlink/junction
 */
export function assertWorkspaceRootSafe(root: string, projectDir: string): void {
  const r = resolve(root)
  const p = resolve(projectDir)
  if (r === p || isWithin(r, p) || isWithin(p, r)) {
    throw new Error(`U14 workspace root must not overlap projectDir: ${r}`)
  }
  const appRoot = resolve(process.cwd())
  if (isWithin(r, appRoot)) {
    throw new Error(`U14 workspace root must not be inside the application source tree: ${r}`)
  }
  try {
    if (lstatSync(r).isSymbolicLink()) {
      throw new Error(`U14 workspace root must not be a symlink: ${r}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/** Guard used by quarantine/cleanup roots: same shape as workspace root guard. */
export function assertQuarantineRootSafe(root: string, sharedProjectDir: string): void {
  assertWorkspaceRootSafe(root, sharedProjectDir)
}

/** Normalize a repo-relative path for comparison (Windows separators, ./, /). */
export function normalizeRelative(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')
}

/** Compare paths using platform semantics (Windows is case-insensitive). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = resolve(p)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return norm(a) === norm(b)
}

function isTaskIdSafe(taskId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId) && taskId !== '.' && taskId !== '..'
}

export function assertTaskIdSafe(taskId: string): void {
  if (!isTaskIdSafe(taskId)) throw new Error(`Invalid task id: ${taskId}`)
}

const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i

function nearestExistingRealPath(target: string): string | null {
  let current = target
  while (true) {
    try {
      if (lstatSync(current).isSymbolicLink()) {
        try {
          return realpathSync(current)
        } catch {
          return null
        }
      }
    } catch {
      // not present at this level; fall through to realpath/parent
    }
    try {
      return realpathSync(current)
    } catch {
      const parent = dirname(current)
      if (parent === current) return null
      current = parent
    }
  }
}

/**
 * Accept-path guard (docs §5.2): relative, no traversal/drive/UNC/ADS,
 * no reserved names, no trailing dot/space, and no symlink escape.
 */
export function isAcceptPathSafe(relativePath: string, root: string): boolean {
  if (!relativePath || relativePath.trim() === '') return false
  if (isAbsolute(relativePath)) return false
  if (/^[A-Za-z]:/.test(relativePath)) return false // drive letter (Windows even on POSIX)
  if (/^[\\/]{2}/.test(relativePath)) return false // UNC
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) return false
  if (relativePath.includes(':')) return false // alternate data stream

  const parts = normalizeRelative(relativePath).split('/').filter(Boolean)
  if (parts.length === 0) return false
  for (const part of parts) {
    if (part === '..' || part === '.') return false
    if (WINDOWS_RESERVED.test(part)) return false
    if (part.endsWith('.') || part.endsWith(' ')) return false
  }

  const resolvedRoot = resolve(root)
  let realRoot: string | null = null
  try {
    realRoot = realpathSync(resolvedRoot)
  } catch {
    realRoot = null
  }
  const target = resolve(resolvedRoot, relativePath)
  if (realRoot === null) return isWithin(target, resolvedRoot)
  const realTarget = nearestExistingRealPath(target)
  return realTarget !== null && isWithin(realTarget, realRoot)
}

export function assertAcceptPathSafe(relativePath: string, root: string): void {
  if (!isAcceptPathSafe(relativePath, root)) {
    throw new Error(`Unsafe relative path: ${relativePath}`)
  }
}
