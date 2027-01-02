/**
 * Shared session artifacts persisted alongside contracts (package 2.10 P0):
 *   <AGENTHUB_WORKSPACE_ROOT>/contracts/<sessionId>/architecture.md
 *
 * Kept outside the user projectDir so U14 diff/audit boundaries stay clean.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { getWorkspaceRoot } from './workspace-config'

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function assertSafeSegment(label: string, value: string): void {
  if (!value || !SAFE_ID_RE.test(value) || value === '.' || value === '..') {
    throw new Error(`Unsafe ${label} for session artifact path: ${JSON.stringify(value)}`)
  }
}

export function getSessionArchitecturePath(sessionId: string, workspaceRoot?: string): string {
  assertSafeSegment('sessionId', sessionId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'contracts', sessionId, 'architecture.md')
}

export function saveSessionArchitecture(
  sessionId: string,
  content: string,
  workspaceRoot?: string,
): { path: string; chars: number } {
  const path = getSessionArchitecturePath(sessionId, workspaceRoot)
  mkdirSync(dirname(path), { recursive: true })
  const payload = content.endsWith('\n') ? content : `${content}\n`
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`)
  writeFileSync(tmp, payload, 'utf8')
  try {
    renameSync(tmp, path)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      // Windows NTFS rename over an existing file can transiently EPERM under concurrent readers.
      writeFileSync(path, payload, 'utf8')
      try { unlinkSync(tmp) } catch { /* ignore */ }
      return { path, chars: content.length }
    }
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
  return { path, chars: content.length }
}

export function loadSessionArchitecture(sessionId: string, workspaceRoot?: string): string | null {
  const path = getSessionArchitecturePath(sessionId, workspaceRoot)
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export function clearSessionArchitecture(sessionId: string, workspaceRoot?: string): void {
  const path = getSessionArchitecturePath(sessionId, workspaceRoot)
  if (!existsSync(path)) return
  try {
    unlinkSync(path)
  } catch {
    // Best-effort stale artifact cleanup
  }
}
