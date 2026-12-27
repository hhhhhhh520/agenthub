"use client"

import { useState, useEffect, useRef } from "react"
import { useParams } from "next/navigation"
import { ArrowLeft, Send, Shield } from "lucide-react"
import Link from "next/link"
import { toast } from "sonner"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { AgentPanel } from "@/components/agent-panel"
import { EmptyState } from "@/components/empty-state"
import { applyProjectPermissionEvent, type ProjectPendingPermission } from "@/lib/project-permissions"

interface Session {
  id: string
  title: string
  type: string
  phase: string
  messages: unknown[]
}

interface Message {
  id: string
  role: string
  rawContent: string
  agentId?: string
  createdAt: string
}

interface Agent {
  id: string
  name: string
  accentColor: string
  status: string
}

const phaseLabels: Record<string, string> = {
  idle: "空闲",
  alignment: "对齐中",
  execution: "执行中",
  done: "已完成",
}

export default function ProjectDetailPage() {
  const params = useParams()
  const sessionId = params.id as string

  const [session, setSession] = useState<Session | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [agents, setAgents] = useState<Agent[]>([])
  const [input, setInput] = useState("")
  const [sending, setSending] = useState(false)
  const [pendingPermissions, setPendingPermissions] = useState<ProjectPendingPermission[]>([])
  const messagesEndRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!sessionId) return
    setPendingPermissions([])
    fetch(`/api/sessions/${sessionId}`).then(r => r.json()).then(setSession)
    fetch(`/api/sessions/${sessionId}/messages`).then(r => r.json()).then(data => { if (Array.isArray(data)) setMessages(data) })
    fetch(`/api/sessions/${sessionId}/agents`).then(r => r.json()).then(data => { if (Array.isArray(data)) setAgents(data) })
  }, [sessionId])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

  const agentMap = Object.fromEntries(agents.map(a => [a.id, a]))

  const handleSend = async () => {
    if (!input.trim() || sending) return
    const content = input
    setInput("")
    setSending(true)

    const userMsg: Message = {
      id: crypto.randomUUID(),
      role: "user",
      rawContent: content,
      createdAt: new Date().toISOString(),
    }
    setMessages(prev => [...prev, userMsg])

    try {
      const res = await fetch(`/api/sessions/${sessionId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: content }),
      })

      const reader = res.body?.getReader()
      if (!reader) return

      const decoder = new TextDecoder()
      let buffer = ""

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n\n")
        buffer = lines.pop() || ""

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue
          try {
            const event = JSON.parse(line.slice(6))
            if (event.type === "done") {
              setMessages(prev => [...prev, {
                id: crypto.randomUUID(),
                role: event.agentId === "orchestrator" ? "orchestrator" : "agent",
                rawContent: event.content,
                agentId: event.agentId === "orchestrator" ? undefined : event.agentId,
                createdAt: new Date().toISOString(),
              }])
            } else if (event.type === "permission_request" || event.type === "permission_cancel") {
              setPendingPermissions(prev => applyProjectPermissionEvent(prev, event))
            }
          } catch {}
        }
      }
    } catch (err) {
      console.error("Chat error:", err)
    } finally {
      setSending(false)
    }
  }

  const respondPermission = async (requestId: string, behavior: 'allow' | 'deny', agentId: string) => {
    const res = await fetch(`/api/sessions/${sessionId}/permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, behavior, agentId }),
    })
    if (!res.ok) {
      toast.error('权限响应失败，请重试')
      return
    }
    setPendingPermissions(prev => prev.filter(p => p.requestId !== requestId))
  }

  if (!session) {
    return <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">加载中...</div>
  }

  return (
    <div className="flex flex-1 flex-col h-svh">
      {/* Header */}
      <div className="flex items-center gap-3 border-b px-4 py-3 shrink-0">
        <Link href="/projects" className="text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <h1 className="font-semibold text-sm flex-1">{session.title}</h1>
        <Badge variant="outline" className="text-xs">{phaseLabels[session.phase] || session.phase}</Badge>
        <span className="text-xs text-muted-foreground">{session.messages?.length ?? 0} 条消息</span>
      </div>

      {/* Three-column layout */}
      <div className="flex flex-1 min-h-0">
        {/* Messages sidebar */}
        <div className="w-72 border-r flex flex-col">
          <div className="p-3 border-b text-xs font-medium text-muted-foreground">消息 ({messages.length})</div>
          <ScrollArea className="flex-1">
            <div className="p-2 space-y-1">
              {messages.map((msg) => {
                const agent = msg.agentId ? agentMap[msg.agentId] : null
                const senderName = msg.role === "user" ? "你" : msg.role === "orchestrator" ? "Orchestrator" : agent?.name || "智能体"
                return (
                  <div key={msg.id} className="p-2 rounded text-sm hover:bg-accent cursor-pointer">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="font-medium text-xs">{senderName}</span>
                      <span className="text-xs text-muted-foreground ml-auto" title={new Date(msg.createdAt).toLocaleString()}>
                        {new Date(msg.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground line-clamp-2">
                      {msg.rawContent.replace(/```[\s\S]*?```/g, "[代码块]")}
                    </p>
                  </div>
                )
              })}
            </div>
          </ScrollArea>
        </div>

        {/* Chat area */}
        <div className="flex-1 flex flex-col">
          <ScrollArea className="flex-1 p-4">
            <div className="space-y-4 max-w-3xl mx-auto">
              {messages.length === 0 && (
                <EmptyState title="还没有消息" description="在下方输入框发出第一条需求，Orchestrator 会开始对齐。" />
              )}
              {messages.map((msg) => {
                const agent = msg.agentId ? agentMap[msg.agentId] : null
                const senderName = msg.role === "user" ? "你" : msg.role === "orchestrator" ? "Orchestrator" : agent?.name || "智能体"
                const color = msg.role === "user" ? "#6366f1" : agent?.accentColor || "#f59e0b"
                return (
                  <div key={msg.id} className="flex gap-3">
                    <Avatar className="h-8 w-8 shrink-0">
                      <AvatarFallback className="text-xs text-white" style={{ backgroundColor: color }}>
                        {senderName.charAt(0)}
                      </AvatarFallback>
                    </Avatar>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-medium text-sm">{senderName}</span>
                        <span className="text-xs text-muted-foreground" title={new Date(msg.createdAt).toLocaleString()}>
                          {new Date(msg.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      </div>
                      <div className="text-sm whitespace-pre-wrap break-words bg-card border border-border/80 rounded-2xl p-3.5 shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none">
                        {msg.rawContent}
                      </div>
                    </div>
                  </div>
                )
              })}
              <div ref={messagesEndRef} />
            </div>
          </ScrollArea>

          {pendingPermissions.map(p => (
            <div key={p.requestId} className="border-t border-amber-300/60 dark:border-amber-800/60 px-3 py-2 text-sm bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 flex items-center justify-between gap-3">
              <span className="flex items-center gap-1 min-w-0">
                <Shield className="w-4 h-4 shrink-0" />
                智能体请求使用 <strong>{p.toolName}</strong>
                {p.toolName === 'Bash' && !!p.toolInput?.command && (
                  <code className="ml-1 text-xs bg-amber-100 dark:bg-amber-900/60 px-1 rounded truncate">{String(p.toolInput.command)}</code>
                )}
                {p.toolName === 'Write' && !!p.toolInput?.file_path && (
                  <code className="ml-1 text-xs bg-amber-100 dark:bg-amber-900/60 px-1 rounded truncate">{String(p.toolInput.file_path)}</code>
                )}
              </span>
              <div className="flex gap-2 shrink-0">
                <Button size="sm" variant="destructive" onClick={() => respondPermission(p.requestId, 'deny', p.agentId)}>拒绝</Button>
                <Button size="sm" onClick={() => respondPermission(p.requestId, 'allow', p.agentId)}>允许</Button>
              </div>
            </div>
          ))}

          {/* Input */}
          <div className="border-t p-3 shrink-0">
            <div className="flex gap-2">
              <input
                type="text"
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => e.key === "Enter" && handleSend()}
                placeholder={sending ? "等待回复中..." : "输入消息... (@ 提及智能体)"}
                disabled={sending}
                className="flex-1 h-9 rounded-md border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
              />
              <Button size="sm" onClick={handleSend} disabled={sending || !input.trim()}>
                <Send className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </div>

        <AgentPanel sessionId={sessionId} />
      </div>
    </div>
  )
}