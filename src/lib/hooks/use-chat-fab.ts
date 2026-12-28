'use client'
import { useState, useEffect, useCallback, useMemo } from 'react'
import { toast } from 'sonner'
import { useChat } from './use-chat'

interface Agent {
  id: string
  name: string
  expertise: string
  platform: string
  accentColor: string
}

interface Session {
  id: string
  title: string
  type: string
  members: { agentId: string }[]
}

export function useChatFab() {
  const [agents, setAgents] = useState<Agent[]>([])
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [projectDir, setProjectDir] = useState('')

  const chat = useChat(sessionId)

  // name → Agent 映射，渲染消息时用
  // 注意：chat/route.ts 存 Message.agentId 用的是 agent.name（不是 UUID）
  const agentNameMap = useMemo(() => {
    const map = new Map<string, Agent>()
    for (const agent of agents) map.set(agent.name, agent)
    return map
  }, [agents])

  // 初始化
  useEffect(() => {
    fetch('/api/agents')
      .then(async (r) => (r.ok ? r.json() : []))
      .then((data) => { if (Array.isArray(data)) setAgents(data) })
      .catch(() => {})
    fetch('/api/recent-dirs')
      .then(async (r) => (r.ok ? r.json() : []))
      .then((dirs) => {
        if (Array.isArray(dirs) && dirs[0]?.path) setProjectDir(dirs[0].path)
      })
      .catch(() => {})
  }, [])

  // sessionId 变化时加载历史消息
  useEffect(() => {
    if (sessionId) chat.loadMessages()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // 选择 Agent → 查找或创建私聊 Session（P3 #17 单步传 agentIds）
  const selectAgent = useCallback(async (agent: Agent) => {
    setSelectedAgent(agent)

    try {
      const listRes = await fetch('/api/sessions', { cache: 'no-store' })
      const rawList = listRes.ok ? await listRes.json() : []
      const freshSessions: Session[] = Array.isArray(rawList) ? rawList : []

      // 用 agent.id 匹配（SessionMember.agentId 存的是 Agent UUID）
      const existing = freshSessions.find(
        s => s.type === 'private' && s.members?.some(m => m.agentId === agent.id)
      )

      if (existing) {
        setSessionId(existing.id)
        return
      }

      const trimmedDir = projectDir.trim()
      const createRes = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `私聊: ${agent.name}`,
          type: 'private',
          agentIds: [agent.id],
          ...(trimmedDir ? { projectDir: trimmedDir } : { useDefaultWorkspace: true }),
        }),
      })
      const created = await createRes.json().catch(() => ({})) as { id?: string; message?: string; error?: string }
      if (!createRes.ok || !created.id) {
        toast.error(created.message || created.error || `创建私聊失败 (${createRes.status})`)
        setSelectedAgent(null)
        setSessionId(null)
        return
      }

      setSessionId(created.id)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('agenthub:sessions-changed'))
      }
    } catch {
      toast.error('网络异常，创建私聊失败')
      setSelectedAgent(null)
      setSessionId(null)
    }
  }, [projectDir])

  const resetChat = useCallback(() => {
    setSelectedAgent(null)
    setSessionId(null)
  }, [])

  return {
    agents,
    agentNameMap,
    selectedAgent,
    selectAgent,
    resetChat,
    projectDir,
    setProjectDir,
    sessionId,
    ...chat,
  }
}
