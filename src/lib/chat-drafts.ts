/**
 * 客户端会话草稿、建群首条需求交接与最近会话记忆（纯浏览器存储，安全降级）。
 */

const DRAFT_PREFIX = 'agenthub:draft:'
const PENDING_PROMPT_PREFIX = 'agenthub:pending-prompt:'
const LAST_SESSION_KEY = 'agenthub:last-session-id'
const MAX_DRAFT_CHARS = 32_000

function getSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null
  } catch {
    return null
  }
}

function getLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function loadSessionDraft(sessionId: string | null | undefined): string {
  if (!sessionId) return ''
  const store = getSessionStorage()
  if (!store) return ''
  try {
    return store.getItem(DRAFT_PREFIX + sessionId) || ''
  } catch {
    return ''
  }
}

export function saveSessionDraft(sessionId: string | null | undefined, text: string): void {
  if (!sessionId) return
  const store = getSessionStorage()
  if (!store) return
  try {
    if (!text) {
      store.removeItem(DRAFT_PREFIX + sessionId)
      return
    }
    store.setItem(DRAFT_PREFIX + sessionId, text.slice(0, MAX_DRAFT_CHARS))
  } catch {
    // ignore quota / storage errors
  }
}

export function clearSessionDraft(sessionId: string | null | undefined): void {
  saveSessionDraft(sessionId, '')
}

/**
 * 创建群聊后暂存用户填写的需求文本，进入对应会话时自动取出并发送一次。
 */
export function setPendingInitialPrompt(sessionId: string, prompt: string): void {
  const trimmed = prompt.trim()
  if (!sessionId || !trimmed) return
  const store = getSessionStorage()
  if (!store) return
  try {
    store.setItem(PENDING_PROMPT_PREFIX + sessionId, trimmed.slice(0, MAX_DRAFT_CHARS))
  } catch {
    // ignore storage errors
  }
}

/**
 * 原子读取并删除待发首条需求，确保 React 严格模式或刷新不会重复发送。
 */
export function consumePendingInitialPrompt(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null
  const store = getSessionStorage()
  if (!store) return null
  try {
    const key = PENDING_PROMPT_PREFIX + sessionId
    const value = store.getItem(key)
    if (!value) return null
    store.removeItem(key)
    const trimmed = value.trim()
    return trimmed || null
  } catch {
    return null
  }
}

export function loadLastActiveSessionId(): string | null {
  const store = getLocalStorage()
  if (!store) return null
  try {
    const id = store.getItem(LAST_SESSION_KEY)?.trim()
    return id || null
  } catch {
    return null
  }
}

export function saveLastActiveSessionId(sessionId: string | null | undefined): void {
  const store = getLocalStorage()
  if (!store) return
  try {
    if (!sessionId) {
      store.removeItem(LAST_SESSION_KEY)
      return
    }
    store.setItem(LAST_SESSION_KEY, sessionId)
  } catch {
    // ignore storage errors
  }
}
