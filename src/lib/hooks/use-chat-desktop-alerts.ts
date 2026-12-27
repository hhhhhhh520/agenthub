'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  deriveDesktopNotification,
  formatDocumentTitle,
  loadDesktopNotifyEnabled,
  saveDesktopNotifyEnabled,
  type ChatNotificationState,
} from '@/lib/chat-notifications'

/**
 * 同步浏览器标签页动态标题，并在后台标签页关键跃迁时发出桌面通知。
 */
export function useChatDesktopAlerts(
  sessionId: string | null,
  notifyState: ChatNotificationState,
) {
  const [desktopNotifyEnabled, setDesktopNotifyEnabled] = useState(false)
  const prevStateRef = useRef<ChatNotificationState | null>(null)

  useEffect(() => {
    setDesktopNotifyEnabled(loadDesktopNotifyEnabled())
  }, [])

  useEffect(() => {
    prevStateRef.current = null
  }, [sessionId])

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = sessionId ? formatDocumentTitle(notifyState) : 'AgentHub'
    return () => { document.title = 'AgentHub' }
  }, [sessionId, notifyState])

  useEffect(() => {
    const prev = prevStateRef.current
    prevStateRef.current = notifyState
    if (!sessionId || !desktopNotifyEnabled || typeof document === 'undefined') return
    if (document.visibilityState !== 'hidden') return
    const payload = deriveDesktopNotification(prev, notifyState)
    if (!payload) return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    try {
      const note = new Notification(payload.title, {
        body: payload.body,
        tag: payload.tag,
        icon: '/icon.svg',
      })
      note.onclick = () => {
        window.focus()
        note.close()
      }
    } catch {
      // ignore desktop notification runtime errors
    }
  }, [sessionId, desktopNotifyEnabled, notifyState])

  const toggleDesktopNotify = useCallback(async () => {
    if (desktopNotifyEnabled) {
      setDesktopNotifyEnabled(false)
      saveDesktopNotifyEnabled(false)
      toast.info('已关闭后台桌面提醒')
      return
    }
    if (typeof Notification === 'undefined') {
      toast.error('当前浏览器不支持桌面通知')
      return
    }
    let perm = Notification.permission
    if (perm === 'default') {
      perm = await Notification.requestPermission()
    }
    if (perm !== 'granted') {
      toast.error('浏览器未授予通知权限，请在地址栏/系统设置中允许通知')
      return
    }
    setDesktopNotifyEnabled(true)
    saveDesktopNotifyEnabled(true)
    toast.success('已开启后台桌面提醒（切走窗口时在审批、确认与完工时通知）')
  }, [desktopNotifyEnabled])

  return { desktopNotifyEnabled, toggleDesktopNotify }
}
