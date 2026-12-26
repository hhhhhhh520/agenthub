import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appendProjectLesson,
  buildProjectMemoryPromptBlock,
  readProjectLessons,
  readProjectMemoryFile,
  readProjectSkills,
} from '@/lib/contracts/project-memory'
import { buildArchitectPlanPrompt } from '@/lib/services/architect-plan-prompts'

describe('Stage B3 — Project-scoped skills & cross-session lesson memory', () => {
  let projectDir: string
  let workspaceRoot: string

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'agenthub-mem-proj-'))
    workspaceRoot = mkdtempSync(join(tmpdir(), 'agenthub-mem-ws-'))
  })

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(workspaceRoot, { recursive: true, force: true })
  })

  it('returns empty string when project has no .agenthub memory/skills and no lessons', () => {
    expect(readProjectMemoryFile(projectDir)).toBeNull()
    expect(readProjectSkills(projectDir)).toEqual([])
    expect(readProjectLessons(projectDir, workspaceRoot)).toEqual([])
    expect(buildProjectMemoryPromptBlock({ projectDir, workspaceRoot })).toBe('')
  })

  it('reads .agenthub/MEMORY.md and .agenthub/skills/*.md and persists lessons strictly outside projectDir', () => {
    mkdirSync(join(projectDir, '.agenthub', 'skills'), { recursive: true })
    writeFileSync(
      join(projectDir, '.agenthub', 'MEMORY.md'),
      '- 所有固定定位悬浮条必须保留基态 transform: translateX(-50%)\n- 前端 index.html 必须提供内联 SVG favicon',
      'utf8',
    )
    writeFileSync(
      join(projectDir, '.agenthub', 'skills', 'fastapi-sse.md'),
      'SSE 接口统一返回 text/event-stream，禁止在无 LLM Key 时返回 503。',
      'utf8',
    )
    writeFileSync(
      join(projectDir, '.agenthub', 'skills', 'frontend-layout.md'),
      'CompareTray 需兼容 1440px 与 390px，max-width 不超过 calc(100vw - 24px)。',
      'utf8',
    )

    const first = appendProjectLesson({
      projectDir,
      sessionId: 'sess-1',
      taskId: 't-fe-1',
      failureFingerprint: 'cmd:vitest:exit=1',
      summary: 'CompareTray 动画结束后缺少 transform: translateX(-50%) 导致按钮出视口',
      files: ['frontend/src/components/CompareTray.css'],
      workspaceRoot,
    })
    expect(first.recorded).toBe(true)
    expect(existsSync(first.path)).toBe(true)
    // Lessons live in workspaceRoot/memory, NEVER polluting projectDir
    expect(readdirSync(projectDir)).toEqual(['.agenthub'])

    // Duplicate (same fingerprint + same files) is deduplicated
    const dup = appendProjectLesson({
      projectDir,
      sessionId: 'sess-2',
      taskId: 't-fe-2',
      failureFingerprint: 'cmd:vitest:exit=1',
      summary: '重复记录',
      files: ['frontend/src/components/CompareTray.css'],
      workspaceRoot,
    })
    expect(dup.recorded).toBe(false)
    expect(readProjectLessons(projectDir, workspaceRoot)).toHaveLength(1)

    const block = buildProjectMemoryPromptBlock({
      projectDir,
      taskFiles: ['frontend/src/components/CompareTray.css'],
      taskDescription: '修复对比托盘布局与样式',
      workspaceRoot,
      maxChars: 2400,
    })
    expect(block).toContain('transform: translateX(-50%)')
    expect(block).toContain('.agenthub/skills/frontend-layout.md')
    expect(block).toContain('CompareTray 动画结束后缺少')
    expect(block.length).toBeLessThanOrEqual(2400)

    const prompt = buildArchitectPlanPrompt({
      requestText: '实现手机选购应用',
      projectMemory: block,
      agents: [
        { id: 'fe', name: '前端工程师', expertise: 'React', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Bash']) },
      ],
    })
    expect(prompt).toContain('<project_memory>')
    expect(prompt).toContain('CompareTray 动画结束后缺少')
  })
})
