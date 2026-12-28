'use client'

import { useCallback, useEffect, useState } from 'react'
import { Download, FolderGit2, ShieldCheck, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'

interface SessionOption {
  id: string
  title: string
  projectDir?: string | null
}

interface TeamConfigPreview {
  bundle: {
    version: number
    exportedAt: string
    name?: string
    agents: Array<{ name: string; platform: string; model?: string; tools: string[] }>
    memoryMarkdown?: string
    skills: Array<{ name: string; content: string }>
  }
  projectDir: string
  projectFileRelPath: string
  projectFileExists: boolean
}

export function TeamConfigCard({ readOnly }: { readOnly: boolean }) {
  const [sessions, setSessions] = useState<SessionOption[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState('')
  const [preview, setPreview] = useState<TeamConfigPreview | null>(null)
  const [importText, setImportText] = useState('')
  const [syncProjectFiles, setSyncProjectFiles] = useState(true)
  const [overwriteModel, setOverwriteModel] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    fetch('/api/sessions', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : []))
      .then((list: SessionOption[]) => {
        if (!Array.isArray(list)) return
        const withDir = list.filter(s => s.projectDir && s.projectDir.trim())
        setSessions(withDir)
        if (withDir.length > 0) setSelectedSessionId(prev => prev || withDir[0].id)
      })
      .catch(() => {})
  }, [])

  const loadPreview = useCallback(async (sid: string) => {
    const query = sid ? `?sessionId=${encodeURIComponent(sid)}` : ''
    const res = await fetch(`/api/team/config${query}`, { cache: 'no-store' })
    if (!res.ok) return
    const data = await res.json() as TeamConfigPreview
    setPreview(data)
  }, [])

  useEffect(() => {
    void loadPreview(selectedSessionId)
  }, [selectedSessionId, loadPreview])

  const handleDownloadJson = () => {
    if (!preview) return
    const blob = new Blob([JSON.stringify(preview.bundle, null, 2) + '\n'], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'team-config.json'
    a.click()
    URL.revokeObjectURL(url)
    toast.success(`已导出 ${preview.bundle.agents.length} 个角色模板（已剥离所有密钥）`)
  }

  const handleExportToProject = async () => {
    if (!selectedSessionId || readOnly) return
    setBusy(true)
    try {
      const res = await fetch('/api/team/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'export_to_project', sessionId: selectedSessionId }),
      })
      const json = await res.json().catch(() => ({})) as { ok?: boolean; path?: string; agentCount?: number; message?: string; error?: string }
      if (!res.ok) throw new Error(json.message || json.error || '导出失败')
      toast.success(`已写入项目 ${json.path}（${json.agentCount} 个角色，零密钥）`)
      await loadPreview(selectedSessionId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出失败')
    } finally {
      setBusy(false)
    }
  }

  const handleImportFromProject = async () => {
    if (!selectedSessionId || readOnly) return
    setBusy(true)
    try {
      const res = await fetch('/api/team/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'import_from_project',
          sessionId: selectedSessionId,
          overwriteModel,
          // Files already live inside the same repo; avoid overwriting local MEMORY.md/skills with an older snapshot.
          syncProjectFiles: false,
        }),
      })
      const json = await res.json().catch(() => ({})) as { created?: string[]; updated?: string[]; message?: string; error?: string }
      if (!res.ok) throw new Error(json.message || json.error || '导入失败')
      toast.success(`导入完成：新增 ${json.created?.length ?? 0} 个、更新 ${json.updated?.length ?? 0} 个角色（本地密钥保持不变）`)
      await loadPreview(selectedSessionId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入失败')
    } finally {
      setBusy(false)
    }
  }

  const handleImportText = async () => {
    if (!importText.trim() || readOnly) return
    let parsed: unknown
    try {
      parsed = JSON.parse(importText)
    } catch {
      toast.error('JSON 格式错误，请检查粘贴内容')
      return
    }
    setBusy(true)
    try {
      const res = await fetch('/api/team/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'import_bundle',
          bundle: parsed,
          sessionId: selectedSessionId || undefined,
          overwriteModel,
          syncProjectFiles,
        }),
      })
      const json = await res.json().catch(() => ({})) as { created?: string[]; updated?: string[]; writtenSkills?: string[]; message?: string; error?: string }
      if (!res.ok) throw new Error(json.message || json.error || '导入失败')
      toast.success(
        `导入完成：新增 ${json.created?.length ?? 0} / 更新 ${json.updated?.length ?? 0} 角色`
        + (json.writtenSkills && json.writtenSkills.length > 0 ? `，同步 ${json.writtenSkills.length} 个技能` : ''),
      )
      setImportText('')
      await loadPreview(selectedSessionId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导入失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-2xl border border-border/80 bg-card p-5 space-y-4 shadow-[0_1px_2px_rgba(31,29,26,0.04)] dark:shadow-none">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <FolderGit2 className="h-4 w-4 text-violet-600" />
            <h2 className="text-base font-semibold">团队角色与技能模板（随 Git 仓库共享）</h2>
          </div>
          <p className="text-xs text-muted-foreground">
            把团队打磨好的角色提示词、工具白名单及项目 `.agenthub/` 记忆与技能同步到仓库，成员拉代码后一键复用。
          </p>
        </div>
        <Badge variant="secondary" className="text-xs gap-1">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          导出严格剥离 API Key / baseUrl
        </Badge>
      </div>

      <div className="rounded-md border bg-muted/20 p-3 space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="team-session-select" className="font-medium shrink-0">
            绑定项目会话：
          </label>
          <select
            id="team-session-select"
            value={selectedSessionId}
            onChange={e => setSelectedSessionId(e.target.value)}
            className="h-8 flex-1 min-w-[200px] rounded-md border bg-background px-2 text-xs"
          >
            <option value="">（不绑定项目，仅导出/导入全局角色模板）</option>
            {sessions.map(s => (
              <option key={s.id} value={s.id}>
                {s.title} — {s.projectDir}
              </option>
            ))}
          </select>
        </div>

        {preview && (
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
            <span>当前可导出：{preview.bundle.agents.length} 个角色</span>
            <span>·</span>
            <span>{preview.bundle.skills.length} 个项目技能</span>
            {preview.projectDir && (
              <>
                <span>·</span>
                <span>
                  仓库配置 <code>{preview.projectFileRelPath}</code>：
                  {preview.projectFileExists ? '已存在' : '尚未生成'}
                </span>
              </>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" className="h-8 text-xs gap-1.5" onClick={handleDownloadJson} disabled={!preview}>
            <Download className="h-3.5 w-3.5" />
            下载 JSON 模板
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs gap-1.5"
            onClick={handleExportToProject}
            disabled={!selectedSessionId || busy || readOnly}
          >
            <FolderGit2 className="h-3.5 w-3.5" />
            写入项目 .agenthub/team-config.json
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="h-8 text-xs gap-1.5"
            onClick={handleImportFromProject}
            disabled={!selectedSessionId || !preview?.projectFileExists || busy || readOnly}
          >
            <Upload className="h-3.5 w-3.5" />
            从项目仓库导入
          </Button>
        </div>
      </div>

      <div className="space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">或粘贴 JSON 模板直接导入：</span>
          <div className="flex items-center gap-4 text-muted-foreground">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={syncProjectFiles}
                onChange={e => setSyncProjectFiles(e.target.checked)}
                disabled={readOnly}
              />
              同步技能与 MEMORY.md 到所选项目
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={overwriteModel}
                onChange={e => setOverwriteModel(e.target.checked)}
                disabled={readOnly}
              />
              覆盖已有角色的模型名
            </label>
          </div>
        </div>
        <Textarea
          rows={4}
          value={importText}
          onChange={e => setImportText(e.target.value)}
          placeholder='粘贴 team-config.json 内容，例如 {"version":1,"agents":[...],"skills":[]}'
          className="font-mono text-xs"
          disabled={readOnly}
        />
        <div className="flex justify-end">
          <Button
            size="sm"
            className="h-8 text-xs"
            onClick={handleImportText}
            disabled={!importText.trim() || busy || readOnly}
          >
            解析并导入模板
          </Button>
        </div>
      </div>
    </section>
  )
}
