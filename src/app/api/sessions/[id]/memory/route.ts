import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import {
  deleteProjectLesson,
  MAX_MEMORY_FILE_BYTES,
  readProjectLessons,
  readProjectMemoryFile,
  readProjectSkills,
  saveProjectMemoryFile,
} from '@/lib/contracts/project-memory'

function hasLoneSurrogates(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

/**
 * GET /api/sessions/[id]/memory
 * Returns project-scoped `.agenthub/MEMORY.md`, `.agenthub/skills/*.md`, and
 * workspace-stored cross-session auto-captured lessons (`lessons.jsonl`).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const session = await prisma.session.findUnique({
    where: { id },
    select: { id: true, projectDir: true },
  })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }

  const projectDir = session.projectDir?.trim() || ''
  if (!projectDir) {
    return NextResponse.json({
      sessionId: id,
      projectDir: '',
      hasProjectDir: false,
      maxMemoryBytes: MAX_MEMORY_FILE_BYTES,
      memoryContent: '',
      skills: [],
      lessons: [],
    })
  }

  return NextResponse.json({
    sessionId: id,
    projectDir,
    hasProjectDir: true,
    maxMemoryBytes: MAX_MEMORY_FILE_BYTES,
    memoryContent: readProjectMemoryFile(projectDir) || '',
    skills: readProjectSkills(projectDir),
    lessons: readProjectLessons(projectDir),
  })
}

/**
 * PUT /api/sessions/[id]/memory
 * Saves `<session.projectDir>/.agenthub/MEMORY.md` (path always resolved from DB).
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: '无效的 JSON 请求体' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: '请求体必须为 JSON 对象' }, { status: 400 })
  }
  const { memoryContent } = body as { memoryContent?: unknown }
  if (typeof memoryContent !== 'string') {
    return NextResponse.json({ error: 'memoryContent 必须为字符串' }, { status: 400 })
  }
  if (hasLoneSurrogates(memoryContent)) {
    return NextResponse.json({ error: 'memoryContent 包含非法 Unicode 代理字符' }, { status: 400 })
  }

  const session = await prisma.session.findUnique({
    where: { id },
    select: { id: true, projectDir: true },
  })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }
  const projectDir = session.projectDir?.trim() || ''
  if (!projectDir) {
    return NextResponse.json({ error: '当前会话尚未绑定项目目录，无法保存项目记忆' }, { status: 400 })
  }

  const saved = saveProjectMemoryFile(projectDir, memoryContent)
  if (!saved.ok) {
    return NextResponse.json({ error: saved.error }, { status: 400 })
  }
  return NextResponse.json({
    ok: true,
    sessionId: id,
    memoryContent: saved.memoryContent,
  })
}

/**
 * DELETE /api/sessions/[id]/memory?lessonId=<id>
 * Removes one auto-captured lesson from `<workspaceRoot>/memory/<hash>/lessons.jsonl`.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const url = new URL(request.url)
  let lessonId = url.searchParams.get('lessonId')?.trim() || ''
  if (!lessonId) {
    try {
      const body = await request.json() as { lessonId?: unknown }
      if (typeof body?.lessonId === 'string') lessonId = body.lessonId.trim()
    } catch {
      // Optional body when query param missing
    }
  }
  if (!lessonId) {
    return NextResponse.json({ error: '缺少 lessonId 参数' }, { status: 400 })
  }

  const session = await prisma.session.findUnique({
    where: { id },
    select: { id: true, projectDir: true },
  })
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 })
  }
  const projectDir = session.projectDir?.trim() || ''
  if (!projectDir) {
    return NextResponse.json({ error: '当前会话尚未绑定项目目录' }, { status: 400 })
  }

  const res = deleteProjectLesson(projectDir, lessonId)
  return NextResponse.json({ ok: true, removed: res.removed })
}
