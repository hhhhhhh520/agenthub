import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  clearSessionDraft,
  consumePendingInitialPrompt,
  loadLastActiveSessionId,
  loadSessionDraft,
  saveLastActiveSessionId,
  saveSessionDraft,
  setPendingInitialPrompt,
} from '@/lib/chat-drafts'
import {
  deriveDesktopNotification,
  formatDocumentTitle,
  loadDesktopNotifyEnabled,
  saveDesktopNotifyEnabled,
  type ChatNotificationState,
} from '@/lib/chat-notifications'
import {
  buildMentionOptions,
  filterSlashCommands,
} from '@/components/chat/composer-panels'
import { SessionHeader } from '@/components/session-header'

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null },
    key(index: number) { return Array.from(map.keys())[index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, String(value)) },
  }
}

const baseState: ChatNotificationState = {
  phase: 'idle',
  phaseStep: '',
  awaitingInput: null,
  pendingPermissionCount: 0,
  loading: false,
  taskDone: 0,
  taskTotal: 0,
  taskFailed: 0,
  sessionTitle: '选机助手开发',
}

describe('chat-drafts', () => {
  const origWindow = globalThis.window

  beforeEach(() => {
    const ss = createMemoryStorage()
    const ls = createMemoryStorage()
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { sessionStorage: ss, localStorage: ls },
    })
  })

  afterEach(() => {
    if (origWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window')
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    }
  })

  it('isolates drafts per session and clears cleanly', () => {
    saveSessionDraft('s1', '需求 A\n第二行')
    saveSessionDraft('s2', '需求 B')
    expect(loadSessionDraft('s1')).toBe('需求 A\n第二行')
    expect(loadSessionDraft('s2')).toBe('需求 B')
    clearSessionDraft('s1')
    expect(loadSessionDraft('s1')).toBe('')
    expect(loadSessionDraft('s2')).toBe('需求 B')
  })

  it('consumes pending initial prompt atomically once only', () => {
    setPendingInitialPrompt('s-new', '  构建一个极简番茄钟应用  ')
    expect(consumePendingInitialPrompt('s-new')).toBe('构建一个极简番茄钟应用')
    expect(consumePendingInitialPrompt('s-new')).toBeNull()
  })

  it('persists last active session id', () => {
    expect(loadLastActiveSessionId()).toBeNull()
    saveLastActiveSessionId('session-42')
    expect(loadLastActiveSessionId()).toBe('session-42')
    saveLastActiveSessionId(null)
    expect(loadLastActiveSessionId()).toBeNull()
  })
})

describe('chat-notifications', () => {
  const origWindow = globalThis.window

  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: createMemoryStorage() },
    })
  })

  afterEach(() => {
    if (origWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window')
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    }
  })

  it('formats dynamic document title by priority (permission > awaiting > running > done)', () => {
    expect(formatDocumentTitle({ ...baseState, pendingPermissionCount: 2, loading: true }))
      .toContain('🔔 待审批 (2)')
    expect(formatDocumentTitle({ ...baseState, phase: 'alignment', awaitingInput: 'architect_plan' }))
      .toContain('✋ 待确认')
    expect(formatDocumentTitle({ ...baseState, phase: 'execution', loading: true, taskDone: 3, taskTotal: 10 }))
      .toContain('⚡ 3/10')
    expect(formatDocumentTitle({ ...baseState, phase: 'done', taskDone: 10, taskTotal: 10 }))
      .toContain('✅ 已完成 (10/10)')
    expect(formatDocumentTitle(baseState)).toBe('选机助手开发 · AgentHub')
  })

  it('emits desktop notifications only on real state transitions', () => {
    expect(deriveDesktopNotification(null, { ...baseState, pendingPermissionCount: 1 })).toBeNull()

    const perm = deriveDesktopNotification(baseState, { ...baseState, pendingPermissionCount: 1 })
    expect(perm?.title).toContain('权限确认')
    // No duplicate when count stays the same
    expect(deriveDesktopNotification(
      { ...baseState, pendingPermissionCount: 1 },
      { ...baseState, pendingPermissionCount: 1 },
    )).toBeNull()

    const awaitPlan = deriveDesktopNotification(
      baseState,
      { ...baseState, phase: 'alignment', awaitingInput: 'architect_plan' },
    )
    expect(awaitPlan?.body).toContain('架构执行计划')

    const done = deriveDesktopNotification(
      { ...baseState, phase: 'execution', taskDone: 9, taskTotal: 10 },
      { ...baseState, phase: 'done', taskDone: 10, taskTotal: 10 },
    )
    expect(done?.title).toContain('任务已完成')
    expect(done?.body).toContain('10/10')

    const failed = deriveDesktopNotification(
      { ...baseState, phase: 'execution', taskFailed: 0 },
      { ...baseState, phase: 'execution', taskFailed: 1 },
    )
    expect(failed?.title).toContain('需要处理')
  })

  it('persists desktop notification preference', () => {
    expect(loadDesktopNotifyEnabled()).toBe(false)
    saveDesktopNotifyEnabled(true)
    expect(loadDesktopNotifyEnabled()).toBe(true)
    saveDesktopNotifyEnabled(false)
    expect(loadDesktopNotifyEnabled()).toBe(false)
  })
})

describe('composer-panels helpers & SessionHeader interactive controls', () => {
  it('filters slash commands and builds mention options with 所有人', () => {
    expect(filterSlashCommands('/perm')).toHaveLength(2)
    expect(filterSlashCommands('/permission a').map(c => c.name)).toEqual(['/permission auto'])
    expect(filterSlashCommands('/unknown')).toEqual([])

    const allOpts = buildMentionOptions(['架构师', '前端工程师'], '')
    expect(allOpts.map(o => o.name)).toEqual(['所有人', '架构师', '前端工程师'])
    expect(buildMentionOptions(['架构师', '前端工程师'], '前端').map(o => o.name)).toEqual(['前端工程师'])
    expect(buildMentionOptions(['架构师'], 'all').map(o => o.name)).toEqual(['所有人'])
  })

  it('renders interactive permission toggle, project dir edit button, and desktop notify toggle in SessionHeader', () => {
    const html = renderToStaticMarkup(createElement(SessionHeader, {
      sessionType: 'group',
      phase: 'alignment',
      phaseStep: 'pm_confirm',
      projectDir: 'D:\\projects\\demo',
      permissionMode: 'auto',
      taskCounts: { total: 3, done: 1, running: 0, pending: 2, failed: 0 },
      onStop: () => {},
      onCopyProjectDir: () => {},
      onEditProjectDir: () => {},
      onTogglePermissionMode: () => {},
      desktopNotifyEnabled: true,
      onToggleDesktopNotify: () => {},
    }))

    expect(html).toContain('aria-label="修改项目目录"')
    expect(html).toContain('aria-label="切换权限模式，当前自动模式"')
    expect(html).toContain('aria-label="关闭后台桌面提醒"')
  })
})

describe('daily UX wiring guards', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

  it('ChatComposer guards Chinese IME composition and wires paste/drop attachment uploads', () => {
    const composer = read('src/components/chat/chat-composer.tsx')
    expect(composer).toContain('isComposing')
    expect(composer).toContain('onCompositionStart')
    expect(composer).toContain('onPaste={handlePaste}')
    expect(composer).toContain('onDrop={handleDrop}')
    expect(composer).toContain('!e.shiftKey')
  })

  it('SessionSidebar provides navigation back to dashboard, agents, analytics, team, and theme toggle', () => {
    const sidebar = read('src/components/session-sidebar.tsx')
    expect(sidebar).toContain('href="/"')
    expect(sidebar).toContain('href="/agents"')
    expect(sidebar).toContain('href="/analytics"')
    expect(sidebar).toContain('href="/team"')
    expect(sidebar).toContain('setTheme(')
  })

  it('CreateGroupDialog hands off written taskDesc instead of discarding it', () => {
    const dialog = read('src/components/create-group-dialog.tsx')
    expect(dialog).toContain('setPendingInitialPrompt')
    expect(dialog).toContain('saveSessionDraft')
    expect(dialog).toContain('创建后立即发送上述需求')
  })
})
