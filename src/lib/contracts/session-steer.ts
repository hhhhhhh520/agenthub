/**
 * Mid-flight Steer queue storage & prompt formatter (pure L0 contract).
 *
 * Allows the user to queue corrective guidance while a session is actively
 * running without breaking the single-session execution mutex or killing
 * in-flight agent subprocesses. Pending notes activate automatically on the
 * next batch dispatch or correction retry and stay active for the remainder
 * of that `runId` unless dismissed by the user.
 *
 * Persistence path (zero Prisma schema change):
 *   <AGENTHUB_WORKSPACE_ROOT>/runs/<sessionId>/steer-queue.json
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './task-contract'
import { getWorkspaceRoot } from './workspace-config'

export type SteerNoteStatus = 'pending' | 'applied' | 'dismissed'

export interface SteerNote {
  id: string
  content: string
  createdAt: string
  status: SteerNoteStatus
  targetTaskId?: string
  appliedRunId?: string
  appliedAt?: string
  appliedTaskIds?: string[]
  dismissedAt?: string
}

interface SteerQueueFile {
  version: 1
  sessionId: string
  updatedAt: string
  notes: SteerNote[]
}

export const MAX_STEER_NOTE_CHARS = 4000
export const MAX_PENDING_STEER_NOTES = 20
const MAX_STORED_STEER_NOTES = 100
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function assertSafeSessionId(sessionId: string): void {
  if (!sessionId || !SAFE_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error(`Unsafe sessionId for steer queue: ${JSON.stringify(sessionId)}`)
  }
}

export function getSessionSteerPath(sessionId: string, workspaceRoot?: string): string {
  assertSafeSessionId(sessionId)
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'runs', sessionId, 'steer-queue.json')
}

function readQueueFile(sessionId: string, workspaceRoot?: string): SteerQueueFile {
  const path = getSessionSteerPath(sessionId, workspaceRoot)
  if (!existsSync(path)) {
    return { version: 1, sessionId, updatedAt: new Date(0).toISOString(), notes: [] }
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SteerQueueFile>
    const notes = Array.isArray(parsed.notes)
      ? parsed.notes.filter((n): n is SteerNote =>
          !!n
          && typeof n === 'object'
          && typeof n.id === 'string'
          && typeof n.content === 'string'
          && (n.status === 'pending' || n.status === 'applied' || n.status === 'dismissed'),
        )
      : []
    return {
      version: 1,
      sessionId,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      notes,
    }
  } catch {
    return { version: 1, sessionId, updatedAt: new Date(0).toISOString(), notes: [] }
  }
}

function writeQueueFile(file: SteerQueueFile, workspaceRoot?: string): void {
  const path = getSessionSteerPath(file.sessionId, workspaceRoot)
  const trimmedNotes = file.notes.length > MAX_STORED_STEER_NOTES
    ? file.notes.slice(-MAX_STORED_STEER_NOTES)
    : file.notes
  writeJsonAtomic(path, {
    version: 1,
    sessionId: file.sessionId,
    updatedAt: new Date().toISOString(),
    notes: trimmedNotes,
  } satisfies SteerQueueFile)
}

export function readSteerNotes(sessionId: string, workspaceRoot?: string): SteerNote[] {
  return readQueueFile(sessionId, workspaceRoot).notes
}

export function appendSteerNote(params: {
  sessionId: string
  content: string
  targetTaskId?: string
  workspaceRoot?: string
}): SteerNote {
  const trimmed = params.content.trim()
  if (!trimmed) {
    throw new Error('插话内容不能为空')
  }
  if (trimmed.length > MAX_STEER_NOTE_CHARS) {
    throw new Error(`插话内容不能超过 ${MAX_STEER_NOTE_CHARS} 个字符`)
  }
  if (params.targetTaskId && !SAFE_ID_RE.test(params.targetTaskId)) {
    throw new Error('targetTaskId 格式非法')
  }

  const queue = readQueueFile(params.sessionId, params.workspaceRoot)
  const pendingCount = queue.notes.filter(n => n.status === 'pending').length
  if (pendingCount >= MAX_PENDING_STEER_NOTES) {
    throw new Error(`待生效插话已达上限（${MAX_PENDING_STEER_NOTES} 条），请先等待生效或撤回旧条`)
  }

  const note: SteerNote = {
    id: randomUUID(),
    content: trimmed,
    createdAt: new Date().toISOString(),
    status: 'pending',
    ...(params.targetTaskId ? { targetTaskId: params.targetTaskId } : {}),
  }
  queue.notes.push(note)
  writeQueueFile(queue, params.workspaceRoot)
  return note
}

export function dismissSteerNote(params: {
  sessionId: string
  noteId: string
  workspaceRoot?: string
}): { dismissed: boolean; notes: SteerNote[] } {
  const queue = readQueueFile(params.sessionId, params.workspaceRoot)
  let dismissed = false
  const now = new Date().toISOString()
  for (const note of queue.notes) {
    if (note.id === params.noteId && note.status !== 'dismissed') {
      note.status = 'dismissed'
      note.dismissedAt = now
      dismissed = true
      break
    }
  }
  if (dismissed) {
    writeQueueFile(queue, params.workspaceRoot)
  }
  return { dismissed, notes: queue.notes }
}

/** Expire all unconsumed pending steer notes (e.g. when execution finishes or a new plan starts). */
export function expirePendingSteerNotes(sessionId: string, workspaceRoot?: string): number {
  const queue = readQueueFile(sessionId, workspaceRoot)
  let expired = 0
  const now = new Date().toISOString()
  for (const note of queue.notes) {
    if (note.status === 'pending') {
      note.status = 'dismissed'
      note.dismissedAt = now
      expired += 1
    }
  }
  if (expired > 0) {
    writeQueueFile(queue, workspaceRoot)
  }
  return expired
}

export interface BatchSteerActivation {
  newlyActivated: SteerNote[]
  activeNotes: SteerNote[]
  notesByTaskId: Map<string, SteerNote[]>
}

/**
 * Activate any pending steer notes targeting `batchTaskIds` (or the whole session)
 * and include notes already activated earlier within the same `runId` so later
 * batches in the same run remain consistent with the user's mid-flight guidance.
 */
export function collectAndActivateSteerNotesForBatch(params: {
  sessionId: string
  runId: string
  batchTaskIds: string[]
  workspaceRoot?: string
}): BatchSteerActivation {
  const notesByTaskId = new Map<string, SteerNote[]>()
  if (params.batchTaskIds.length === 0) {
    return { newlyActivated: [], activeNotes: [], notesByTaskId }
  }

  const queue = readQueueFile(params.sessionId, params.workspaceRoot)
  if (queue.notes.length === 0) {
    return { newlyActivated: [], activeNotes: [], notesByTaskId }
  }

  const batchSet = new Set(params.batchTaskIds)
  const newlyActivated: SteerNote[] = []
  const activeNotes: SteerNote[] = []
  const now = new Date().toISOString()
  let mutated = false

  for (const note of queue.notes) {
    if (note.status === 'dismissed') continue
    const appliesToIds = note.targetTaskId
      ? (batchSet.has(note.targetTaskId) ? [note.targetTaskId] : [])
      : params.batchTaskIds

    if (appliesToIds.length === 0) continue

    if (note.status === 'pending') {
      note.status = 'applied'
      note.appliedRunId = params.runId
      note.appliedAt = now
      note.appliedTaskIds = [...appliesToIds]
      newlyActivated.push({ ...note })
      activeNotes.push({ ...note })
      mutated = true
      for (const id of appliesToIds) {
        const list = notesByTaskId.get(id) ?? []
        list.push(note)
        notesByTaskId.set(id, list)
      }
    } else if (note.status === 'applied' && note.appliedRunId === params.runId) {
      const merged = new Set([...(note.appliedTaskIds ?? []), ...appliesToIds])
      if (merged.size !== (note.appliedTaskIds?.length ?? 0)) {
        note.appliedTaskIds = [...merged]
        mutated = true
      }
      activeNotes.push({ ...note })
      for (const id of appliesToIds) {
        const list = notesByTaskId.get(id) ?? []
        list.push(note)
        notesByTaskId.set(id, list)
      }
    }
  }

  if (mutated) {
    writeQueueFile(queue, params.workspaceRoot)
  }

  return { newlyActivated, activeNotes, notesByTaskId }
}

/** Format active steer notes as a concise numbered directive block for prompt injection. */
export function formatSteerNotesForPrompt(notes: SteerNote[]): string | undefined {
  if (!notes || notes.length === 0) return undefined
  const lines = notes.map((note, idx) => `${idx + 1}. ${note.content}`)
  return lines.join('\n')
}
