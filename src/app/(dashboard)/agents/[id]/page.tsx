"use client"

import { ArrowLeft, Save, Check } from "lucide-react"
import Link from "next/link"
import { useParams } from "next/navigation"
import { useState, useEffect } from "react"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Input } from "@/components/ui/input"
import { toast } from "sonner"
import { platformLabel } from "@/lib/adapter/transport"

interface Agent {
  id: string
  name: string
  expertise: string
  systemPrompt?: string
  platform: string
  model?: string
  baseUrl?: string
  apiKey?: string
  accentColor: string
  capabilities: string
  isPreset: boolean
  isOrchestrator?: boolean
}

export default function AgentDetailPage() {
  const params = useParams()
  const [agent, setAgent] = useState<Agent | null>(null)
  const [loading, setLoading] = useState(true)
  const [defaultModel, setDefaultModel] = useState('')

  // 受控字段
  const [name, setName] = useState('')
  const [model, setModel] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [capabilities, setCapabilities] = useState<string[]>([])
  const [capInput, setCapInput] = useState('')

  // 保存状态
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!params.id) return
    fetch(`/api/agents/${params.id}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (data) {
          setAgent(data)
          setName(data.name || '')
          setModel(data.model || '')
          setSystemPrompt(data.systemPrompt || '')
          try {
            const parsed = JSON.parse(data.capabilities || '[]')
            setCapabilities(Array.isArray(parsed) ? parsed : [])
          } catch { setCapabilities([]) }
        }
        setLoading(false)
      })
      .catch(() => setLoading(false))
    // 检测 CLI 默认模型（使用 GET 兼容只读访问）
    fetch('/api/config/detect-platform')
      .then(r => (r.ok ? r.json() : null))
      .then(data => { if (data?.defaultModel) setDefaultModel(data.defaultModel) })
      .catch(() => {})
  }, [params.id])

  const handleAddCapability = () => {
    const trimmed = capInput.trim()
    if (!trimmed || capabilities.includes(trimmed)) return
    setCapabilities(prev => [...prev, trimmed])
    setCapInput('')
  }

  const handleSave = async () => {
    if (!agent) return
    setSaving(true)
    setSaved(false)
    try {
      const nameLocked = Boolean(agent.isPreset || agent.isOrchestrator)
      const res = await fetch(`/api/agents/${agent.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(nameLocked ? {} : { name }),
          model,
          systemPrompt,
          capabilities,
        }),
      })
      if (res.ok) {
        const updated = await res.json()
        setAgent(updated)
        setName(updated.name)
        setModel(updated.model || '')
        setSystemPrompt(updated.systemPrompt || '')
        try {
          const parsed = JSON.parse(updated.capabilities || '[]')
          setCapabilities(Array.isArray(parsed) ? parsed : [])
        } catch { /* ignore */ }
        setSaved(true)
        toast.success('智能体配置已保存')
        setTimeout(() => setSaved(false), 2000)
      } else {
        const err = await res.json().catch(() => ({})) as { message?: string; error?: string }
        toast.error(err.message || err.error || `保存失败 (${res.status})`)
      }
    } catch (e) {
      console.error('Save failed:', e)
      toast.error('网络异常，保存失败')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">加载中...</div>
  }
  if (!agent) {
    return <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">智能体不存在</div>
  }

  const displayModel = agent.model || defaultModel || 'CLI 默认模型'
  const nameLocked = Boolean(agent.isPreset || agent.isOrchestrator)

  return (
    <div className="flex flex-1 flex-col gap-6 p-6 md:p-8 max-w-4xl mx-auto w-full">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Link href="/agents" className="text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <Avatar className="h-10 w-10">
          <AvatarFallback className="text-sm text-white" style={{ backgroundColor: agent.accentColor }}>
            {name.charAt(0)}
          </AvatarFallback>
        </Avatar>
        <div className="flex-1 min-w-0">
          <h1 className="text-lg font-semibold tracking-tight">{name}</h1>
          <p className="text-xs text-muted-foreground truncate">{agent.expertise}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Badge variant="outline" className="text-xs">{platformLabel(agent.platform)}</Badge>
          <Badge variant="outline" className="text-xs">{displayModel}</Badge>
        </div>
      </div>

      {/* Sections */}
      <div className="space-y-4">
        {/* Basic info */}
        <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
          <h2 className="text-sm font-medium mb-3">基本信息</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">名称</label>
              <Input value={name} onChange={e => setName(e.target.value)} disabled={nameLocked} className="h-9 text-sm rounded-xl" />
              {nameLocked && <p className="text-xs text-muted-foreground mt-1">预设角色与 Orchestrator 名称不可修改</p>}
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">模型</label>
              <Input value={model} onChange={e => setModel(e.target.value)} placeholder={defaultModel || 'CLI 默认模型'} className="h-9 text-sm rounded-xl" />
            </div>
          </div>
        </section>

        {/* Capabilities */}
        <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
          <h2 className="text-sm font-medium mb-3">能力标签</h2>
          <div className="flex flex-wrap items-center gap-2">
            {capabilities.map((cap) => (
              <Badge
                key={cap}
                variant="secondary"
                className="text-xs cursor-pointer"
                onClick={() => setCapabilities(prev => prev.filter(c => c !== cap))}
                title="点击移除标签"
              >
                {cap} ×
              </Badge>
            ))}
            <div className="flex items-center gap-1.5">
              <Input
                value={capInput}
                onChange={e => setCapInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddCapability() } }}
                placeholder="新标签"
                className="h-7 w-28 text-xs rounded-full"
              />
              <Button type="button" variant="outline" size="sm" className="h-7 text-xs gap-1 rounded-full" onClick={handleAddCapability}>
                + 添加
              </Button>
            </div>
          </div>
        </section>

        {/* System Prompt */}
        <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
          <h2 className="text-sm font-medium mb-3">System Prompt</h2>
          <Textarea
            value={systemPrompt}
            onChange={e => setSystemPrompt(e.target.value)}
            rows={6}
            className="text-sm font-mono rounded-xl"
          />
          <div className="flex justify-end mt-3">
            <Button size="sm" className="gap-1.5 rounded-full px-4" onClick={handleSave} disabled={saving}>
              {saved ? <><Check className="h-3 w-3" /> 已保存</> : saving ? '保存中...' : <><Save className="h-3 w-3" /> 保存</>}
            </Button>
          </div>
        </section>

        {/* Platform & Model */}
        <section className="rounded-2xl border border-border/80 bg-card p-5 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
          <h2 className="text-sm font-medium mb-3">运行信息</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">平台</label>
              <div className="text-sm">{agent.platform === 'opencode' ? 'OpenCode CLI' : agent.platform === 'codex' ? 'Codex CLI' : 'Claude Code CLI'}</div>
            </div>
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">模型</label>
              <div className="text-sm">{displayModel}</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
