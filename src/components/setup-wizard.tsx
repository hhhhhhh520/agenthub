'use client'
import { useState, useEffect } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { assertOkResponse } from '@/lib/http-error'
import { ONBOARDING_CHECKLIST } from '@/lib/onboarding'
import { platformLabel } from '@/lib/adapter/transport'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onComplete: () => void
}

export function SetupWizard({ open, onOpenChange, onComplete }: Props) {
  const [step, setStep] = useState<'welcome' | 'config' | 'agents' | 'done'>('welcome')
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [providers, setProviders] = useState<{ name: string; displayName: string; baseUrl: string; model: string }[]>([])
  const [showProviders, setShowProviders] = useState(false)
  const [testResult, setTestResult] = useState<{ success: boolean; response?: string; error?: string; message?: string; platform?: string } | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [applyToPresets, setApplyToPresets] = useState(true)

  const [imported, setImported] = useState(false)
  const [importedInfo, setImportedInfo] = useState<{ model: string; baseUrlMasked: string } | null>(null)

  const [detectedPlatform, setDetectedPlatform] = useState<string | null>(null)
  const [detectedPlatforms, setDetectedPlatforms] = useState<Array<{ platform: string; version?: string; acpAvailable?: boolean }>>([])
  const [detecting, setDetecting] = useState(false)

  useEffect(() => {
    if (!open) {
      setStep('welcome')
      setApiKey('')
      setModel('')
      setBaseUrl('')
      setShowProviders(false)
      setTestResult(null)
      setTesting(false)
      setSaving(false)
      setError('')
      setApplyToPresets(true)
      setImported(false)
      setImportedInfo(null)
      setDetectedPlatform(null)
      setDetectedPlatforms([])
      setDetecting(false)
    }
  }, [open])

  // 进入 config 步骤时自动检测 CLI
  const detectPlatform = async () => {
    setDetecting(true)
    try {
      const res = await fetch('/api/config/detect-platform', { method: 'POST' })
      await assertOkResponse(res, '检测平台失败')
      const data = await res.json()
      const list: Array<{ platform: string; version?: string; acpAvailable?: boolean }> = Array.isArray(data.platforms) ? data.platforms : []
      setDetectedPlatforms(list)
      const preferred = list.find(p => p.acpAvailable) || list[0]
      setDetectedPlatform(data.cliAvailable ? (preferred?.platform || data.platform) : null)
    } catch {
      setDetectedPlatform(null)
      setDetectedPlatforms([])
    } finally {
      setDetecting(false)
    }
  }

  const fetchProviders = async () => {
    try {
      const res = await fetch('/api/providers')
      await assertOkResponse(res, '读取服务商配置失败')
      const data = await res.json()
      setProviders(data)
      setShowProviders(true)
    } catch { setError('读取服务商配置失败') }
  }

  const importProvider = async (providerName: string) => {
    try {
      const res = await fetch('/api/config/import-provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerName }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || '导入失败')
      const orchRes = await fetch('/api/config/orchestrator')
      const orchData = await orchRes.json()
      setImported(true)
      setImportedInfo({ model: orchData.model || data.model, baseUrlMasked: orchData.baseUrl || '' })
      setShowProviders(false)
      setTestResult(null)
    } catch (e) { setError(e instanceof Error ? e.message : '导入失败') }
  }

  const testConnection = async () => {
    if (!imported && !apiKey && !detectedPlatform) {
      setError('请先填写 API Key 或确认 CLI 可用')
      return
    }
    setTesting(true)
    setTestResult(null)
    setError('')
    try {
      // 连接测试不落库：把表单草稿交给后端实际测试；CLI 模式发送空草稿，后端回退 CLI 检测。
      const res = await fetch('/api/config/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey,
          model,
          baseUrl,
          platform: detectedPlatform,
          ...(imported ? { useSaved: true } : {}),
        }),
      })
      await assertOkResponse(res, '连接测试失败')
      const data = await res.json()
      setTestResult(data)
    } catch (e) {
      setTestResult({ success: false, error: e instanceof Error ? e.message : '测试失败' })
    } finally {
      setTesting(false)
    }
  }

  const handleComplete = async () => {
    setSaving(true)
    setError('')
    try {
      // 保存配置到 Orchestrator Agent 和 AppConfig（CLI 模式下不覆盖已保存的 API 凭据）
      const platform = detectedPlatform || 'claude-code'
      if (!imported) {
        const payload: Record<string, string> = { platform }
        if (!detectedPlatform) {
          if (apiKey.trim()) payload.apiKey = apiKey.trim()
          if (model.trim()) payload.model = model.trim()
          if (baseUrl.trim()) payload.baseUrl = baseUrl.trim()
        }
        const saveRes = await fetch('/api/config/orchestrator', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        await assertOkResponse(saveRes, '保存配置失败')
      }

      if (applyToPresets && detectedPlatform) {
        const orchRes = await fetch('/api/config/orchestrator')
        await assertOkResponse(orchRes, '读取配置失败')
        const orchData = await orchRes.json()
        const agentsRes = await fetch('/api/agents?preset=true')
        await assertOkResponse(agentsRes, '读取预设智能体失败')
        const agents = await agentsRes.json()
        for (const agent of agents) {
          const updateRes = await fetch(`/api/agents/${agent.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              platform: detectedPlatform,
              ...(orchData.model || model ? { model: orchData.model || model } : {}),
            }),
          })
          await assertOkResponse(updateRes, `更新智能体 ${agent.name || agent.id} 失败`)
        }
      }

      const completeRes = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setupCompleted: 'true' }),
      })
      await assertOkResponse(completeRes, '保存完成状态失败')

      setStep('done')
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const handleSkip = async () => {
    setError('')
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setupCompleted: 'true' }),
      })
      await assertOkResponse(res, '保存跳过状态失败')
      onOpenChange(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {step === 'welcome' && (
          <>
            <DialogHeader>
              <DialogTitle>欢迎使用 AgentHub</DialogTitle>
              <DialogDescription>
                AgentHub 是一个多智能体协作平台，通过 ACP 协议驱动本地 CLI（Claude Code / OpenCode / Codex）执行任务。
              </DialogDescription>
            </DialogHeader>
            <div className="text-sm text-gray-600 space-y-2 mt-2">
              <p>配置后你将获得：</p>
              <ul className="list-disc ml-4 space-y-1">
                <li>智能推荐：根据任务描述自动选择合适的智能体</li>
                <li>任务协调：Orchestrator 分析需求并分配给专业智能体</li>
                <li>多智能体讨论：智能体之间协作解决复杂问题</li>
              </ul>
            </div>
            {error && <p className="text-sm text-red-500">{error}</p>}
            <DialogFooter>
              <Button variant="outline" onClick={handleSkip}>跳过，稍后配置</Button>
              <Button onClick={() => { setStep('config'); detectPlatform() }}>开始配置</Button>
            </DialogFooter>
          </>
        )}

        {step === 'config' && (
          <>
            <DialogHeader>
              <DialogTitle>检测平台配置</DialogTitle>
              <DialogDescription>
                自动检测本机可用的 ACP CLI 平台（Claude Code / OpenCode / Codex），或为 CLI 填入自定义 API 凭据。
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              {/* CLI 检测结果 */}
              {detecting && (
                <div className="bg-gray-50 p-3 rounded text-sm text-gray-600">
                  正在检测 CLI 工具...
                </div>
              )}
              {!detecting && detectedPlatform && (
                <div className="bg-green-50 text-green-700 p-3 rounded text-sm space-y-1">
                  <p className="font-medium">
                    检测到 {platformLabel(detectedPlatform)}
                  </p>
                  <p>Orchestrator 将使用 CLI 平台执行任务，无需配置 API Key。</p>
                  {detectedPlatforms.length > 1 && (
                    <div className="pt-1">
                      <label className="text-xs font-medium">选择默认平台</label>
                      <select
                        className="mt-1 w-full rounded border px-2 py-1.5 text-sm text-gray-900"
                        value={detectedPlatform}
                        onChange={e => setDetectedPlatform(e.target.value)}
                      >
                        {detectedPlatforms.map(p => (
                          <option key={p.platform} value={p.platform}>
                            {platformLabel(p.platform)}{p.version ? `（${p.version}）` : ''}{p.acpAvailable ? ' · ACP' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
              {!detecting && !detectedPlatform && !imported && (
                <div className="bg-yellow-50 dark:bg-amber-950/35 text-yellow-800 dark:text-amber-300 p-3 rounded text-sm space-y-1">
                  <p className="font-medium">未检测到可用 ACP CLI 工具</p>
                  <p>AgentHub 通过 ACP 协议调用 Claude CLI / OpenCode CLI / Codex CLI。请先安装至少一个 CLI（也可先在此预填 API 凭据供安装后复用）。</p>
                </div>
              )}

              {/* 导入成功提示 */}
              {imported && importedInfo ? (
                <div className="bg-green-50 text-green-700 p-3 rounded text-sm space-y-1">
                  <p className="font-medium">已从 CC-Switch 导入配置</p>
                  <p>模型：{importedInfo.model}</p>
                  {importedInfo.baseUrlMasked && <p>Base URL：{importedInfo.baseUrlMasked}</p>}
                  <p>API Key：已安全保存到服务器（浏览器不存储真实密钥）</p>
                  <Button variant="outline" size="sm" className="mt-2" onClick={() => { setImported(false); setImportedInfo(null) }}>重新手动配置</Button>
                </div>
              ) : null}

              {/* 手动输入（CLI 不可用且未导入时显示） */}
              {!detectedPlatform && !imported && (
                <>
                  <div>
                    <label className="text-sm font-medium">API Key</label>
                    <Input
                      type="password"
                      value={apiKey}
                      onChange={e => { setApiKey(e.target.value); setTestResult(null) }}
                      placeholder="sk-ant-..."
                      className="mt-1"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium">模型</label>
                    <Input
                      value={model}
                      onChange={e => { setModel(e.target.value); setTestResult(null) }}
                      placeholder="claude-sonnet-4-20250514"
                      className="mt-1"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-medium">Base URL（可选，用于第三方 API）</label>
                    <Input
                      value={baseUrl}
                      onChange={e => { setBaseUrl(e.target.value); setTestResult(null) }}
                      placeholder="https://api.example.com"
                      className="mt-1"
                    />
                  </div>
                </>
              )}

              <div className="flex gap-2">
                {!imported && !detectedPlatform && (
                  <Button variant="outline" size="sm" onClick={fetchProviders}>
                    从 CC-Switch 导入
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={testConnection} disabled={testing}>
                  {testing ? '测试中...' : '测试连接'}
                </Button>
              </div>
              {testResult && (
                <div className={`text-sm p-2.5 rounded-xl border ${
                  testResult.success
                    ? 'bg-emerald-50 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                    : 'bg-destructive/10 border-destructive/30 text-destructive'
                }`}>
                  {testResult.success ? `连接成功：${testResult.response || testResult.message || ''}` : `连接失败：${testResult.error || testResult.message || ''}`}
                </div>
              )}
              {showProviders && providers.length > 0 && (
                <div className="space-y-1 border border-border rounded-xl p-2 max-h-32 overflow-y-auto bg-card">
                  <p className="text-xs text-muted-foreground">选择服务商导入配置：</p>
                  {providers.map(p => (
                    <button
                      key={p.name}
                      type="button"
                      className="text-xs w-full text-left px-2 py-1.5 hover:bg-accent rounded-lg transition-colors"
                      onClick={() => importProvider(p.name)}
                    >
                      {p.displayName}
                    </button>
                  ))}
                </div>
              )}
              {error && <p className="text-sm text-red-500">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setStep('welcome')}>上一步</Button>
              <Button variant="outline" onClick={handleSkip}>跳过，稍后配置</Button>
              <Button onClick={() => setStep('agents')}>下一步</Button>
            </DialogFooter>
          </>
        )}

        {step === 'agents' && (
          <>
            <DialogHeader>
              <DialogTitle>预设智能体平台设置</DialogTitle>
              <DialogDescription>
                {detectedPlatform
                  ? `已选择 ${platformLabel(detectedPlatform)}，勾选下方选项可同步更新全部预设角色平台。`
                  : '尚未检测到本机 CLI，预设角色将保持默认配置，待安装 CLI 后可在「智能体」页面调整。'}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              {detectedPlatform && (
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={applyToPresets}
                    onChange={e => setApplyToPresets(e.target.checked)}
                    className="accent-blue-500"
                  />
                  将全部预设智能体同步切换为 {platformLabel(detectedPlatform)}
                </label>
              )}
              <p className="text-xs text-gray-500">
                架构师、前端工程师、后端工程师、测试工程师、产品经理、UI 设计师
              </p>
              {error && <p className="text-sm text-red-500">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setStep('config')}>上一步</Button>
              <Button variant="outline" onClick={handleSkip}>跳过，稍后配置</Button>
              <Button onClick={handleComplete} disabled={saving}>
                {saving ? '保存中...' : '完成配置'}
              </Button>
            </DialogFooter>
          </>
        )}

        {step === 'done' && (
          <>
            <DialogHeader>
              <DialogTitle>配置完成</DialogTitle>
              <DialogDescription>
                接下来按这 3 步开始；需要你确认时，聊天顶部会给出提示。
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              {ONBOARDING_CHECKLIST.map((item, index) => (
                <div key={item.title} className="flex gap-3 rounded-lg border bg-muted/30 p-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                    {index === 0 ? '✓' : index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{item.title}</p>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{item.detail}</p>
                  </div>
                </div>
              ))}
            </div>
            <DialogFooter>
              <Button onClick={() => { onComplete(); onOpenChange(false) }}>
                开始使用
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
