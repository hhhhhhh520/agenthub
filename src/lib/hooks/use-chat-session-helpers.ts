'use client'

import { useEffect, useState } from 'react'
import { toast } from 'sonner'

export interface HeaderTask {
  id: string
  description: string
  status: string
  assignedAgentId?: string | null
  dependencies?: string | null
  createdAt?: string
  updatedAt?: string
  trace?: string | null
}

/**
 * 同步会话任务列表：优先由 SSE `agenthub:tasks-changed` 实时驱动，活跃阶段保留 15s 低频兜底，页签隐藏时暂停；切换会话立即清空。
 */
export function useSessionTasksPoller(sessionId: string | null, effectivePhase: string): HeaderTask[] {
  const [tasks, setTasks] = useState<HeaderTask[]>([])

  useEffect(() => {
    setTasks([])
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) return

    let cancelled = false
    let inFlight = false
    const controller = new AbortController()

    const load = () => {
      if (inFlight) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      inFlight = true
      fetch(`/api/sessions/${sessionId}/tasks`, { signal: controller.signal, cache: 'no-store' })
        .then(r => (r.ok ? r.json() : []))
        .then((data: unknown) => {
          if (!cancelled && Array.isArray(data)) setTasks(data as HeaderTask[])
        })
        .catch(() => { /* 轮询失败静默，下一轮再试 */ })
        .finally(() => { inFlight = false })
    }

    load()
    const onTasksChanged = () => load()
    window.addEventListener('agenthub:tasks-changed', onTasksChanged)
    if (effectivePhase !== 'alignment' && effectivePhase !== 'execution') {
      return () => {
        cancelled = true
        controller.abort()
        window.removeEventListener('agenthub:tasks-changed', onTasksChanged)
      }
    }

    const timer = setInterval(load, 15_000)
    return () => {
      cancelled = true
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('agenthub:tasks-changed', onTasksChanged)
    }
  }, [sessionId, effectivePhase])

  return tasks
}

/**
 * 在 default 与 auto 之间切换会话权限模式，成功返回新模式，失败提示并返回 null。
 */
export async function toggleSessionPermission(
  sessionId: string,
  currentMode: string | undefined,
): Promise<'auto' | 'default' | null> {
  const nextMode = currentMode === 'auto' ? 'default' : 'auto'
  try {
    const res = await fetch(`/api/sessions/${sessionId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionMode: nextMode }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string }
      toast.error(err.error || '切换权限模式失败')
      return null
    }
    toast.success(nextMode === 'auto' ? '已切换为自动模式（免逐次确认）' : '已切换为默认模式（写文件/命令前需确认）')
    return nextMode
  } catch (err) {
    toast.error(err instanceof Error ? err.message : '切换权限模式失败')
    return null
  }
}
