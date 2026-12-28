"use client"

import { useState, useEffect } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Plus, Bot, Clock } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"

interface Session {
  id: string
  title: string
  type: string
  phase: string
  projectDir: string
  updatedAt: string
  _count: { messages: number; members: number }
}

const phaseLabels: Record<string, string> = {
  idle: "空闲",
  alignment: "对齐中",
  execution: "执行中",
  done: "已完成",
}

const phaseColors: Record<string, string> = {
  idle: "bg-muted text-muted-foreground",
  alignment: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  execution: "bg-primary/12 text-primary",
  done: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
}

export default function ProjectsPage() {
  const router = useRouter()
  const [sessions, setSessions] = useState<Session[]>([])

  useEffect(() => {
    fetch("/api/sessions")
      .then(r => r.json())
      .then(data => { if (Array.isArray(data)) setSessions(data) })
  }, [])

  const handleCreateProject = async () => {
    try {
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "新项目", type: "group", useDefaultWorkspace: true }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { message?: string; error?: string }
        toast.error(err.message || err.error || `创建项目失败 (${res.status})`)
        return
      }
      const session = await res.json()
      router.push(`/chat?session=${session.id}`)
    } catch {
      toast.error("网络异常，创建项目失败")
    }
  }

  return (
    <div className="flex flex-1 flex-col gap-6 p-6 md:p-8 max-w-5xl mx-auto w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">项目</h1>
          <p className="text-sm text-muted-foreground mt-1">管理你的多智能体协作项目</p>
        </div>
        <Button size="sm" className="gap-1.5 rounded-full px-4" onClick={handleCreateProject}>
          <Plus className="h-4 w-4" /> 创建项目
        </Button>
      </div>

      {sessions.length === 0 ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">
          暂无项目，点击&quot;创建项目&quot;开始
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {sessions.map((session) => (
            <Link
              key={session.id}
              href={`/chat?session=${encodeURIComponent(session.id)}`}
              className="rounded-2xl border border-border/80 bg-card p-4 hover:bg-accent/50 transition-colors group shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none"
            >
              <div className="flex items-start justify-between gap-2 mb-2">
                <h3 className="font-medium text-sm group-hover:underline truncate">{session.title}</h3>
                <span className={`shrink-0 text-xs px-2.5 py-0.5 rounded-full font-medium ${phaseColors[session.phase] || "bg-muted text-muted-foreground"}`}>
                  {phaseLabels[session.phase] || session.phase}
                </span>
              </div>
              <p className="text-xs text-muted-foreground mb-3 line-clamp-2">
                {session.projectDir || (session.type === "private" ? "私聊" : "群聊")}
              </p>
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <div className="flex items-center gap-1">
                  <Bot className="h-3 w-3" />
                  {session._count.members} 智能体
                </div>
                <div className="flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  {new Date(session.updatedAt).toLocaleDateString()}
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
