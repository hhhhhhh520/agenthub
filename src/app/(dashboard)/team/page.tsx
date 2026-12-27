'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Copy, LogOut, Shield, Users } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { TeamConfigCard } from '@/components/team/team-config-card'
import { WebhookSettingsCard } from '@/components/team/webhook-settings-card'

interface AuthStatusPayload {
  enabled: boolean
  authenticated: boolean
  role: 'admin' | 'readonly' | 'none'
  readOnlySupported: boolean
}

const LAN_EXAMPLE_CMD = `$env:AGENTHUB_ACCESS_TOKEN = "your-team-secret"
$env:AGENTHUB_READONLY_TOKEN = "optional-viewer-secret"
npx next start -H 0.0.0.0 -p 3000`

export default function TeamSettingsPage() {
  const router = useRouter()
  const [auth, setAuth] = useState<AuthStatusPayload | null>(null)

  useEffect(() => {
    fetch('/api/auth/status', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: AuthStatusPayload | null) => {
        if (data) setAuth(data)
      })
      .catch(() => {})
  }, [])

  const readOnly = auth?.enabled === true && auth.role === 'readonly'

  const handleLogout = async () => {
    await fetch('/api/auth/session', { method: 'DELETE' }).catch(() => {})
    router.replace('/login')
    router.refresh()
  }

  const copyCommand = () => {
    navigator.clipboard.writeText(LAN_EXAMPLE_CMD)
      .then(() => toast.success('局域网安全启动命令已复制'))
      .catch(() => toast.error('复制失败'))
  }

  return (
    <div className="flex flex-1 flex-col gap-6 p-6 md:p-8 max-w-5xl mx-auto w-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Users className="h-6 w-6 text-primary" />
            团队协作与通知
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            面向 2–5 人小团队的局域网访问门禁、仓库级角色/技能共享与群机器人完工通知
          </p>
        </div>
        {auth?.enabled && (
          <Button variant="outline" size="sm" className="gap-1.5 text-xs rounded-full" onClick={handleLogout}>
            <LogOut className="h-3.5 w-3.5" />
            退出登录
          </Button>
        )}
      </div>

      {readOnly && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          当前使用<strong>只读令牌</strong>访问：可浏览工作区、下载团队模板和查看账本，但无法修改配置或触发任务执行。
        </div>
      )}

      <section className="rounded-2xl border border-border/80 bg-card p-5 space-y-3 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-emerald-600" />
            <h2 className="text-base font-semibold">局域网访问门禁</h2>
          </div>
          <div className="flex items-center gap-1.5">
            {auth?.enabled ? (
              <Badge variant="secondary" className="text-xs bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                门禁已开启 · {auth.role === 'readonly' ? '只读令牌' : '管理员令牌'}
              </Badge>
            ) : (
              <Badge variant="secondary" className="text-xs">
                本机免登模式（未设 AGENTHUB_ACCESS_TOKEN）
              </Badge>
            )}
            {auth?.readOnlySupported && (
              <Badge variant="outline" className="text-xs">已启用只读令牌</Badge>
            )}
          </div>
        </div>

        <p className="text-xs text-muted-foreground">
          仅本机自用时无需设置，保持零摩擦免登。如需在局域网或内网开发机给队友共用，启动前设置环境变量即可拦截未授权请求（支持浏览器 Cookie 与 API <code>Authorization: Bearer</code>）。
        </p>

        <div className="relative rounded-md border bg-muted/40 p-3">
          <pre className="font-mono text-xs overflow-x-auto whitespace-pre-wrap pr-16">{LAN_EXAMPLE_CMD}</pre>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="absolute right-2 top-2 h-7 text-xs gap-1"
            onClick={copyCommand}
          >
            <Copy className="h-3.5 w-3.5" />
            复制
          </Button>
        </div>
      </section>

      <TeamConfigCard readOnly={readOnly} />
      <WebhookSettingsCard readOnly={readOnly} />
    </div>
  )
}
