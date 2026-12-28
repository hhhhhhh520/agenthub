import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { invalidateAgentCliSessions } from '@/lib/services/cli-session'
import {
  buildTeamConfigBundle,
  parseTeamConfigBundle,
  readTeamConfigFromProject,
  TEAM_CONFIG_REL_PATH,
  writeTeamConfigToProject,
  writeTeamSkillsAndMemoryToProject,
  type TeamConfigBundle,
} from '@/lib/contracts/team-config'
import { hasLoneSurrogates } from '@/lib/utils'

async function resolveSessionProjectDir(sessionId?: string | null): Promise<{ projectDir: string; title: string } | null> {
  const sid = sessionId?.trim()
  if (!sid) return null
  const session = await prisma.session.findUnique({
    where: { id: sid },
    select: { projectDir: true, title: true },
  })
  if (!session?.projectDir?.trim()) return null
  return { projectDir: session.projectDir.trim(), title: session.title }
}

const PRESET_ROLE_NAMES = new Set([
  '产品经理',
  '架构师',
  '前端工程师',
  '后端工程师',
  '测试工程师',
  'UI设计师',
  'UI 设计师',
])

async function applyTeamAgentsToDb(
  bundle: TeamConfigBundle,
  opts: { overwriteModel?: boolean; overwritePlatform?: boolean } = {},
): Promise<{ created: string[]; updated: string[] }> {
  const created: string[] = []
  const updated: string[] = []

  for (const tpl of bundle.agents) {
    const existing = await prisma.agent.findUnique({ where: { name: tpl.name } })
    if (existing) {
      if (existing.isOrchestrator) continue
      const nextPlatform = opts.overwritePlatform ? tpl.platform : existing.platform
      const nextTools = JSON.stringify(tpl.tools)
      const promptChanged = existing.systemPrompt !== tpl.systemPrompt
      const platformChanged = existing.platform !== nextPlatform
      const toolsChanged = existing.tools !== nextTools
      const nextModel = opts.overwriteModel
        ? (tpl.model ?? '')
        : (existing.model || tpl.model || '')

      // Strictly preserve existing local `apiKey`, `baseUrl`, and (by default) local `platform`.
      await prisma.agent.update({
        where: { id: existing.id },
        data: {
          expertise: tpl.expertise,
          systemPrompt: tpl.systemPrompt,
          platform: nextPlatform,
          model: nextModel,
          ...(tpl.accentColor ? { accentColor: tpl.accentColor } : {}),
          capabilities: JSON.stringify(tpl.capabilities),
          tools: nextTools,
        },
      })
      if (promptChanged || platformChanged || toolsChanged) {
        await invalidateAgentCliSessions(existing.id)
      }
      updated.push(tpl.name)
    } else {
      await prisma.agent.create({
        data: {
          name: tpl.name,
          expertise: tpl.expertise,
          systemPrompt: tpl.systemPrompt,
          platform: tpl.platform,
          model: tpl.model || '',
          baseUrl: '',
          apiKey: '',
          accentColor: tpl.accentColor || '#6366f1',
          capabilities: JSON.stringify(tpl.capabilities),
          tools: JSON.stringify(tpl.tools),
          isPreset: PRESET_ROLE_NAMES.has(tpl.name),
          status: 'idle',
        },
      })
      created.push(tpl.name)
    }
  }

  return { created, updated }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sessionId = searchParams.get('sessionId')
  const proj = await resolveSessionProjectDir(sessionId)

  const agents = await prisma.agent.findMany({
    where: { isOrchestrator: false },
    orderBy: { name: 'asc' },
    select: {
      name: true,
      expertise: true,
      systemPrompt: true,
      platform: true,
      model: true,
      accentColor: true,
      capabilities: true,
      tools: true,
    },
  })

  const bundle = buildTeamConfigBundle({
    agents,
    projectDir: proj?.projectDir,
    name: proj?.title,
  })

  let projectFileExists = false
  if (proj?.projectDir) {
    const check = readTeamConfigFromProject(proj.projectDir)
    if (check.ok) projectFileExists = check.exists
  }

  return NextResponse.json({
    bundle,
    projectDir: proj?.projectDir || '',
    projectFileRelPath: TEAM_CONFIG_REL_PATH,
    projectFileExists,
  })
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try {
    const raw = await request.text()
    if (hasLoneSurrogates(raw)) {
      return NextResponse.json({ error: 'INVALID_STRING', message: '请求包含非法 UTF-16 字符' }, { status: 400 })
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'INVALID_BODY', message: '请求体必须是 JSON 对象' }, { status: 400 })
    }
    body = parsed as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'INVALID_JSON', message: '无法解析 JSON 请求体' }, { status: 400 })
  }

  const action = typeof body.action === 'string' ? body.action : ''
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
  const overwriteModel = body.overwriteModel === true
  const overwritePlatform = body.overwritePlatform === true

  if (action === 'export_to_project') {
    const proj = await resolveSessionProjectDir(sessionId)
    if (!proj) {
      return NextResponse.json({ error: 'NO_PROJECT_DIR', message: '请选择已绑定项目目录的会话' }, { status: 400 })
    }
    const agents = await prisma.agent.findMany({
      where: { isOrchestrator: false },
      orderBy: { name: 'asc' },
      select: {
        name: true,
        expertise: true,
        systemPrompt: true,
        platform: true,
        model: true,
        accentColor: true,
        capabilities: true,
        tools: true,
      },
    })
    const bundle = buildTeamConfigBundle({ agents, projectDir: proj.projectDir, name: proj.title })
    const written = writeTeamConfigToProject(proj.projectDir, bundle)
    if (!written.ok) {
      return NextResponse.json({ error: 'EXPORT_FAILED', message: written.error }, { status: 400 })
    }
    return NextResponse.json({
      ok: true,
      path: TEAM_CONFIG_REL_PATH,
      agentCount: bundle.agents.length,
      skillCount: bundle.skills.length,
      bundle,
    })
  }

  if (action === 'import_from_project') {
    const proj = await resolveSessionProjectDir(sessionId)
    if (!proj) {
      return NextResponse.json({ error: 'NO_PROJECT_DIR', message: '请选择已绑定项目目录的会话' }, { status: 400 })
    }
    const read = readTeamConfigFromProject(proj.projectDir)
    if (!read.ok) {
      return NextResponse.json({ error: 'READ_FAILED', message: read.error }, { status: 400 })
    }
    if (!read.exists || !read.bundle) {
      return NextResponse.json({ error: 'NOT_FOUND', message: `项目目录中不存在 ${TEAM_CONFIG_REL_PATH}` }, { status: 404 })
    }
    const applied = await applyTeamAgentsToDb(read.bundle, { overwriteModel, overwritePlatform })
    const synced = body.syncProjectFiles === true
      ? writeTeamSkillsAndMemoryToProject(proj.projectDir, read.bundle)
      : { ok: true as const, writtenSkills: [], memoryUpdated: false }
    if (!synced.ok) {
      return NextResponse.json({ error: 'SYNC_FILES_FAILED', message: synced.error }, { status: 400 })
    }
    return NextResponse.json({
      ok: true,
      ...applied,
      writtenSkills: synced.writtenSkills,
      memoryUpdated: synced.memoryUpdated,
    })
  }

  if (action === 'import_bundle') {
    const validated = parseTeamConfigBundle(body.bundle)
    if (!validated.ok) {
      return NextResponse.json({ error: 'INVALID_BUNDLE', message: validated.error }, { status: 400 })
    }
    const applied = await applyTeamAgentsToDb(validated.bundle, { overwriteModel, overwritePlatform })
    let writtenSkills: string[] = []
    let memoryUpdated = false
    if (body.syncProjectFiles === true && sessionId) {
      const proj = await resolveSessionProjectDir(sessionId)
      if (proj) {
        const synced = writeTeamSkillsAndMemoryToProject(proj.projectDir, validated.bundle)
        if (!synced.ok) {
          return NextResponse.json({ error: 'SYNC_FILES_FAILED', message: synced.error }, { status: 400 })
        }
        writtenSkills = synced.writtenSkills
        memoryUpdated = synced.memoryUpdated
      }
    }
    return NextResponse.json({
      ok: true,
      ...applied,
      writtenSkills,
      memoryUpdated,
    })
  }

  return NextResponse.json({ error: 'INVALID_ACTION', message: '不支持的操作类型' }, { status: 400 })
}
