'use client'

import { Suspense, useEffect, useState, type FormEvent } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Lock, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

function sanitizeClientNext(raw: string | null): string {
  const value = (raw || '').trim()
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/'
  if (value === '/login' || value.startsWith('/login?')) return '/'
  return value
}

function LoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const nextPath = sanitizeClientNext(searchParams.get('next'))
  const [token, setToken] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [readOnlySupported, setReadOnlySupported] = useState(false)

  useEffect(() => {
    fetch('/api/auth/status', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: { enabled?: boolean; authenticated?: boolean; readOnlySupported?: boolean } | null) => {
        if (!data) return
        setReadOnlySupported(Boolean(data.readOnlySupported))
        if (!data.enabled || data.authenticated) {
          router.replace(nextPath)
        }
      })
      .catch(() => {})
  }, [router, nextPath])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!token.trim() || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const res = await fetch('/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.trim() }),
      })
      const json = await res.json().catch(() => ({})) as { ok?: boolean; message?: string; error?: string }
      if (!res.ok) {
        setError(json.message || json.error || '访问口令验证失败')
        return
      }
      router.replace(nextPath)
      router.refresh()
    } catch {
      setError('网络请求失败，请检查服务是否在线')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm rounded-2xl border border-border/80 bg-card p-6 shadow-sm space-y-5">
        <div className="space-y-2 text-center">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
            <Lock className="h-5 w-5" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight">AgentHub 内网访问验证</h1>
          <p className="text-xs text-muted-foreground">
            当前实例已启用访问门禁，请输入团队访问口令进入工作区。
            {readOnlySupported ? ' 支持管理员口令与只读观摩口令。' : ''}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="access-token" className="text-xs font-medium text-foreground">
              访问口令
            </label>
            <Input
              id="access-token"
              type="password"
              autoFocus
              autoComplete="current-password"
              placeholder="输入 AGENTHUB_ACCESS_TOKEN"
              value={token}
              onChange={e => setToken(e.target.value)}
              disabled={submitting}
            />
          </div>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </div>
          )}

          <Button type="submit" className="w-full" disabled={!token.trim() || submitting}>
            {submitting ? '验证中...' : '进入工作区'}
          </Button>
        </form>

        <div className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground pt-1">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          <span>Cookie 仅保存签名凭证，不存明文口令</span>
        </div>
      </div>
    </div>
  )
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center text-sm text-muted-foreground">加载中...</div>}>
      <LoginForm />
    </Suspense>
  )
}
