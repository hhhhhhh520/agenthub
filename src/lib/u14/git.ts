/**
 * Thin git wrapper for the U14 core. Always uses an args array (never a
 * shell), with a fixed timeout and identity configured per repository.
 */
import { execFileSync } from 'child_process'

export interface GitOptions {
  timeout?: number
  env?: Record<string, string | undefined>
}

export function git(args: string[], cwd?: string, opts: GitOptions = {}): string {
  return execFileSync('git', args, {
    cwd: cwd || process.cwd(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      ...opts.env,
    },
  })
}

export function gitBuffer(args: string[], cwd?: string, opts: GitOptions = {}): Buffer {
  return execFileSync('git', args, {
    cwd: cwd || process.cwd(),
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      ...opts.env,
    },
  })
}

function gitPath(p: string): string {
  return p.replace(/\\/g, '/')
}

/** Apply the deterministic repo-local config required by docs §3.4. */
export function configureRepo(repo: string, emptyHooksDir: string): void {
  git(['config', 'core.autocrlf', 'false'], repo)
  git(['config', 'core.safecrlf', 'false'], repo)
  git(['config', 'core.hooksPath', gitPath(emptyHooksDir)], repo)
  git(['config', 'user.name', 'AgentHub'], repo)
  git(['config', 'user.email', 'agenthub@local'], repo)
  // Enable per-worktree config (Git 2.20+) so task-specific excludes never pollute sibling tasks.
  try {
    git(['config', 'extensions.worktreeConfig', 'true'], repo)
  } catch {
    // Graceful fallback on older Git binaries
  }
}

export function isAncestorCommit(
  repo: string,
  ancestor: string,
  descendant = 'HEAD',
  gitFn: typeof git = git,
): boolean {
  try {
    gitFn(['-C', repo, 'merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

export function parentCommitSha(
  repo: string,
  commitSha: string,
  gitFn: typeof git = git,
): string | null {
  try {
    return gitFn(['-C', repo, 'rev-parse', '--verify', `${commitSha}^`]).trim()
  } catch {
    return null
  }
}

/**
 * Apply a task commit onto `repo`. Normally each task branch holds a single
 * atomic commit directly on top of `baseSha`; if a legacy or multi-commit
 * branch has intermediate commits between `baseSha` and `commitSha`, squash-apply
 * the full `baseSha..commitSha` range so earlier commits are never dropped.
 */
export function cherryPickCommitOrRange(
  repo: string,
  commitSha: string,
  baseSha?: string,
  commitMessage?: string,
  gitFn: typeof git = git,
): void {
  const parent = parentCommitSha(repo, commitSha, gitFn)
  const needsRange = !!baseSha
    && baseSha.toLowerCase() !== commitSha.toLowerCase()
    && parent?.toLowerCase() !== baseSha.toLowerCase()
    && isAncestorCommit(repo, baseSha, commitSha, gitFn)

  if (!needsRange) {
    gitFn(['-C', repo, 'cherry-pick', commitSha], repo, {
      env: { GIT_EDITOR: 'true' },
    })
    return
  }

  try {
    gitFn(['-C', repo, 'cherry-pick', '--no-commit', `${baseSha}..${commitSha}`], repo, {
      env: { GIT_EDITOR: 'true' },
    })
    const staged = gitFn(['-C', repo, 'status', '--porcelain']).trim()
    if (staged) {
      gitFn(['-C', repo, 'commit', '-m', commitMessage || `task ${commitSha.slice(0, 8)}`], repo, {
        env: { GIT_EDITOR: 'true' },
      })
    }
  } catch (err) {
    try { gitFn(['-C', repo, 'cherry-pick', '--abort'], repo) } catch { /* ignore */ }
    try { gitFn(['-C', repo, 'reset', '--hard', 'HEAD'], repo) } catch { /* ignore */ }
    throw err
  }
}
