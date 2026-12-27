"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useTheme } from "next-themes"
import { useMounted } from "@/lib/hooks/use-mounted"
import {
  Home,
  FolderKanban,
  Bot,
  BarChart3,
  Users,
  LogOut,
  Sun,
  Moon,
} from "lucide-react"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  SidebarTrigger,
} from "@/components/ui/sidebar"

const navItems = [
  { title: "工作区", href: "/", icon: Home },
  { title: "项目", href: "/projects", icon: FolderKanban },
  { title: "智能体", href: "/agents", icon: Bot },
  { title: "流程分析", href: "/analytics", icon: BarChart3 },
  { title: "团队协作", href: "/team", icon: Users },
]

export function AppSidebar() {
  const pathname = usePathname()
  const router = useRouter()
  const { theme, setTheme } = useTheme()
  const mounted = useMounted()
  const [authRole, setAuthRole] = useState<'admin' | 'readonly' | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch('/api/auth/status', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((data: { enabled?: boolean; role?: string } | null) => {
        if (cancelled || !data?.enabled) return
        if (data.role === 'admin' || data.role === 'readonly') setAuthRole(data.role)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const handleLogout = async () => {
    await fetch('/api/auth/session', { method: 'DELETE' }).catch(() => {})
    router.replace('/login')
    router.refresh()
  }

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader className="border-b px-4 py-3">
        <div className="flex items-center gap-2 group-data-[collapsible=icon]:justify-center">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground text-sm font-bold">
            A
          </div>
          <span className="font-semibold text-sm group-data-[collapsible=icon]:hidden">
            AgentHub
          </span>
        </div>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {navItems.map((item) => {
                const isActive =
                  pathname === item.href ||
                  (item.href !== "/" && pathname.startsWith(item.href))
                return (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton isActive={isActive} tooltip={item.title} render={<Link href={item.href} />}>
                        <item.icon className="h-4 w-4" />
                        <span>{item.title}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter className="border-t p-2">
        <SidebarMenu>
          {authRole && (
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={handleLogout}
                tooltip={authRole === 'readonly' ? '只读访问 · 点击退出登录' : '管理员 · 点击退出登录'}
                className="w-full"
              >
                <LogOut className="h-4 w-4" />
                <span>{authRole === 'readonly' ? '退出（只读）' : '退出登录'}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {mounted && (
            <SidebarMenuItem>
              <SidebarMenuButton
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                tooltip={theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'}
                className="w-full"
              >
                {theme === 'dark' ? (
                  <Moon className="h-4 w-4" />
                ) : (
                  <Sun className="h-4 w-4" />
                )}
                <span>{theme === 'dark' ? '亮色' : '暗色'}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          <SidebarMenuItem>
            <SidebarTrigger className="w-full" />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>

      <SidebarRail />
    </Sidebar>
  )
}
