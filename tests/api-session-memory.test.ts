import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendProjectLesson } from '@/lib/contracts/project-memory'

describe('API /api/sessions/[id]/memory — GET / PUT / DELETE', () => {
  let projectDir: string
  let workspaceRoot: string

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'agenthub-api-mem-proj-'))
    workspaceRoot = mkdtempSync(join(tmpdir(), 'agenthub-api-mem-ws-'))
    vi.stubEnv('AGENTHUB_WORKSPACE_ROOT', workspaceRoot)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock('@/lib/db')
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('reads, updates, clears .agenthub/MEMORY.md, lists skills, and deletes individual lessons', async () => {
    vi.resetModules()

    const sid = 'sess-mem-1'
    mkdirSync(join(projectDir, '.agenthub', 'skills'), { recursive: true })
    writeFileSync(join(projectDir, '.agenthub', 'skills', 'css-rules.md'), 'Always keep translateX(-50%).', 'utf8')

    appendProjectLesson({
      projectDir,
      sessionId: sid,
      taskId: 'task-1',
      failureFingerprint: 'cmd:vitest:exit=1',
      summary: '托盘定位缺少基态 transform',
      files: ['frontend/src/CompareTray.css'],
      workspaceRoot,
    })

    vi.doMock('@/lib/db', () => ({
      prisma: {
        session: {
          findUnique: vi.fn(({ where }: { where: { id: string } }) => {
            if (where.id === sid) return Promise.resolve({ id: sid, projectDir })
            if (where.id === 'sess-nodir') return Promise.resolve({ id: 'sess-nodir', projectDir: '' })
            return Promise.resolve(null)
          }),
        },
      },
    }))

    const { GET, PUT, DELETE } = await import('@/app/api/sessions/[id]/memory/route')

    // 404 on unknown session
    const missing = await GET(new Request('http://localhost/api/sessions/unknown/memory'), {
      params: Promise.resolve({ id: 'unknown' }),
    })
    expect(missing.status).toBe(404)

    // Unbound projectDir returns hasProjectDir=false and rejects PUT
    const noDirGet = await GET(new Request('http://localhost/api/sessions/sess-nodir/memory'), {
      params: Promise.resolve({ id: 'sess-nodir' }),
    })
    expect(noDirGet.status).toBe(200)
    expect((await noDirGet.json()).hasProjectDir).toBe(false)

    const noDirPut = await PUT(
      new Request('http://localhost/api/sessions/sess-nodir/memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryContent: 'test' }),
      }),
      { params: Promise.resolve({ id: 'sess-nodir' }) },
    )
    expect(noDirPut.status).toBe(400)

    // Initial GET reads skill + lesson
    const get1 = await GET(new Request(`http://localhost/api/sessions/${sid}/memory`), {
      params: Promise.resolve({ id: sid }),
    })
    expect(get1.status).toBe(200)
    const body1 = await get1.json() as {
      hasProjectDir: boolean
      memoryContent: string
      skills: Array<{ name: string }>
      lessons: Array<{ lessonId: string; summary: string }>
    }
    expect(body1.hasProjectDir).toBe(true)
    expect(body1.memoryContent).toBe('')
    expect(body1.skills.map(s => s.name)).toEqual(['css-rules'])
    expect(body1.lessons).toHaveLength(1)
    const lessonId = body1.lessons[0].lessonId

    // Reject lone surrogates and oversized payloads
    const badSurrogate = await PUT(
      new Request(`http://localhost/api/sessions/${sid}/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryContent: 'bad-\uD800' }),
      }),
      { params: Promise.resolve({ id: sid }) },
    )
    expect(badSurrogate.status).toBe(400)

    const tooBig = await PUT(
      new Request(`http://localhost/api/sessions/${sid}/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryContent: 'x'.repeat(20_000) }),
      }),
      { params: Promise.resolve({ id: sid }) },
    )
    expect(tooBig.status).toBe(400)

    // PUT writes .agenthub/MEMORY.md
    const putOk = await PUT(
      new Request(`http://localhost/api/sessions/${sid}/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryContent: '- 必须保留 inline SVG favicon' }),
      }),
      { params: Promise.resolve({ id: sid }) },
    )
    expect(putOk.status).toBe(200)
    const memPath = join(projectDir, '.agenthub', 'MEMORY.md')
    expect(existsSync(memPath)).toBe(true)
    expect(readFileSync(memPath, 'utf8')).toContain('inline SVG favicon')

    // DELETE removes the lesson
    const delRes = await DELETE(
      new Request(`http://localhost/api/sessions/${sid}/memory?lessonId=${encodeURIComponent(lessonId)}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: sid }) },
    )
    expect(delRes.status).toBe(200)
    expect((await delRes.json()).removed).toBe(true)

    // PUT empty string removes MEMORY.md cleanly
    const clearRes = await PUT(
      new Request(`http://localhost/api/sessions/${sid}/memory`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryContent: '   ' }),
      }),
      { params: Promise.resolve({ id: sid }) },
    )
    expect(clearRes.status).toBe(200)
    expect(existsSync(memPath)).toBe(false)
  })
})
