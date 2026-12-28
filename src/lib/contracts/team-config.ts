/**
 * Repo-shareable team configuration bundle (pure L0 contract, zero DB/subprocess).
 *
 * Exports and validates shareable role templates + `.agenthub/MEMORY.md` +
 * `.agenthub/skills/*.md` into `<projectDir>/.agenthub/team-config.json`.
 *
 * Security invariant:
 * - Strictly whitelists non-secret role metadata on export & import; `apiKey`,
 *   `baseUrl`, DB `id`, `status`, and `cliSessionId` are structurally stripped.
 * - Rejects symlinks and unsafe filenames when reading or writing `.agenthub/`.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  MAX_MEMORY_FILE_BYTES,
  readProjectMemoryFile,
  readProjectSkills,
  saveProjectMemoryFile,
} from './project-memory'

export interface TeamAgentTemplate {
  name: string
  expertise: string
  systemPrompt: string
  platform: 'claude-code' | 'opencode' | 'codex'
  model?: string
  accentColor?: string
  capabilities: string[]
  tools: string[]
}

export interface TeamSkillTemplate {
  name: string
  content: string
}

export interface TeamConfigBundle {
  version: 1
  exportedAt: string
  name?: string
  agents: TeamAgentTemplate[]
  memoryMarkdown?: string
  skills: TeamSkillTemplate[]
}

export const TEAM_CONFIG_REL_PATH = '.agenthub/team-config.json'
const ALLOWED_PLATFORMS = new Set(['claude-code', 'opencode', 'codex'])
// Support Unicode (e.g. Chinese) skill filenames while forbidding path separators and traversal.
const SAFE_SKILL_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._\- ]{0,63}$/u

function isSafeSkillName(name: string): boolean {
  if (!SAFE_SKILL_NAME_RE.test(name)) return false
  if (name === '.' || name === '..' || name.includes('..') || name.includes('/') || name.includes('\\')) return false
  return true
}
const MAX_AGENTS = 30
const MAX_SKILLS = 10
const MAX_SKILL_BYTES = 8 * 1024
const MAX_SYSTEM_PROMPT_CHARS = 16_000
const MAX_BUNDLE_BYTES = 256 * 1024

function parseStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
      }
    } catch {
      return []
    }
  }
  return []
}

function normalizePlatform(raw: unknown): TeamAgentTemplate['platform'] {
  if (typeof raw === 'string' && ALLOWED_PLATFORMS.has(raw)) {
    return raw as TeamAgentTemplate['platform']
  }
  return 'claude-code'
}

/** Whitelist-copy a DB/API agent row, structurally stripping `apiKey`/`baseUrl`/IDs. */
export function sanitizeAgentForTeamExport(raw: {
  name: string
  expertise?: string | null
  systemPrompt?: string | null
  platform?: string | null
  model?: string | null
  accentColor?: string | null
  capabilities?: unknown
  tools?: unknown
  apiKey?: unknown
  baseUrl?: unknown
  id?: unknown
}): TeamAgentTemplate {
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined
  const accentColor = typeof raw.accentColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(raw.accentColor.trim())
    ? raw.accentColor.trim()
    : undefined
  return {
    name: raw.name.trim(),
    expertise: (raw.expertise || '').trim(),
    systemPrompt: (raw.systemPrompt || '').trim(),
    platform: normalizePlatform(raw.platform),
    ...(model ? { model } : {}),
    ...(accentColor ? { accentColor } : {}),
    capabilities: parseStringArray(raw.capabilities),
    tools: parseStringArray(raw.tools),
  }
}

export function buildTeamConfigBundle(params: {
  agents: Array<Parameters<typeof sanitizeAgentForTeamExport>[0]>
  projectDir?: string | null
  name?: string
}): TeamConfigBundle {
  const seen = new Set<string>()
  const agents: TeamAgentTemplate[] = []
  for (const raw of params.agents) {
    const clean = sanitizeAgentForTeamExport(raw)
    if (!clean.name || seen.has(clean.name)) continue
    seen.add(clean.name)
    agents.push(clean)
    if (agents.length >= MAX_AGENTS) break
  }

  const memoryMarkdown = params.projectDir ? (readProjectMemoryFile(params.projectDir) || undefined) : undefined
  const skills: TeamSkillTemplate[] = params.projectDir
    ? readProjectSkills(params.projectDir)
        .filter(s => isSafeSkillName(s.name))
        .slice(0, MAX_SKILLS)
        .map(s => ({ name: s.name, content: s.content }))
    : []

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(params.name?.trim() ? { name: params.name.trim() } : {}),
    agents,
    ...(memoryMarkdown ? { memoryMarkdown } : {}),
    skills,
  }
}

/** Validate and normalize an untrusted team-config JSON payload. */
export function parseTeamConfigBundle(
  raw: unknown,
): { ok: true; bundle: TeamConfigBundle } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '团队配置必须是 JSON 对象' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.version !== undefined && obj.version !== 1) {
    return { ok: false, error: `不支持的团队配置版本：${String(obj.version)}` }
  }
  if (!Array.isArray(obj.agents)) {
    return { ok: false, error: '团队配置缺少 agents 数组' }
  }
  if (obj.agents.length > MAX_AGENTS) {
    return { ok: false, error: `单次最多导入 ${MAX_AGENTS} 个角色模板` }
  }

  const seenNames = new Set<string>()
  const agents: TeamAgentTemplate[] = []
  for (const item of obj.agents) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'agents 中存在非法条目' }
    }
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!name || name.length > 80) {
      return { ok: false, error: '每个角色模板必须有 1–80 字符的 name' }
    }
    if (name === 'Orchestrator') {
      continue
    }
    if (seenNames.has(name)) {
      return { ok: false, error: `角色名称重复：${name}` }
    }
    const systemPrompt = typeof rec.systemPrompt === 'string' ? rec.systemPrompt.trim() : ''
    if (systemPrompt.length > MAX_SYSTEM_PROMPT_CHARS) {
      return { ok: false, error: `角色「${name}」systemPrompt 超过 ${MAX_SYSTEM_PROMPT_CHARS} 字符上限` }
    }
    seenNames.add(name)
    agents.push(
      sanitizeAgentForTeamExport({
        name,
        expertise: typeof rec.expertise === 'string' ? rec.expertise : '',
        systemPrompt,
        platform: typeof rec.platform === 'string' ? rec.platform : 'claude-code',
        model: typeof rec.model === 'string' ? rec.model : undefined,
        accentColor: typeof rec.accentColor === 'string' ? rec.accentColor : undefined,
        capabilities: rec.capabilities,
        tools: rec.tools,
      }),
    )
  }

  let memoryMarkdown: string | undefined
  if (typeof obj.memoryMarkdown === 'string' && obj.memoryMarkdown.trim()) {
    const cleaned = obj.memoryMarkdown.replace(/\r\n/g, '\n').trim()
    if (Buffer.byteLength(cleaned, 'utf8') > MAX_MEMORY_FILE_BYTES) {
      return { ok: false, error: `memoryMarkdown 超过 ${MAX_MEMORY_FILE_BYTES} 字节上限` }
    }
    memoryMarkdown = cleaned
  }

  const skills: TeamSkillTemplate[] = []
  if (obj.skills !== undefined) {
    if (!Array.isArray(obj.skills)) {
      return { ok: false, error: 'skills 必须是数组' }
    }
    if (obj.skills.length > MAX_SKILLS) {
      return { ok: false, error: `单次最多同步 ${MAX_SKILLS} 个技能文档` }
    }
    const seenSkills = new Set<string>()
    for (const s of obj.skills) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        return { ok: false, error: 'skills 中存在非法条目' }
      }
      const rec = s as Record<string, unknown>
      const sName = typeof rec.name === 'string' ? rec.name.trim() : ''
      const sContent = typeof rec.content === 'string' ? rec.content.replace(/\r\n/g, '\n').trim() : ''
      if (!isSafeSkillName(sName)) {
        return { ok: false, error: `技能文件名不合法：${sName || '(空)'}` }
      }
      if (!sContent) continue
      if (Buffer.byteLength(sContent, 'utf8') > MAX_SKILL_BYTES) {
        return { ok: false, error: `技能「${sName}」超过 ${MAX_SKILL_BYTES} 字节上限` }
      }
      if (seenSkills.has(sName.toLowerCase())) continue
      seenSkills.add(sName.toLowerCase())
      skills.push({ name: sName, content: sContent })
    }
  }

  return {
    ok: true,
    bundle: {
      version: 1,
      exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
      ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim().slice(0, 100) } : {}),
      agents,
      ...(memoryMarkdown ? { memoryMarkdown } : {}),
      skills,
    },
  }
}

function assertNonSymlinkPath(target: string, label: string): void {
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error(`拒绝访问符号链接：${label}`)
  }
}

export function readTeamConfigFromProject(
  projectDir: string,
): { ok: true; exists: boolean; bundle?: TeamConfigBundle } | { ok: false; error: string } {
  const dir = projectDir.trim()
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, error: '项目目录不存在或不可访问' }
  }
  const agenthubDir = join(dir, '.agenthub')
  const configPath = join(agenthubDir, 'team-config.json')
  try {
    assertNonSymlinkPath(agenthubDir, '.agenthub')
    assertNonSymlinkPath(configPath, TEAM_CONFIG_REL_PATH)
    if (!existsSync(configPath)) return { ok: true, exists: false }
    const st = statSync(configPath)
    if (!st.isFile() || st.size > MAX_BUNDLE_BYTES) {
      return { ok: false, error: `${TEAM_CONFIG_REL_PATH} 无效或超过 ${MAX_BUNDLE_BYTES} 字节上限` }
    }
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    const validated = parseTeamConfigBundle(parsed)
    if (!validated.ok) return validated
    return { ok: true, exists: true, bundle: validated.bundle }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function writeTeamConfigToProject(
  projectDir: string,
  bundle: TeamConfigBundle,
): { ok: true; path: string } | { ok: false; error: string } {
  const dir = projectDir.trim()
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, error: '项目目录不存在或不可访问' }
  }
  const agenthubDir = join(dir, '.agenthub')
  const configPath = join(agenthubDir, 'team-config.json')
  try {
    assertNonSymlinkPath(agenthubDir, '.agenthub')
    assertNonSymlinkPath(configPath, TEAM_CONFIG_REL_PATH)
    const json = JSON.stringify(bundle, null, 2) + '\n'
    if (Buffer.byteLength(json, 'utf8') > MAX_BUNDLE_BYTES) {
      return { ok: false, error: `团队配置体积超过 ${MAX_BUNDLE_BYTES} 字节上限` }
    }
    mkdirSync(agenthubDir, { recursive: true })
    writeFileSync(configPath, json, 'utf8')
    return { ok: true, path: configPath }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function writeTeamSkillsAndMemoryToProject(
  projectDir: string,
  bundle: Pick<TeamConfigBundle, 'memoryMarkdown' | 'skills'>,
): { ok: true; writtenSkills: string[]; memoryUpdated: boolean } | { ok: false; error: string } {
  const dir = projectDir.trim()
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, error: '项目目录不存在或不可访问' }
  }
  let memoryUpdated = false
  if (bundle.memoryMarkdown !== undefined && bundle.memoryMarkdown.trim()) {
    const saved = saveProjectMemoryFile(dir, bundle.memoryMarkdown)
    if (!saved.ok) return saved
    memoryUpdated = true
  }

  const writtenSkills: string[] = []
  if (bundle.skills.length > 0) {
    const agenthubDir = join(dir, '.agenthub')
    const skillsDir = join(agenthubDir, 'skills')
    try {
      assertNonSymlinkPath(agenthubDir, '.agenthub')
      assertNonSymlinkPath(skillsDir, '.agenthub/skills')
      mkdirSync(skillsDir, { recursive: true })
      for (const skill of bundle.skills) {
        if (!SAFE_SKILL_NAME_RE.test(skill.name)) {
          return { ok: false, error: `技能文件名不合法：${skill.name}` }
        }
        const target = join(skillsDir, `${skill.name}.md`)
        assertNonSymlinkPath(target, `.agenthub/skills/${skill.name}.md`)
        writeFileSync(target, skill.content.trim() + '\n', 'utf8')
        writtenSkills.push(skill.name)
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
  return { ok: true, writtenSkills, memoryUpdated }
}
