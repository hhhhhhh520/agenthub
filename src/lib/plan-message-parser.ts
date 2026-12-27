export interface ParsedPlanTaskItem {
  index: number
  batch?: number
  title: string
  role: string
  isVerify: boolean
  hasBrowserSmoke: boolean
}

export interface ParsedPlanMessage {
  planId: string
  architectureProse: string
  proseSizeKb: string
  specIds: string[]
  tasks: ParsedPlanTaskItem[]
  batchCount: number
  businessTaskCount: number
  verifyTaskCount: number
  hasBrowserSmoke: boolean
  roles: string[]
}

const PLAN_ID_RE = /(?:^|\n)>?\s*计划编号[：:]\s*(plan-[a-z0-9]+)/i
const APPROVAL_HINT_RE = /\n*回复[「"']?确认执行[」"']?批准该计划[。.]?\s*/g
const PLAN_MARKER_LINE_RE = /\n*>?\s*计划编号[：:]\s*plan-[a-z0-9]+\s*$/i
const SPEC_ID_RE = /\bspec-(\d+)\b/gi

/** Clean an individual task line extracted from formatArchitectPlan, stripping machine-only directives. */
function cleanTaskTitle(raw: string): string {
  const cutPatterns = [
    /\n\s*修改文件[：:]/,
    /\n\s*产出字段[：:]/,
    /\[真实浏览器布局与控制台验收/,
    /VERIFY_TARGETS\s*:/,
    /VERIFY_RESULT\s*:/,
    /（产出文件：/,
    /\(产出文件：/,
  ]
  let cleaned = raw
  for (const re of cutPatterns) {
    const idx = cleaned.search(re)
    if (idx > 0) cleaned = cleaned.slice(0, idx)
  }
  cleaned = cleaned
    .replace(/^\[系统验证任务\]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length > 92) {
    return `${cleaned.slice(0, 91)}…`
  }
  return cleaned || '未命名任务'
}

function extractRoleAndBody(rawItem: string): { body: string; role: string } {
  // Strip trailing `修改文件：` / `产出字段：` metadata lines attached by formatArchitectPlan
  const withoutMeta = rawItem
    .replace(/\n\s*修改文件[：:][\s\S]*$/m, '')
    .replace(/\n\s*产出字段[：:][\s\S]*$/m, '')
    .trim()

  const arrowIdx = withoutMeta.lastIndexOf('→')
  if (arrowIdx !== -1) {
    const tail = withoutMeta.slice(arrowIdx + 1).trim()
    const roleMatch = tail.match(/^([^，,（(\n]+)/)
    if (roleMatch && roleMatch[1].trim().length <= 16) {
      return {
        body: withoutMeta.slice(0, arrowIdx).trim(),
        role: roleMatch[1].trim(),
      }
    }
  }
  return { body: withoutMeta, role: '工程师' }
}

function parseTaskChunks(taskSection: string): { tasks: ParsedPlanTaskItem[]; hasBrowserSmoke: boolean; batchCount: number } {
  const tasks: ParsedPlanTaskItem[] = []
  let hasBrowserSmoke = false
  let batchCount = 0

  // Format A: `formatArchitectPlan()` -> `**批次 N（可并行）：**` followed by `- <desc> → <role>`
  const batchSplitRe = /(?:^|\n)\*\*批次\s*(\d+)[^*\n]*\*\*\s*\n?/g
  const batchMatches = [...taskSection.matchAll(batchSplitRe)]

  if (batchMatches.length > 0) {
    let seq = 0
    for (let i = 0; i < batchMatches.length; i++) {
      const m = batchMatches[i]
      const batchNum = Number(m[1]) || i + 1
      batchCount = Math.max(batchCount, batchNum)
      const start = (m.index ?? 0) + m[0].length
      const end = i + 1 < batchMatches.length ? (batchMatches[i + 1].index ?? taskSection.length) : taskSection.length
      const block = taskSection.slice(start, end).trim()
      if (!block) continue

      // Split top-level task bullets inside a batch, ignoring `- [uuid]` sub-bullets inside verify prompts.
      const lines = block.split('\n')
      const rawItems: string[] = []
      let current: string[] = []
      for (const line of lines) {
        const isTopBullet = line.startsWith('- ') && !/^-\s+\[[0-9a-f-]{8,}\]/i.test(line)
        if (isTopBullet) {
          if (current.length > 0) rawItems.push(current.join('\n'))
          current = [line.slice(2)]
        } else if (current.length > 0) {
          current.push(line)
        }
      }
      if (current.length > 0) rawItems.push(current.join('\n'))

      for (const rawItem of rawItems) {
        const trimmed = rawItem.trim()
        if (!trimmed) continue
        seq++
        const { body, role } = extractRoleAndBody(trimmed)
        const isVerify = body.includes('[系统验证任务]') || trimmed.includes('VERIFY_RESULT')
        const chunkHasBrowserSmoke = /browser-smoke\.mjs|真实浏览器布局与控制台验收/.test(trimmed)
        if (chunkHasBrowserSmoke) hasBrowserSmoke = true

        tasks.push({
          index: seq,
          batch: batchNum,
          title: isVerify
            ? (chunkHasBrowserSmoke ? '系统跨栈验证（含双视口真实浏览器布局与控制台冒烟）' : '系统跨栈产出物验证')
            : cleanTaskTitle(body),
          role,
          isVerify,
          hasBrowserSmoke: chunkHasBrowserSmoke,
        })
      }
    }
    return { tasks, hasBrowserSmoke, batchCount }
  }

  // Format B: Numbered list `1. <desc> → <role>`
  const itemChunks = taskSection.split(/(?:^|\n)(?=\d+\.\s+)/).filter(c => /^\d+\.\s+/.test(c.trim()))
  for (const chunk of itemChunks) {
    const m = chunk.trim().match(/^(\d+)\.\s+([\s\S]+)$/)
    if (!m) continue
    const index = Number(m[1])
    const { body, role } = extractRoleAndBody(m[2].trim())
    const isVerify = body.includes('[系统验证任务]') || chunk.includes('VERIFY_RESULT')
    const chunkHasBrowserSmoke = /browser-smoke\.mjs|真实浏览器布局与控制台验收/.test(chunk)
    if (chunkHasBrowserSmoke) hasBrowserSmoke = true

    tasks.push({
      index,
      title: isVerify
        ? (chunkHasBrowserSmoke ? '系统跨栈验证（含双视口真实浏览器布局与控制台冒烟）' : '系统跨栈产出物验证')
        : cleanTaskTitle(body),
      role,
      isVerify,
      hasBrowserSmoke: chunkHasBrowserSmoke,
    })
  }
  return { tasks, hasBrowserSmoke, batchCount }
}

/**
 * Pure display-layer parser for Architect plan messages produced by `formatPlanMessage()`.
 * Never mutates stored `Message.rawContent`; returns `null` for ordinary chat messages.
 */
export function parseArchitectPlanMessage(rawContent: string): ParsedPlanMessage | null {
  if (!rawContent || rawContent.length < 40) return null
  const idMatch = rawContent.match(PLAN_ID_RE)
  if (!idMatch) return null

  const planId = idMatch[1]
  const bodyWithoutFooter = rawContent
    .replace(PLAN_MARKER_LINE_RE, '')
    .replace(APPROVAL_HINT_RE, '')
    .trim()

  let architectureProse = ''
  let taskSection = ''

  // Primary marker emitted by `handleArchitectPlan` (`formatArchitectPlan` starts with `## 架构师方案`)
  const archHeadingIdx = bodyWithoutFooter.lastIndexOf('## 架构师方案')
  if (archHeadingIdx !== -1) {
    architectureProse = bodyWithoutFooter.slice(0, archHeadingIdx).replace(/\n*---\s*$/g, '').trim()
    taskSection = bodyWithoutFooter.slice(archHeadingIdx).trim()
  } else {
    const sepIdx = bodyWithoutFooter.lastIndexOf('\n---\n')
    if (sepIdx !== -1) {
      const before = bodyWithoutFooter.slice(0, sepIdx).trim()
      const after = bodyWithoutFooter.slice(sepIdx + 5).trim()
      if (/(?:^\s*(?:\*\*.*?\*\*\s*\n+)?(?:1\.|-\s|\d+\.\s))|\*\*批次\s*\d+/m.test(after)) {
        architectureProse = before
        taskSection = after
      } else {
        architectureProse = bodyWithoutFooter
      }
    } else {
      const firstListIdx = bodyWithoutFooter.search(/(?:^|\n)(?:1\.\s+|\*\*批次\s*1)/)
      if (firstListIdx > 0) {
        architectureProse = bodyWithoutFooter.slice(0, firstListIdx).trim()
        taskSection = bodyWithoutFooter.slice(firstListIdx).trim()
      } else {
        taskSection = bodyWithoutFooter
      }
    }
  }

  // Strip trailing empty placeholder sections from architecture prose
  architectureProse = architectureProse
    .replace(/\n*#+\s*第二部分[：:]\s*可执行任务计划[^\n]*\n*$/g, '')
    .replace(/\n*---\s*$/g, '')
    .trim()

  const { tasks, hasBrowserSmoke, batchCount } = parseTaskChunks(taskSection)

  const specNumSet = new Set<number>()
  for (const match of rawContent.matchAll(SPEC_ID_RE)) {
    const num = Number(match[1])
    if (Number.isFinite(num) && num > 0) specNumSet.add(num)
  }
  const specIds = [...specNumSet].sort((a, b) => a - b).map(n => `spec-${n}`)

  const roles = [...new Set(tasks.map(t => t.role).filter(Boolean))]
  const verifyTaskCount = tasks.filter(t => t.isVerify).length
  const businessTaskCount = tasks.length - verifyTaskCount
  const proseBytes = new TextEncoder().encode(architectureProse || bodyWithoutFooter).length
  const proseSizeKb = `${Math.max(0.1, proseBytes / 1024).toFixed(1)} KB`

  return {
    planId,
    architectureProse,
    proseSizeKb,
    specIds,
    tasks,
    batchCount,
    businessTaskCount,
    verifyTaskCount,
    hasBrowserSmoke,
    roles,
  }
}
