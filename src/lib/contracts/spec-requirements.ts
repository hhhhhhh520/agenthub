/**
 * Automatic requirement derivation from Markdown project specs (Phase 2.10 P0).
 *
 * Pure L0 contract module (zero DB / filesystem / subprocess dependencies).
 * Extracts functional requirement items from spec `###` headings (or numbered
 * `##` headings when no `###` subheadings exist), ignoring fenced code blocks
 * and non-functional meta sections (goals, tech stack, acceptance commands,
 * sample queries, delivery rules).
 */
import type { PlanRequirement } from './plan-schema'

export interface DerivedSpecRequirement extends PlanRequirement {
  /** Raw heading title without Markdown `#` markers. */
  heading: string
  /** Parent `##` heading title, if nested under one. */
  section?: string
  /** How this requirement was derived from the spec. */
  source: 'h3' | 'numbered_h2'
}

const MAX_DERIVED_SPEC_REQUIREMENTS = 25

/**
 * Meta headings that describe context, tech stack, sample queries, or delivery
 * constraints rather than discrete feature requirements.
 */
const META_SECTION_RE = /^(?:目标|项目目标|背景|项目背景|概述|简介|说明|非目标|不做|技术栈|技术选型|环境要求|验收命令|验收标准|验收清单|联合验收|跨包联合验收|全栈联合验收|系统验收|系统验证|整体验收|只读验收|只读验证|示例验收问句|验收问句|验收示例|交付要求|交付标准|约束|限制|注意事项|参考|参考资料|附录|overview|introduction|goal|goals|objective|objectives|background|context|non-?goals?|out\s+of\s+scope|tech\s*stack|stack|environment|constraints?|acceptance\s*commands?|acceptance\s*criteria|system\s+verification|integration\s+verification|cross-package\s+verification|sample\s+queries|example\s+queries|delivery(?:\s+requirements?)?|deliverables?|notes?|references?|appendix)$/i

const NUMBERED_PREFIX_RE = /^(?:(?:第\s*)?\d+(?:\.\d+)*\s*[.、)）:：-]\s*|[一二三四五六七八九十]+\s*[、.）)]\s*)/
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/
const H2_RE = /^\s*##(?!#)\s+(.+?)\s*#*\s*$/
const H3_RE = /^\s*###(?!#)\s+(.+?)\s*#*\s*$/

function stripHeadingNumbering(title: string): string {
  return title.trim().replace(NUMBERED_PREFIX_RE, '').trim()
}

function isMetaHeading(title: string): boolean {
  const cleaned = stripHeadingNumbering(title).replace(/[（(][^）)]*[）)]\s*$/, '').trim()
  if (!cleaned) return true
  return META_SECTION_RE.test(cleaned)
}

function inferRequirementKind(title: string): PlanRequirement['kind'] {
  const text = title.toLowerCase()
  if (/(?:测试|单测|集成测试|端到端|e2e|qa|pytest|vitest|\btest(?:s|ing)?\b)/i.test(text)) return 'test'
  if (/(?:前端|界面|页面|组件|视图|样式|交互|响应式|frontend|client|\bui\b|\bux\b|react|vue|svelte|web)/i.test(text)) return 'frontend'
  if (/(?:样例数据|测试数据|种子数据|数据层|数据库|数据模型|schema|database|sqlite|seed|migration|\bdata\b)/i.test(text)) return 'data'
  if (/(?:\bapi\b|接口|路由|查询|对比|推荐|sse|websocket|graphql|endpoint|rest)/i.test(text)) return 'api'
  if (/(?:后端|服务端|引擎|规则引擎|认证|鉴权|权限|backend|server|service|auth)/i.test(text)) return 'backend'
  if (/(?:文档|readme|手册|docs?|documentation)/i.test(text)) return 'docs'
  return 'general'
}

/**
 * Strip fenced code blocks line-by-line (supporting ``` and ~~~ fences of length >= 3)
 * so Markdown headings inside code samples never become fake requirements.
 */
function stripFencedCodeBlocks(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const kept: string[] = []
  let activeChar: '`' | '~' | null = null
  let activeLen = 0

  for (const line of lines) {
    if (!activeChar) {
      const open = FENCE_OPEN_RE.exec(line)
      if (open) {
        activeChar = open[1][0] as '`' | '~'
        activeLen = open[1].length
        continue
      }
      kept.push(line)
    } else {
      const trimmed = line.trim()
      if (trimmed.length >= activeLen && [...trimmed].every(c => c === activeChar)) {
        activeChar = null
        activeLen = 0
      }
    }
  }
  return kept
}

/**
 * Derive deterministic `spec-1..spec-N` requirements from a Markdown spec.
 *
 * Strategy:
 * 1. Primary: collect functional `###` subheadings (skipping those inside meta
 *    `##` sections such as 目标 / 技术栈 / 验收命令 / 交付要求).
 * 2. Fallback: when no functional `###` headings exist, collect numbered `##`
 *    headings (e.g. `## 1. 数据层`) while still skipping meta headings.
 */
export function deriveSpecRequirements(specText?: string | null): DerivedSpecRequirement[] {
  if (!specText || !specText.trim()) return []
  const lines = stripFencedCodeBlocks(specText)

  const h3Candidates: Array<{ heading: string; summary: string; section?: string }> = []
  const numberedH2Candidates: Array<{ heading: string; summary: string }> = []

  let currentH2: string | undefined
  let currentH2IsMeta = false

  for (const line of lines) {
    const h2 = H2_RE.exec(line)
    if (h2) {
      currentH2 = h2[1].trim()
      currentH2IsMeta = isMetaHeading(currentH2)
      if (!currentH2IsMeta && NUMBERED_PREFIX_RE.test(currentH2)) {
        const summary = stripHeadingNumbering(currentH2)
        if (summary) numberedH2Candidates.push({ heading: currentH2, summary })
      }
      continue
    }

    const h3 = H3_RE.exec(line)
    if (h3) {
      const heading = h3[1].trim()
      if (currentH2IsMeta || isMetaHeading(heading)) continue
      const summary = stripHeadingNumbering(heading) || heading
      h3Candidates.push({ heading, summary, section: currentH2 })
    }
  }

  const chosen = h3Candidates.length > 0
    ? h3Candidates.slice(0, MAX_DERIVED_SPEC_REQUIREMENTS).map((c, idx): DerivedSpecRequirement => ({
        id: `spec-${idx + 1}`,
        summary: c.summary,
        kind: inferRequirementKind(c.summary),
        heading: c.heading,
        ...(c.section ? { section: c.section } : {}),
        source: 'h3',
      }))
    : numberedH2Candidates.slice(0, MAX_DERIVED_SPEC_REQUIREMENTS).map((c, idx): DerivedSpecRequirement => ({
        id: `spec-${idx + 1}`,
        summary: c.summary,
        kind: inferRequirementKind(c.summary),
        heading: c.heading,
        source: 'numbered_h2',
      }))

  return chosen
}

/**
 * Format derived spec requirements for injection into architect plan & repair prompts.
 */
export function formatDerivedSpecRequirementsPrompt(requirements: DerivedSpecRequirement[]): string {
  if (requirements.length === 0) return ''
  const lines = requirements.map(r => `- ${r.id}：${r.summary}（kind=${r.kind || 'general'}）`)
  return [
    '',
    '以下需求条目由规格文件小节自动派生（硬约束）：plan.json 中每个条目都必须至少被一个任务的 requirementIds 显式引用，不得遗漏或自行改名，否则编译器直接报 UNCOVERED_REQUIREMENT：',
    ...lines,
  ].join('\n')
}

/**
 * Merge auto-derived spec requirements with architect-declared requirements and
 * validate that every requirement ID is covered by at least one task.
 */
export function mergeAndValidateSpecRequirements(
  rawRequirements: PlanRequirement[],
  derivedRequirements: DerivedSpecRequirement[],
  coveredReqIds: Set<string>,
): {
  requirements: PlanRequirement[]
  errors: Array<{ code: 'UNCOVERED_REQUIREMENT'; message: string }>
} {
  const merged: PlanRequirement[] = []
  const seen = new Set<string>()
  const derivedIds = new Set<string>()

  for (const d of derivedRequirements) {
    derivedIds.add(d.id)
    if (!seen.has(d.id)) {
      seen.add(d.id)
      merged.push({ id: d.id, summary: d.summary, kind: d.kind })
    }
  }
  for (const r of rawRequirements) {
    if (!r || typeof r.id !== 'string' || !r.id.trim()) continue
    const id = r.id.trim()
    if (!seen.has(id)) {
      seen.add(id)
      merged.push({ ...r, id })
    }
  }

  const errors: Array<{ code: 'UNCOVERED_REQUIREMENT'; message: string }> = []
  for (const req of merged) {
    if (!coveredReqIds.has(req.id)) {
      const prefix = derivedIds.has(req.id) ? '规格自动派生需求' : '需求项'
      errors.push({
        code: 'UNCOVERED_REQUIREMENT',
        message: `${prefix}「${req.id}」（${req.summary}）未被任何任务的 requirementIds 覆盖`,
      })
    }
  }

  return { requirements: merged, errors }
}
