/**
 * 动态浏览器标签页标题与后台桌面通知状态机（纯函数，无副作用）。
 */

const DESKTOP_NOTIFY_KEY = 'agenthub:desktop-notify'
const BASE_TITLE = 'AgentHub'

export interface ChatNotificationState {
  phase: string
  phaseStep?: string
  awaitingInput: string | null
  pendingPermissionCount: number
  loading: boolean
  taskDone: number
  taskTotal: number
  taskFailed: number
  sessionTitle?: string
}

export interface DesktopNotificationPayload {
  title: string
  body: string
  tag: string
}

function awaitingLabel(step: string | null | undefined): string {
  if (step === 'pm_confirm') return '请确认产品需求'
  if (step === 'architect_plan') return '请确认架构执行计划'
  if (step === 'agent_qa') return '智能体有待澄清的问题'
  return '等待你的确认'
}

export function formatDocumentTitle(state: ChatNotificationState): string {
  const suffix = state.sessionTitle?.trim()
    ? `${state.sessionTitle.trim().slice(0, 24)} · ${BASE_TITLE}`
    : BASE_TITLE

  if (state.pendingPermissionCount > 0) {
    return `🔔 待审批 (${state.pendingPermissionCount}) · ${suffix}`
  }

  const step = state.awaitingInput || (state.phase === 'alignment' ? state.phaseStep : undefined)
  if (state.awaitingInput && !state.loading) {
    return `✋ 待确认 · ${suffix}`
  }

  if (state.loading || state.phase === 'execution') {
    if (state.taskTotal > 0) {
      return `⚡ ${state.taskDone}/${state.taskTotal} · ${suffix}`
    }
    return `⚡ 运行中 · ${suffix}`
  }

  if (state.phase === 'alignment' && step) {
    return `✋ 待确认 · ${suffix}`
  }

  if (state.phase === 'done' && state.taskTotal > 0) {
    return `✅ 已完成 (${state.taskDone}/${state.taskTotal}) · ${suffix}`
  }

  return suffix
}

/**
 * 仅在关键状态跃迁时产出桌面通知，避免轮询抖动导致重复弹窗。
 */
export function deriveDesktopNotification(
  prev: ChatNotificationState | null,
  next: ChatNotificationState,
): DesktopNotificationPayload | null {
  if (!prev) return null
  const sessionLabel = next.sessionTitle?.trim() || '当前会话'

  if (next.pendingPermissionCount > prev.pendingPermissionCount) {
    return {
      title: 'AgentHub 需要权限确认',
      body: `「${sessionLabel}」有 ${next.pendingPermissionCount} 项操作等待你的审批。`,
      tag: 'agenthub-permission',
    }
  }

  if (next.awaitingInput && next.awaitingInput !== prev.awaitingInput) {
    return {
      title: 'AgentHub 等待你的确认',
      body: `「${sessionLabel}」：${awaitingLabel(next.awaitingInput)}。`,
      tag: `agenthub-await-${next.awaitingInput}`,
    }
  }

  if (prev.phase !== 'done' && next.phase === 'done') {
    const progress = next.taskTotal > 0 ? `（${next.taskDone}/${next.taskTotal} 项任务通过）` : ''
    return {
      title: 'AgentHub 任务已完成',
      body: `「${sessionLabel}」已全部完成${progress}，可查看 Diff 并合入。`,
      tag: 'agenthub-done',
    }
  }

  if (next.taskFailed > prev.taskFailed && next.phase === 'execution') {
    return {
      title: 'AgentHub 有任务需要处理',
      body: `「${sessionLabel}」出现 ${next.taskFailed} 个失败/阻塞任务，请查看详情。`,
      tag: 'agenthub-failed',
    }
  }

  return null
}

export function loadDesktopNotifyEnabled(): boolean {
  try {
    if (typeof window === 'undefined') return false
    return window.localStorage.getItem(DESKTOP_NOTIFY_KEY) === '1'
  } catch {
    return false
  }
}

export function saveDesktopNotifyEnabled(enabled: boolean): void {
  try {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(DESKTOP_NOTIFY_KEY, enabled ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}
