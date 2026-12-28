"use client"

import { useEffect } from "react"
import { useParams, useRouter } from "next/navigation"

/**
 * Legacy `/projects/[id]` route unified onto `/chat?session=<id>` so project
 * sessions always run with full U14 Diff/AcceptAll, DAG, Steer, @mentions,
 * and Runs/Memory drawers instead of a stale pre-U14 chat clone.
 */
export default function ProjectDetailRedirectPage() {
  const params = useParams()
  const router = useRouter()
  const sessionId = typeof params.id === "string" ? params.id : ""

  useEffect(() => {
    if (sessionId) {
      router.replace(`/chat?session=${encodeURIComponent(sessionId)}`)
    } else {
      router.replace("/chat")
    }
  }, [router, sessionId])

  return (
    <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
      正在跳转到对话工作台...
    </div>
  )
}
