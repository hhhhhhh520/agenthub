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
}
