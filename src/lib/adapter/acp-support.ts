/**
 * Private support helpers for AcpAdapter (errors, bounded promises, tool
 * side-effect classification). Kept separate from the adapter so the main
 * connection/queue state machine stays within the 800-line architecture cap.
 */
import type * as acp from '@agentclientprotocol/sdk'

export class AcpTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpTimeoutError'
  }
}

export class AcpChildExitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpChildExitError'
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AcpTimeoutError(`${label} 超时（${ms}ms）`)), ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

export function textOfContent(content: acp.ContentBlock): string | null {
  return content.type === 'text' ? content.text : null
}

export function summarizeToolInput(update: acp.ToolCallUpdate | acp.ToolCall): Record<string, unknown> {
  const raw = update.rawInput
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  return {}
}

const READ_ONLY_TOOL_NAMES = new Set([
  'read', 'read_file', 'readfile', 'glob', 'grep', 'list', 'ls', 'list_files', 'listfiles', 'search', 'find',
])
const WRITE_TOOL_NAMES = new Set([
  'write', 'write_file', 'writefile', 'edit', 'patch', 'apply_patch', 'bash', 'shell', 'execute', 'delete', 'move', 'rm', 'mkdir', 'fetch', 'webfetch', 'websearch',
])

function firstWord(text: string): string {
  return text.trim().toLowerCase().split(/[\s:(\[/]+/)[0] || ''
}

/**
 * Pure read-only tools (read/glob/grep/list/ls) must not mark the turn as
 * side-effecting: an idle disconnect after only reads is safe to retry.
 */
export function isReadOnlyToolUpdate(update: unknown): boolean {
  const u = (update || {}) as { title?: unknown; kind?: unknown; rawInput?: unknown }
  const kind = typeof u.kind === 'string' ? u.kind.trim().toLowerCase() : ''
  if (kind && !['read', 'search', 'think', 'other', ''].includes(kind)) return false
  const names = new Set<string>()
  if (kind) names.add(kind)
  if (typeof u.title === 'string' && u.title.trim()) {
    names.add(u.title.trim().toLowerCase())
    names.add(firstWord(u.title))
  }
  const raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput as Record<string, unknown> : {}
  for (const key of ['tool', 'toolName', 'name', 'tool_name']) {
    const value = raw[key]
    if (typeof value === 'string' && value.trim()) {
      names.add(value.trim().toLowerCase())
      names.add(firstWord(value))
    }
  }
  if ([...names].some(name => WRITE_TOOL_NAMES.has(name))) return false
  if ([...names].some(name => READ_ONLY_TOOL_NAMES.has(name))) return true
  return kind === 'read' || kind === 'search' || kind === 'think'
}

/**
 * Update `readOnlyIds` and return true when this tool event proves a side effect.
 * Updates without tool identity inherit the original tool_call's read-only status.
 */
export function noteToolUpdateSideEffect(update: unknown, readOnlyIds: Set<string>): boolean {
  const u = update as { sessionUpdate?: unknown; toolCallId?: unknown; title?: unknown; kind?: unknown; rawInput?: unknown }
  const callId = typeof u.toolCallId === 'string' ? u.toolCallId : ''
  if (u.sessionUpdate === 'tool_call') {
    if (isReadOnlyToolUpdate(u)) {
      if (callId) readOnlyIds.add(callId)
      return false
    }
    if (callId) readOnlyIds.delete(callId)
    return true
  }
  if ((callId && readOnlyIds.has(callId)) || isReadOnlyToolUpdate(u)) {
    if (callId) readOnlyIds.add(callId)
    return false
  }
  return !!(u.title || u.kind || (u.rawInput && typeof u.rawInput === 'object' && Object.keys(u.rawInput).length > 0))
}

const OPENCODE_MODE_RETRY_DELAYS_MS = [250, 500, 1000] as const

/**
 * OpenCode v2.6+ asynchronously emits `config.updated` to register custom
 * `agents` from `OPENCODE_CONFIG_CONTENT` after `session/new` returns. Under
 * concurrent startup, `session/set_mode('agenthub')` can race that registration
 * and transiently fail with `mode not found: agenthub`. Retry briefly only for
 * that specific race.
 */
export async function applySessionModeWithRetry(opts: {
  platform?: string
  modeId: string
  requestSetMode: () => Promise<unknown>
  delaysMs?: readonly number[]
}): Promise<boolean> {
  const { platform, modeId, requestSetMode, delaysMs = OPENCODE_MODE_RETRY_DELAYS_MS } = opts
  const retryable = platform === 'opencode' && modeId === 'agenthub'
  for (let attempt = 0; ; attempt++) {
    try {
      await requestSetMode()
      return true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (retryable && /mode not found/i.test(msg) && attempt < delaysMs.length) {
        await new Promise(resolve => setTimeout(resolve, delaysMs[attempt]))
        continue
      }
      console.warn(`[acp] 设置模式 ${modeId} 失败：${msg}`)
      return false
    }
  }
}
