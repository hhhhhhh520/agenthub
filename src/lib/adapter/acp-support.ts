/**
 * Private support helpers for AcpAdapter (errors, bounded promises, tool
 * side-effect classification). Kept separate from the adapter so the main
 * connection/queue state machine stays within the 800-line architecture cap.
 */
import { readFileSync } from 'fs'
import type * as acp from '@agentclientprotocol/sdk'
import type { AgentTask, StreamChunk, StreamUsageData } from './types'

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

export function buildAcpPromptBlocks(
  task: AgentTask,
  systemPromptDelivery: 'system' | 'user',
): acp.ContentBlock[] {
  const blocks: acp.ContentBlock[] = []
  const systemPrefix = systemPromptDelivery === 'user' && task.systemPrompt
    ? `[角色设定]\n${task.systemPrompt}\n\n---\n\n`
    : ''
  const contextPrefix = task.context?.trim()
    ? `[历史上下文]\n${task.context.trim()}\n\n---\n\n`
    : ''
  blocks.push({ type: 'text', text: `${systemPrefix}${contextPrefix}${task.prompt}` })

  const nonImage = (task.attachments || []).filter(a => !a.mimeType.startsWith('image/'))
  if (nonImage.length > 0) {
    const list = nonImage.map(a => `- ${a.filename} (${a.path})`).join('\n')
    blocks.push({ type: 'text', text: `用户附带了以下文件，请使用工具读取：\n${list}` })
  }
  for (const attachment of (task.attachments || []).filter(a => a.mimeType.startsWith('image/'))) {
    try {
      blocks.push({
        type: 'image',
        data: readFileSync(attachment.path).toString('base64'),
        mimeType: attachment.mimeType,
      })
    } catch {
      // Missing attachment is not fatal; the prompt still proceeds.
    }
  }
  return blocks
}

export function extractAcpUsage(raw: unknown): StreamUsageData | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const candidate = (rec.usage && typeof rec.usage === 'object' ? rec.usage : null)
    ?? (rec._meta && typeof rec._meta === 'object' && (rec._meta as Record<string, unknown>).usage
      ? (rec._meta as Record<string, unknown>).usage
      : null)
    ?? rec
  if (!candidate || typeof candidate !== 'object') return null
  const u = candidate as Record<string, unknown>
  const pickNum = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = u[k]
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
    }
    return undefined
  }
  const inputTokens = pickNum('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens')
  const outputTokens = pickNum('outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens')
  const cachedReadTokens = pickNum('cachedReadTokens', 'cached_read_tokens', 'cacheReadInputTokens')
  const totalTokens = pickNum('totalTokens', 'total_tokens')
  const costObj = rec.cost && typeof rec.cost === 'object' ? rec.cost as Record<string, unknown> : null
  const costUsd = pickNum('costUsd', 'cost_usd', 'totalCostUsd')
    ?? (costObj && typeof costObj.amount === 'number' && Number.isFinite(costObj.amount) && costObj.amount >= 0
      ? costObj.amount
      : undefined)
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedReadTokens === undefined
    && totalTokens === undefined
    && costUsd === undefined
  ) {
    return null
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  }
}

export function mapAcpSessionUpdate(update: acp.SessionUpdate): StreamChunk | null {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = textOfContent(update.content)
      if (!text) return null
      // Claude Code plugins (e.g. mempalace) append a "Notice:" block after
      // the answer. It is UI chrome, not task output; keeping it would put
      // text after `VERIFY_RESULT: PASS` and fail the strict final-line gate.
      if (/^\s*(?:>\s*)?(?:\*\*)?Notice(?:\*\*)?:/i.test(text)) {
        return { type: 'status', content: 'plugin_notice' }
      }
      return { type: 'text', content: text }
    }
    case 'agent_thought_chunk': {
      const text = textOfContent(update.content)
      return text ? { type: 'thinking', content: text } : null
    }
    case 'tool_call': {
      const rawInput = summarizeToolInput(update)
      return {
        type: 'tool_use',
        content: update.title || update.kind || 'tool',
        data: { toolName: update.title || update.kind || 'tool', toolInput: rawInput },
      }
    }
    case 'tool_call_update': {
      const text = (update.content || [])
        .map(block => block.type === 'content' && block.content.type === 'text' ? block.content.text : '')
        .filter(Boolean)
        .join('\n')
      return {
        type: 'tool_result',
        content: text || update.status || 'tool update',
        data: { toolName: update.title || update.kind || 'tool' },
      }
    }
    case 'plan': {
      const entries = (update.entries || []).map(e => `- [${e.status}] ${e.content}`).join('\n')
      return entries ? { type: 'status', content: `plan\n${entries}` } : null
    }
    case 'current_mode_update':
      return { type: 'status', content: `mode:${update.currentModeId}` }
    case 'session_info_update':
      return update.title ? { type: 'status', content: `title:${update.title}` } : null
    default: {
      const usage = extractAcpUsage(update)
      const isCumulativeUpdate = (update as { sessionUpdate?: string }).sessionUpdate === 'usage_update'
      if (usage) return { type: 'status', content: 'usage', data: { usage, ...(isCumulativeUpdate ? { cumulativeCost: true } : {}) } }
      return null
    }
  }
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
