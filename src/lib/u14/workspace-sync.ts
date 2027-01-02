/**
 * Multi-round U14 workspace synchronization (P0-7).
 *
 * When a user starts a new round of tasks in an existing session (after prior
 * tasks have been accepted / settled and no unaccepted worktrees remain),
 * syncs `paths.integration` (`accepted`) with the live `projectDir` so Round 2
 * sees manual user edits, new files, or branch switches instead of running on a
 * stale Round 1 snapshot.
 *
 * Any sync commit is recorded in `meta.acceptedOrder` as `sync:<sha>` so
 * subsequent `rollbackTask` replays preserve the synced external edits.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { shouldExclude } from './exclusions'
import { git } from './git'
import { getWorkspacePaths, normalizeRelative, samePath } from './paths'
import { readMeta, writeMeta } from './workspace'

export interface SyncIntegrationOptions {
  sessionId: string
  projectDir: string
  workspaceRoot?: string
}

export interface SyncIntegrationResult {
  synced: boolean
  commitSha?: string
  reason?: string
}

function hasStagedChanges(repoDir: string): boolean {
  try {
    git(['-C', repoDir, 'diff', '--cached', '--quiet'])
    return false
  } catch {
    return true
  }
}

function hasActiveTaskWorktreeDirs(tasksDir: string): boolean {
  if (!existsSync(tasksDir)) return false
  try {
    return readdirSync(tasksDir, { withFileTypes: true }).some(e => e.isDirectory())
  } catch {
    return true
  }
}

function tryFastSharedGitSync(
  absProject: string,
  integrationDir: string,
  acceptedSha: string,
): { handled: boolean; changed: boolean } {
  try {
    const inside = git(['-C', absProject, 'rev-parse', '--is-inside-work-tree']).trim() === 'true'
    if (!inside) return { handled: false, changed: false }
    const dirty = git(['-C', absProject, 'status', '--porcelain', '--untracked-files=normal']).trim()
    if (dirty.length > 0) return { handled: false, changed: false }
    const projectHead = git(['-C', absProject, 'rev-parse', '--verify', 'HEAD']).trim()
    if (!projectHead) return { handled: false, changed: false }
    if (projectHead.toLowerCase() === acceptedSha.toLowerCase()) {
      return { handled: true, changed: false }
    }
    // In git-shared mode, alternates already exposes new commits made in absProject.
    git(['-C', integrationDir, 'cat-file', '-e', `${projectHead}^{commit}`])
    try {
      git(['-C', integrationDir, 'diff', '--quiet', 'HEAD', projectHead])
      return { handled: true, changed: false }
    } catch {
      // Tree actually differs; load exact tree from projectHead onto accepted index & worktree.
    }
    git(['-C', integrationDir, 'read-tree', '-u', '--reset', projectHead])
    return { handled: true, changed: hasStagedChanges(integrationDir) }
  } catch {
    return { handled: false, changed: false }
  }
}

function mirrorProjectTreeToIntegration(absProject: string, integrationDir: string): void {
  // 1. Remove tracked files in integration that were deleted from projectDir.
  const trackedRaw = git(['-C', integrationDir, 'ls-files', '-z'])
  for (const rawRel of trackedRaw.split('\0')) {
    const rel = normalizeRelative(rawRel)
    if (!rel) continue
    const src = join(absProject, rel)
    if (!existsSync(src)) {
      const dest = join(integrationDir, rel)
      if (existsSync(dest)) rmSync(dest, { force: true })
    }
  }

  // 2. Copy new or modified non-excluded regular files from projectDir.
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = normalizeRelative(relative(absProject, full))
      if (!rel || shouldExclude(rel)) continue
      try {
        const lst = lstatSync(full)
        if (lst.isSymbolicLink()) continue
        if (lst.isDirectory()) {
          walk(full)
          continue
        }
        if (!lst.isFile()) continue
        const dest = join(integrationDir, rel)
        let identical = false
        if (existsSync(dest)) {
          try {
            const dstStat = lstatSync(dest)
            if (dstStat.isFile() && dstStat.size === lst.size) {
              identical = readFileSync(full).equals(readFileSync(dest))
            }
          } catch {
            identical = false
          }
        }
        if (!identical) {
          mkdirSync(dirname(dest), { recursive: true })
          copyFileSync(full, dest)
        }
      } catch {
        // Skip transiently unreadable entries; git status will reflect real tree.
      }
    }
  }
  walk(absProject)
}

/**
 * Synchronize an idle U14 session's `integration` (`accepted`) branch with live
 * `projectDir` before starting a new round of tasks. No-op when unaccepted task
 * worktrees exist, a review operation is pending, or files have not diverged.
 */
export function syncIntegrationWithProjectDir({
  sessionId,
  projectDir,
  workspaceRoot,
}: SyncIntegrationOptions): SyncIntegrationResult {
  const absProject = resolve(projectDir)
  const paths = getWorkspacePaths(sessionId, workspaceRoot)
  if (!existsSync(paths.metaPath) || !existsSync(paths.integration) || !existsSync(absProject)) {
    return { synced: false, reason: 'workspace_not_initialized' }
  }

  const meta = readMeta(sessionId, workspaceRoot)
  if (!samePath(meta.projectDir, absProject)) {
    return { synced: false, reason: 'project_mismatch' }
  }
  if (meta.operation && meta.operation.stage !== 'done') {
    return { synced: false, reason: 'operation_pending' }
  }
  if (meta.activeBatch) {
    return { synced: false, reason: 'active_batch' }
  }
  if (hasActiveTaskWorktreeDirs(paths.tasksDir)) {
    return { synced: false, reason: 'active_worktrees' }
  }

  git(['-C', paths.integration, 'checkout', 'accepted'])

  let hasChangesToCommit = false
  if (meta.workspaceMode === 'git-shared') {
    const fast = tryFastSharedGitSync(absProject, paths.integration, meta.acceptedSha)
    if (fast.handled) {
      hasChangesToCommit = fast.changed
    } else {
      mirrorProjectTreeToIntegration(absProject, paths.integration)
      git(['-C', paths.integration, 'add', '-A'])
      hasChangesToCommit = hasStagedChanges(paths.integration)
    }
  } else {
    mirrorProjectTreeToIntegration(absProject, paths.integration)
    git(['-C', paths.integration, 'add', '-A'])
    hasChangesToCommit = hasStagedChanges(paths.integration)
  }

  if (!hasChangesToCommit) {
    return { synced: false, reason: 'up_to_date' }
  }

  git(['-C', paths.integration, 'commit', '-m', 'agenthub sync with projectDir'], undefined, {
    env: { GIT_EDITOR: 'true' },
  })
  const newSha = git(['-C', paths.integration, 'rev-parse', 'HEAD']).trim()

  meta.acceptedSha = newSha
  meta.lastStableAcceptedSha = newSha
  meta.acceptedOrder = [...meta.acceptedOrder, `sync:${newSha}`]
  writeMeta(sessionId, meta, workspaceRoot)
  return { synced: true, commitSha: newSha }
}
