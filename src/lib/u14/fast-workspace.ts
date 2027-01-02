/**
 * U14 Large-Repo Fast Mode via shared-object native Git worktrees (Phase 2.11 #3).
 *
 * Instead of `cpSync` + `git add -A` + `git commit` + synchronous full-tree SHA-256
 * (which stalls on 5,000+ file repositories), clean Git repositories initialize
 * `<sessionRoot>/integration` via `git clone --shared --no-tags --single-branch`:
 * - Zero object duplication (reads `projectDir/.git/objects` read-only via alternates)
 * - Zero mutation to user's `projectDir/.git` (no stray branches/worktrees in user repo)
 * - Removes `origin` remote immediately so task worktrees can never push back into `projectDir`
 * - Builds `manifest.json` in one `git ls-tree -r -l -z HEAD` call (ms instead of tens of seconds)
 *
 * Non-git directories, dirty working trees, or `AGENTHUB_U14_WORKSPACE_MODE=copy`
 * automatically keep the existing private-git copy fallback.
 */
import {
  getU14FastThreshold,
  getU14WorkspaceMode,
  type U14WorkspaceMode,
} from '@/lib/contracts/workspace-config'
import { writeGitExclude } from './exclusions'
import { configureRepo, git } from './git'
import { normalizeRelative } from './paths'
import type { Manifest, WorkspacePaths } from './types'

export type FastGitProbeResult =
  | { eligible: true; headSha: string; trackedFileCount: number }
  | { eligible: false; reason: string; trackedFileCount?: number }

export function probeFastGitWorkspaceEligibility(
  absProject: string,
  opts?: { mode?: U14WorkspaceMode; threshold?: number },
): FastGitProbeResult {
  const mode = opts?.mode ?? getU14WorkspaceMode()
  if (mode === 'copy') {
    return { eligible: false, reason: 'mode_copy' }
  }

  let insideWorkTree = false
  try {
    insideWorkTree = git(['-C', absProject, 'rev-parse', '--is-inside-work-tree']).trim() === 'true'
  } catch {
    insideWorkTree = false
  }
  if (!insideWorkTree) {
    return { eligible: false, reason: 'not_git_repo' }
  }

  let headSha = ''
  try {
    headSha = git(['-C', absProject, 'rev-parse', '--verify', 'HEAD']).trim()
  } catch {
    headSha = ''
  }
  if (!headSha) {
    return { eligible: false, reason: 'no_head_commit' }
  }

  try {
    const status = git(['-C', absProject, 'status', '--porcelain', '--untracked-files=normal']).trim()
    if (status.length > 0) {
      return { eligible: false, reason: 'dirty_worktree' }
    }
  } catch {
    return { eligible: false, reason: 'status_failed' }
  }

  let trackedFileCount = 0
  try {
    const rawList = git(['-C', absProject, 'ls-files', '-z'])
    trackedFileCount = rawList ? rawList.split('\0').filter(Boolean).length : 0
  } catch {
    return { eligible: false, reason: 'ls_files_failed' }
  }

  const threshold = opts?.threshold ?? getU14FastThreshold()
  if (mode === 'auto' && trackedFileCount < threshold) {
    return { eligible: false, reason: 'below_threshold', trackedFileCount }
  }

  return { eligible: true, headSha, trackedFileCount }
}

/**
 * Build `manifest.json` from Git's tree object index in a single `git ls-tree`
 * call (zero per-file disk reads or synchronous SHA-256).
 */
export function buildGitTreeManifest(integrationDir: string, ref: string): Manifest {
  const raw = git(['-C', integrationDir, 'ls-tree', '-r', '-l', '-z', ref])
  const result: Manifest = {}
  if (!raw) return result

  for (const record of raw.split('\0')) {
    if (!record) continue
    const tabIdx = record.indexOf('\t')
    if (tabIdx <= 0) continue
    const metaPart = record.slice(0, tabIdx).trim()
    const pathPart = normalizeRelative(record.slice(tabIdx + 1))
    if (!pathPart) continue
    const tokens = metaPart.split(/\s+/)
    if (tokens.length < 4) continue
    const [modeStr, typeStr, objectSha, sizeStr] = tokens
    if (typeStr !== 'blob') continue
    const size = Number.parseInt(sizeStr, 10)
    const mode = Number.parseInt(modeStr, 8)
    result[pathPart] = {
      sha256: `git-blob:${objectSha}`,
      gitBlob: objectSha,
      size: Number.isFinite(size) ? size : 0,
      mode: Number.isFinite(mode) ? mode : 0o100644,
    }
  }
  return result
}

/**
 * Initialize `paths.integration` using `git clone --shared` against a clean
 * local Git repository, preserving full U14 isolation (`base` / `accepted`
 * branches, zero writes to `projectDir/.git`, and `origin` remote stripped).
 */
export function initFastSharedIntegrationRepo(
  absProject: string,
  paths: WorkspacePaths,
): { baselineSha: string; manifest: Manifest } {
  const hooksPath = paths.emptyHooksDir.replace(/\\/g, '/')
  git([
    'clone',
    '--shared',
    '--no-tags',
    '--single-branch',
    '-c', 'core.autocrlf=false',
    '-c', 'core.safecrlf=false',
    '-c', `core.hooksPath=${hooksPath}`,
    absProject,
    paths.integration,
  ])
  configureRepo(paths.integration, paths.emptyHooksDir)
  writeGitExclude(paths.integration)
  // Disconnect `origin` so agents inside task worktrees can never push back into projectDir.
  try {
    git(['remote', 'remove', 'origin'], paths.integration)
  } catch {
    // origin may already be absent
  }

  const baselineSha = git(['rev-parse', 'HEAD'], paths.integration).trim()
  // Checkout `accepted` BEFORE updating `base` so repos whose current branch is
  // already named `base` do not fail `git branch -f base`.
  git(['checkout', '-B', 'accepted', baselineSha], paths.integration)
  git(['branch', '-f', 'base', baselineSha], paths.integration)
  const manifest = buildGitTreeManifest(paths.integration, baselineSha)
  return { baselineSha, manifest }
}
