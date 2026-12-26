/**
 * Project-scoped skills & cross-session lesson memory (Stage B3).
 *
 * Pure L0 contract module (zero DB / subprocess / upper-layer dependencies).
 * - Reads opt-in project-local `.agenthub/MEMORY.md` and `.agenthub/skills/*.md`
 *   (never reads host `~/.claude`, preserving isolation; skips symlinks).
 * - Persists auto-captured failure→fix lessons strictly inside
 *   `<AGENTHUB_WORKSPACE_ROOT>/memory/<projectHash>/lessons.jsonl` so the user's
 *   `projectDir` is never polluted.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { getWorkspaceRoot } from './workspace-config'

export interface ProjectSkillDoc {
  name: string
  relativePath: string
  content: string
}

export interface ProjectLessonRecord {
  version: 1
  lessonId: string
  projectHash: string
  sessionId: string
  taskId: string
  failureFingerprint: string
  summary: string
  files: string[]
  createdAt: string
}

export const MAX_MEMORY_FILE_BYTES = 16 * 1024
const MAX_SKILL_FILE_BYTES = 8 * 1024
const MAX_SKILL_FILES = 10
const MAX_LESSONS_READ = 100

export function computeProjectHash(projectDir: string): string {
  const normalized = resolve(projectDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

export function getProjectLessonsPath(projectDir: string, workspaceRoot?: string): string {
  const root = workspaceRoot || getWorkspaceRoot()
  return join(root, 'memory', computeProjectHash(projectDir), 'lessons.jsonl')
}

function safeReadRegularText(fullPath: string, maxBytes: number): string | null {
  try {
    if (!existsSync(fullPath)) return null
    const lst = lstatSync(fullPath)
    if (lst.isSymbolicLink() || !lst.isFile()) return null
    const st = statSync(fullPath)
    if (st.size <= 0 || st.size > maxBytes) {
      if (st.size <= 0) return null
      return readFileSync(fullPath, 'utf8').slice(0, maxBytes)
    }
    return readFileSync(fullPath, 'utf8')
  } catch {
    return null
  }
}

/** Read `<projectDir>/.agenthub/MEMORY.md` if present (non-symlink regular file). */
export function readProjectMemoryFile(projectDir?: string | null): string | null {
  const dir = projectDir?.trim()
  if (!dir) return null
  const content = safeReadRegularText(join(dir, '.agenthub', 'MEMORY.md'), MAX_MEMORY_FILE_BYTES)
  return content?.trim() || null
}

/**
 * Save `<projectDir>/.agenthub/MEMORY.md` safely (rejects symlinked `.agenthub`
 * or `MEMORY.md`, enforces MAX_MEMORY_FILE_BYTES). Passing empty/whitespace text
 * removes the file when present so empty boilerplate files are not left behind.
 */
export function saveProjectMemoryFile(
  projectDir: string,
  content: string,
): { ok: true; memoryContent: string } | { ok: false; error: string } {
  const dir = projectDir.trim()
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, error: '项目目录不存在或不可访问' }
  }
  const trimmed = content.replace(/\r\n/g, '\n').trim()
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_MEMORY_FILE_BYTES) {
    return { ok: false, error: `项目记忆内容超过上限（最大 ${MAX_MEMORY_FILE_BYTES} 字节）` }
  }
  const agenthubDir = join(dir, '.agenthub')
  const memoryPath = join(agenthubDir, 'MEMORY.md')
  if (existsSync(agenthubDir) && lstatSync(agenthubDir).isSymbolicLink()) {
    return { ok: false, error: '拒绝写入符号链接目录 .agenthub' }
  }
  if (existsSync(memoryPath) && lstatSync(memoryPath).isSymbolicLink()) {
    return { ok: false, error: '拒绝写入符号链接文件 .agenthub/MEMORY.md' }
  }
  if (!trimmed) {
    if (existsSync(memoryPath)) rmSync(memoryPath, { force: true })
    return { ok: true, memoryContent: '' }
  }
  mkdirSync(agenthubDir, { recursive: true })
  writeFileSync(memoryPath, trimmed + '\n', 'utf8')
  return { ok: true, memoryContent: trimmed }
}

/** Remove one auto-recorded lesson by `lessonId` from `<workspaceRoot>/memory/<hash>/lessons.jsonl`. */
export function deleteProjectLesson(
  projectDir: string,
  lessonId: string,
  workspaceRoot?: string,
): { removed: boolean } {
  const dir = projectDir.trim()
  const targetId = lessonId.trim()
  if (!dir || !targetId) return { removed: false }
  const path = getProjectLessonsPath(dir, workspaceRoot)
  if (!existsSync(path)) return { removed: false }
  const existing = readProjectLessons(dir, workspaceRoot)
  const kept = existing.filter(item => item.lessonId !== targetId)
  if (kept.length === existing.length) return { removed: false }
  if (kept.length === 0) {
    rmSync(path, { force: true })
  } else {
    writeFileSync(path, kept.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
  }
  return { removed: true }
}

/** Read opt-in `<projectDir>/.agenthub/skills/*.md` playbooks (deterministic filename order). */
export function readProjectSkills(projectDir?: string | null): ProjectSkillDoc[] {
  const dir = projectDir?.trim()
  if (!dir) return []
  const skillsDir = join(dir, '.agenthub', 'skills')
  if (!existsSync(skillsDir)) return []
  try {
    if (lstatSync(skillsDir).isSymbolicLink() || !statSync(skillsDir).isDirectory()) return []
    const files = readdirSync(skillsDir)
      .filter(name => /\.md$/i.test(name) && !name.startsWith('.'))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_SKILL_FILES)
    const docs: ProjectSkillDoc[] = []
    for (const file of files) {
      const content = safeReadRegularText(join(skillsDir, file), MAX_SKILL_FILE_BYTES)
      if (!content?.trim()) continue
      docs.push({
        name: file.replace(/\.md$/i, ''),
        relativePath: `.agenthub/skills/${file}`,
        content: content.trim(),
      })
    }
    return docs
  } catch {
    return []
  }
}

export function readProjectLessons(projectDir?: string | null, workspaceRoot?: string): ProjectLessonRecord[] {
  const dir = projectDir?.trim()
  if (!dir) return []
  const path = getProjectLessonsPath(dir, workspaceRoot)
  if (!existsSync(path)) return []
  try {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(l => l.trim())
    const tail = lines.slice(-MAX_LESSONS_READ)
    const out: ProjectLessonRecord[] = []
    for (const line of tail) {
      try {
        const parsed = JSON.parse(line) as Partial<ProjectLessonRecord>
        if (parsed && parsed.version === 1 && typeof parsed.summary === 'string' && parsed.summary.trim()) {
          out.push({
            version: 1,
            lessonId: typeof parsed.lessonId === 'string' ? parsed.lessonId : '',
            projectHash: typeof parsed.projectHash === 'string' ? parsed.projectHash : '',
            sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
            taskId: typeof parsed.taskId === 'string' ? parsed.taskId : '',
            failureFingerprint: typeof parsed.failureFingerprint === 'string' ? parsed.failureFingerprint : '',
            summary: parsed.summary.trim(),
            files: Array.isArray(parsed.files) ? parsed.files.filter((f): f is string => typeof f === 'string') : [],
            createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
          })
        }
      } catch {
        // Skip malformed trailing line
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * Append a resolved pitfall lesson for `projectDir` (deduplicating identical
 * fingerprint + file-set pairs against existing recent lessons).
 */
export function appendProjectLesson(input: {
  projectDir: string
  sessionId: string
  taskId: string
  failureFingerprint: string
  summary: string
  files: string[]
  workspaceRoot?: string
}): { recorded: boolean; path: string } {
  const path = getProjectLessonsPath(input.projectDir, input.workspaceRoot)
  const normalizedFiles = [...new Set(input.files.map(f => f.replace(/\\/g, '/').trim()).filter(Boolean))].sort()
  const fp = input.failureFingerprint.trim()
  const summary = input.summary.trim().slice(0, 400)
  if (!fp || !summary) return { recorded: false, path }

  const existing = readProjectLessons(input.projectDir, input.workspaceRoot)
  const dupKey = `${fp}|${normalizedFiles.join(',')}`
  if (existing.some(e => `${e.failureFingerprint}|${[...e.files].sort().join(',')}` === dupKey)) {
    return { recorded: false, path }
  }

  const record: ProjectLessonRecord = {
    version: 1,
    lessonId: randomUUID(),
    projectHash: computeProjectHash(input.projectDir),
    sessionId: input.sessionId,
    taskId: input.taskId,
    failureFingerprint: fp,
    summary,
    files: normalizedFiles,
    createdAt: new Date().toISOString(),
  }
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, JSON.stringify(record) + '\n', 'utf8')
  return { recorded: true, path }
}

function extractTokens(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fa5]{2,}/g) || []
  return new Set(matches)
}

function relevanceScore(haystack: string, needleTokens: Set<string>, files: string[], targetFiles: string[]): number {
  let score = 0
  if (targetFiles.length > 0 && files.length > 0) {
    const targetDirs = new Set(targetFiles.map(f => f.replace(/\\/g, '/').split('/')[0]?.toLowerCase() || ''))
    const targetNorm = new Set(targetFiles.map(f => f.replace(/\\/g, '/').toLowerCase()))
    for (const f of files) {
      const nf = f.replace(/\\/g, '/').toLowerCase()
      if (targetNorm.has(nf)) score += 10
      else if (targetDirs.has(nf.split('/')[0] || '')) score += 3
    }
  }
  if (needleTokens.size > 0) {
    const lower = haystack.toLowerCase()
    for (const tok of needleTokens) {
      if (lower.includes(tok)) score += 1
    }
  }
  return score
}

/**
 * Build a strictly budgeted project memory & skills prompt snippet combining
 * `.agenthub/MEMORY.md`, `.agenthub/skills/*.md`, and cross-session lessons.
 * Returns `''` when no memory/skills/lessons exist for the project.
 */
export function buildProjectMemoryPromptBlock(opts: {
  projectDir?: string | null
  taskFiles?: string[]
  taskDescription?: string
  workspaceRoot?: string
  maxChars?: number
}): string {
  const dir = opts.projectDir?.trim()
  if (!dir) return ''
  const maxChars = Math.max(300, opts.maxChars ?? 2800)

  const memoryDoc = readProjectMemoryFile(dir)
  const skills = readProjectSkills(dir)
  const lessons = readProjectLessons(dir, opts.workspaceRoot)
  if (!memoryDoc && skills.length === 0 && lessons.length === 0) return ''

  const targetFiles = opts.taskFiles ?? []
  const needleTokens = extractTokens([opts.taskDescription || '', ...targetFiles].join(' '))

  const rankedSkills = [...skills].sort((a, b) =>
    relevanceScore(`${a.name} ${a.content}`, needleTokens, [], targetFiles)
    < relevanceScore(`${b.name} ${b.content}`, needleTokens, [], targetFiles) ? 1 : -1,
  )
  const rankedLessons = [...lessons]
    .reverse() // prefer recent lessons on tie
    .sort((a, b) =>
      relevanceScore(`${a.failureFingerprint} ${a.summary}`, needleTokens, a.files, targetFiles)
      < relevanceScore(`${b.failureFingerprint} ${b.summary}`, needleTokens, b.files, targetFiles) ? 1 : -1,
    )
    .slice(0, 6)

  const parts: string[] = []
  let used = 0
  const pushSection = (section: string) => {
    const remaining = maxChars - used
    if (remaining <= 40) return
    const trimmed = section.length > remaining ? `${section.slice(0, remaining - 15)}\n...[已按预算截断]` : section
    parts.push(trimmed)
    used += trimmed.length + 2
  }

  if (memoryDoc) {
    pushSection(`### 项目约定（.agenthub/MEMORY.md）\n${memoryDoc}`)
  }
  for (const s of rankedSkills) {
    pushSection(`### 项目技能（${s.relativePath}）\n${s.content}`)
  }
  if (rankedLessons.length > 0) {
    const lines = rankedLessons.map(l =>
      `- [${l.failureFingerprint}] ${l.summary}${l.files.length > 0 ? `（涉及：${l.files.slice(0, 4).join(', ')}）` : ''}`,
    )
    pushSection(`### 历史排坑经验（跨会话自动沉淀，避免重复踩坑）\n${lines.join('\n')}`)
  }

  return parts.join('\n\n').trim()
}
