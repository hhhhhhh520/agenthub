/**
 * Architect plan prompt templates and structured `plan.json` output extraction.
 * Separated from `plan-compiler.ts` so prompt wording and pure static compilation
 * evolve independently.
 */
import { parseJSON } from '@/lib/contracts/json-extract'
import {
  resolveAgentAllowedTools,
  isReadOnlyAgent,
  type AgentCapabilityInput,
} from '@/lib/contracts/agent-capabilities'
import type { RawArchitectPlan } from '@/lib/contracts/plan-schema'
import {
  deriveSpecRequirements,
  formatDerivedSpecRequirementsPrompt,
} from '@/lib/contracts/spec-requirements'

/** Spec prompt truncation limit (Phase 2.10 P0: lifted from 8k/12k to 32k). */
export const MAX_SPEC_PROMPT_CHARS = 32_000
/** Repair prompt context limits. */
export const MAX_ARCHITECTURE_PROMPT_CHARS = 32_000

function buildSpecSection(
  specText: string | undefined,
  specPath: string | undefined,
  limit: number,
  heading: string,
): string {
  if (!specText) return ''
  const truncated = specText.length > limit
  const shown = specText.slice(0, limit)
  const pathLabel = specPath?.trim() || 'EVAL_SPEC.md'
  const truncationNote = truncated
    ? `\n\n[规格文件超过 ${limit} 字符已截断。完整规格位于工作区文件：${pathLabel} —— 请直接用 Read 工具读取该文件，补齐未展示的要求，不得遗漏任何规格条目。]`
    : ''
  return `\n\n${heading}\n<spec>\n${shown}${truncationNote}\n</spec>`
}

interface FenceBlock {
  /** Offset of the opening fence line (inclusive). */
  start: number
  /** Offset where the block body begins (inclusive). */
  innerStart: number
  /** Offset where the closing fence line begins (exclusive end of block body). */
  innerEnd: number
  /** Offset just past the closing fence line (exclusive, includes trailing newline when present). */
  end: number
  /** Number of opening backticks (>= 3). */
  fenceLen: number
  /** Normalized lowercase fence language tag (first token of info string; empty for bare fence). */
  lang: string
  inner: string
}

// CommonMark backtick fences: 3+ backticks, optional info string (without backticks).
const FENCE_ANY_OPEN_LINE_RE = /^\s*(`{3,})([^`]*)$/
const FENCE_JSON_OPEN_LINE_RE = /^\s*`{3,}(?:json|JSON)?(?:\s+[^`]*)?$/
const FENCE_CLOSE_LINE_RE = /^\s*(`{3,})\s*$/

/**
 * Scan all standalone CommonMark backtick fence blocks across every language tag
 * (supporting 4+ backtick fences and parameterized info strings like ```ts title="a.ts").
 */
function scanLineFences(rawOutput: string): FenceBlock[] {
  const blocks: FenceBlock[] = []
  let openStart = -1
  let innerStart = -1
  let openFenceLen = 0
  let openLang = ''
  let offset = 0
  for (const rawLine of rawOutput.split('\n')) {
    const content = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const lineEnd = offset + rawLine.length
    if (openStart < 0) {
      const openMatch = FENCE_ANY_OPEN_LINE_RE.exec(content)
      if (openMatch) {
        openStart = offset
        openFenceLen = openMatch[1].length
        const info = (openMatch[2] || '').trim()
        openLang = (info.split(/\s+/)[0] || '').toLowerCase()
        innerStart = Math.min(rawOutput.length, lineEnd + 1)
      }
    } else {
      const closeMatch = FENCE_CLOSE_LINE_RE.exec(content)
      if (closeMatch && closeMatch[1].length >= openFenceLen) {
        const end = Math.min(rawOutput.length, lineEnd + 1)
        blocks.push({
          start: openStart,
          innerStart,
          innerEnd: offset,
          end,
          fenceLen: openFenceLen,
          lang: openLang,
          inner: rawOutput.slice(innerStart, offset).trim(),
        })
        openStart = -1
        innerStart = -1
        openFenceLen = 0
        openLang = ''
      }
    }
    offset = lineEnd + 1
  }
  return blocks
}

/**
 * Verify `value` is an architect plan object (not an API example like `{"tasks": [{"title": "buy milk"}]}`).
 */
function isPlanObject(value: unknown): value is RawArchitectPlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (!Array.isArray(rec.tasks)) return false
  const hasTopLevelPlanHint =
    typeof rec.techStack === 'string'
    || typeof rec.tech_stack === 'string'
    || Array.isArray(rec.requirements)
  if (rec.tasks.length === 0) return hasTopLevelPlanHint
  const looksLikePlanTask = rec.tasks.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const t = item as Record<string, unknown>
    return typeof t.assignedAgent === 'string'
      || Array.isArray(t.declared_files)
      || Array.isArray(t.declaredFiles)
      || Array.isArray(t.acceptance_commands)
      || Array.isArray(t.acceptanceCommands)
      || Array.isArray(t.requirementIds)
      || Array.isArray(t.requirement_ids)
      || (typeof t.description === 'string' && ('dependencies' in t || 'id' in t))
  })
  return looksLikePlanTask
}

/**
 * Remove trailing/embedded plan.json fences (including malformed JSON blocks) and
 * `<plan_json>` tags so fallback architecture prose never pollutes `architecture.md`
 * with broken plan JSON.
 */
export function stripBrokenJsonFences(rawOutput: string): string {
  if (!rawOutput || !rawOutput.trim()) return ''
  let text = rawOutput.replace(/<plan_json>[\s\S]*?(?:<\/plan_json>|$)/gi, '')
  const fences = scanLineFences(text)
  const ranges: Array<{ start: number; end: number }> = []
  for (const f of fences) {
    if ((f.lang === 'json' || f.lang === '') && /"tasks"\s*:/.test(f.inner)) {
      ranges.push({ start: f.start, end: f.end })
    }
  }
  for (let i = ranges.length - 1; i >= 0; i--) {
    text = text.slice(0, ranges[i].start) + text.slice(ranges[i].end)
  }
  // Also strip an unclosed trailing ```json fence containing "tasks"
  const unclosedIdx = text.search(/^\s*`{3,}(?:json|JSON)?(?:\s+[^`]*)?\r?\n[\s\S]*"tasks"\s*:/m)
  if (unclosedIdx >= 0) {
    text = text.slice(0, unclosedIdx)
  }
  return text.trim()
}

function tryParseStrictJsonPlan(text: string): RawArchitectPlan | null {
  if (!text.includes('"tasks"')) return null
  try {
    const parsed = JSON.parse(text) as unknown
    if (isPlanObject(parsed)) return parsed
  } catch {
    // Caller decides whether to try lenient extraction or embedded fallback.
  }
  return null
}

function tryParsePlanText(text: string, parseJsonFn: <T>(text: string, requiredKeys?: string[]) => T): RawArchitectPlan | null {
  const strict = tryParseStrictJsonPlan(text)
  if (strict) return strict
  if (!text.includes('"tasks"')) return null
  try {
    const parsed = parseJsonFn<RawArchitectPlan>(text, ['tasks'])
    if (isPlanObject(parsed)) return parsed
  } catch {
    // Not a valid plan block.
  }
  return null
}

function findJsonObjectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * Locate the embedded JSON object chosen by the generic parser so the fallback
 * path can remove exactly that object (plus an immediately adjacent fence) and
 * keep the architecture prose intact.
 */
function findEmbeddedPlan(
  rawOutput: string,
  parseJsonFn: <T>(text: string, requiredKeys?: string[]) => T,
): { start: number; end: number; value: RawArchitectPlan } | null {
  const candidates: number[] = []
  for (let i = rawOutput.indexOf('{'); i !== -1; i = rawOutput.indexOf('{', i + 1)) candidates.push(i)
  for (let i = candidates.length - 1; i >= 0; i--) {
    const start = candidates[i]
    const end = findJsonObjectEnd(rawOutput, start)
    if (end < 0) continue
    const parsed = tryParsePlanText(rawOutput.slice(start, end), parseJsonFn)
    if (parsed) return { start, end, value: parsed }
  }
  return null
}

function removeSpanWithAdjacentFence(rawOutput: string, start: number, end: number, blocks: FenceBlock[]): string {
  // Only remove an enclosing fence when it wraps exclusively this JSON object;
  // an unclosed earlier ```json that accidentally spans prose + plan must not
  // delete the intervening prose.
  const containing = blocks.find(
    b => b.start <= start
      && b.end >= end
      && rawOutput.slice(b.innerStart, start).trim() === ''
      && rawOutput.slice(end, b.innerEnd).trim() === '',
  )
  if (containing) {
    return (rawOutput.slice(0, containing.start) + rawOutput.slice(containing.end)).trim()
  }
  let cutStart = start
  let cutEnd = end
  const lineStart = rawOutput.lastIndexOf('\n', start - 1) + 1
  const beforeOnLine = rawOutput.slice(lineStart, start).trim()
  if (beforeOnLine === '' && lineStart > 0) {
    const prevLineStart = rawOutput.lastIndexOf('\n', lineStart - 2) + 1
    const prevLine = rawOutput.slice(prevLineStart, lineStart - 1).trim()
    if (FENCE_JSON_OPEN_LINE_RE.test(prevLine)) cutStart = prevLineStart
  }
  const lineEndIdx = rawOutput.indexOf('\n', end)
  const lineEnd = lineEndIdx === -1 ? rawOutput.length : lineEndIdx
  const afterOnLine = rawOutput.slice(end, lineEnd).trim()
  const nextLineStart = lineEndIdx === -1 ? rawOutput.length : lineEndIdx + 1
  if (afterOnLine === '' && nextLineStart < rawOutput.length) {
    const nextLineEndIdx = rawOutput.indexOf('\n', nextLineStart)
    const nextLineEnd = nextLineEndIdx === -1 ? rawOutput.length : nextLineEndIdx
    const nextLine = rawOutput.slice(nextLineStart, nextLineEnd).trim()
    if (FENCE_CLOSE_LINE_RE.test(nextLine)) cutEnd = nextLineEndIdx === -1 ? rawOutput.length : nextLineEndIdx + 1
  }
  return (rawOutput.slice(0, cutStart) + rawOutput.slice(cutEnd)).trim()
}

/**
 * Extract `architecture.md` prose + structured `plan.json` from an architect's reply.
 * Supports `<plan_json>...</plan_json>`, standalone ```json fenced blocks containing
 * `"tasks"`, or raw JSON objects containing `"tasks"`.
 */
export function parseArchitectPlanOutput(
  rawOutput: string,
  parseJsonFn: <T>(text: string, requiredKeys?: string[]) => T = parseJSON,
): {
  architectureMd: string
  rawPlan: RawArchitectPlan
} {
  if (!rawOutput || !rawOutput.trim()) {
    throw new Error('架构师返回内容为空，未包含 plan.json')
  }

  // 1. Explicit <plan_json>...</plan_json> tag — prefer the LAST block so
  // illustrative examples in prose never shadow the final authoritative plan.
  const tagRe = /<plan_json>\s*([\s\S]*?)\s*<\/plan_json>/gi
  let lastTagMatch: RegExpExecArray | null = null
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(rawOutput)) !== null) {
    lastTagMatch = m
  }
  if (lastTagMatch) {
    const rawPlan = parseJsonFn<RawArchitectPlan>(lastTagMatch[1], ['tasks'])
    const architectureMd = (
      rawOutput.slice(0, lastTagMatch.index)
      + rawOutput.slice(lastTagMatch.index + lastTagMatch[0].length)
    ).trim()
    return { architectureMd, rawPlan }
  }

  // 2. Scan standalone fence blocks from last to first so trailing plan.json wins
  // over API examples in the architecture prose. Only bare / json fences whose
  // entire body parses strictly as JSON qualify here; unclosed or mixed blocks
  // fall through to step 3 so prose is never swallowed.
  const fences = scanLineFences(rawOutput)
  for (let i = fences.length - 1; i >= 0; i--) {
    const f = fences[i]
    if (f.lang !== '' && f.lang !== 'json') continue
    const parsed = tryParseStrictJsonPlan(f.inner)
    if (!parsed) continue
    const architectureMd = (rawOutput.slice(0, f.start) + rawOutput.slice(f.end)).trim()
    return { architectureMd, rawPlan: parsed }
  }

  // 3. Fallback to general parseJSON (handles raw JSON replies or unclosed
  // earlier fences): remove only the extracted plan object (and adjacent fence)
  // so architecture prose survives intact.
  const embedded = findEmbeddedPlan(rawOutput, parseJsonFn)
  if (embedded) {
    return {
      architectureMd: removeSpanWithAdjacentFence(rawOutput, embedded.start, embedded.end, fences),
      rawPlan: embedded.value,
    }
  }
  const rawPlan = parseJsonFn<RawArchitectPlan>(rawOutput, ['tasks'])
  return { architectureMd: '', rawPlan }
}

export function formatAgentCapabilityTable(agents: AgentCapabilityInput[]): string {
  return agents
    .filter(a => !a.isOrchestrator)
    .map(a => {
      const tools = resolveAgentAllowedTools(a)
      const readOnlyNote = isReadOnlyAgent(a)
        ? '【只读角色：严禁分配任何写文件（declared_files 必须为空 []）或执行命令的任务】'
        : '【可读写/执行】'
      return `- ${a.name}（平台：${a.platform || 'claude-code'}，专长：${a.expertise || '通用'}，允许工具：[${tools.join(', ')}]）${readOnlyNote}`
    })
    .join('\n')
}

export function buildArchitectPlanPrompt(opts: {
  requestText: string
  specText?: string
  /** Workspace-relative path of the spec file, referenced when specText is truncated. */
  specPath?: string
  /** Optional project-local skills / cross-session lesson memory snippet. */
  projectMemory?: string
  /** Oversized existing source files (>=600 lines) in brownfield repos. */
  largeExistingFiles?: Array<{ path: string; lines: number }>
  agents: AgentCapabilityInput[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = buildSpecSection(
    opts.specText,
    opts.specPath,
    MAX_SPEC_PROMPT_CHARS,
    '工作区规格文件内容（权威需求基准，所有要求必须完整覆盖，不得遗漏后端或前端；规格过长时请按提示读取原文件）：',
  )
  const derivedSpecSection = formatDerivedSpecRequirementsPrompt(deriveSpecRequirements(opts.specText))
  const memorySection = opts.projectMemory?.trim()
    ? `\n\n项目技能与历史经验（规划与拆解须遵循）：\n<project_memory>\n${opts.projectMemory.trim()}\n</project_memory>`
    : ''
  const largeFilesSection = opts.largeExistingFiles && opts.largeExistingFiles.length > 0
    ? `\n\n工作区已有较大源码文件（≥600 行，扩展新功能时优先拆出高内聚辅助模块/子组件，原文件仅做薄接线，勿继续堆砌成超大单体）：\n${opts.largeExistingFiles.map(f => `- ${f.path} (${f.lines} 行)`).join('\n')}`
    : ''

  return `你是本项目的软件架构师。请根据用户需求与工作区规格，输出两部分内容：
第一部分：简洁清晰的架构设计说明（architecture.md，包含技术栈、目录与模块边界、核心接口/数据契约、SSE 事件与字段名；不要在工作区写代码文件）。
第二部分：在回复末尾附上严格的 \`\`\`json 代码块（plan.json），供计划编译器做硬校验后派发执行。

用户需求：
${opts.requestText}${specSection}${derivedSpecSection}${memorySection}${largeFilesSection}

当前会话可用角色及工具权限（硬约束）：
${roleTable}

计划编译器硬校验规则（违反任一条将直接报 PLAN_INVALID 拒绝执行）：
1. **需求全覆盖**：列出 requirements 清单（含 id、summary、kind），每个 requirementId 必须至少被一个任务的 requirementIds 覆盖。若规格要求后端（如 FastAPI + SQLite）和前端（如 React + Vite），必须同时包含后端实现任务与前端实现任务，且后端任务必须分配给「后端工程师」，前端任务分配给「前端工程师」。
2. **能力严格匹配（requiredTools ⊆ allowedTools）与系统自动验证**：
   - 只读角色（允许工具不含 Write，如仅 [Read, Glob, Grep]）**严禁分配任何写文件或跑命令任务**（包括不得让只读角色写 docs/*.md 或 README.md）！文档落盘（如 README.md）必须交给具备 Write 权限的角色；如果不需要只读角色产生产物，不要给只读角色派空任务。
   - 只要计划包含代码任务，系统就会在所有代码任务之后**自动追加**统一的只读系统验证任务（\`verify-*\`），因此**不要**单独再拆一个 \`declared_files: []\` 的只读综合/跨包联合验收任务（以免重复跑两轮相同检查）；若规格中有验收命令，将其落实到对应代码任务的 \`acceptance_commands\`，由系统自动生成的 \`verify-*\` 负责最终跨栈/跨包联验。
3. **文件边界与可选 allowed_scopes（目录范围）**：
   - declared_files 必须完整列出该任务必须**新建或修改**的必需交付文件路径；若两个任务存在重叠文件，必须在 dependencies 中声明先后依赖关系；鼓励按目录隔离（如后端在根目录/app/tests，前端在 frontend/）。
   - **存量仓库严禁把无需修改的既有文件写入 declared_files**（例如已存在且本次不改的 \`package.json\`、\`frontend/index.html\` 或未改动的老测试）：Proof of Done 会强检 declared_files 在本次 diff 中真实发生变更，计划编译器已自动识别工作区已有文件来满足测试/构建检查。
   - 如任务会在某个目录内额外创建未逐一预知的普通文件（例如补充测试或辅助组件），可另填可选的 allowed_scopes 数组（如 ["tests/**", "frontend/src/**"]），目录内新增的普通文件会被允许并纳入本次 Diff/Accept；敏感路径（package.json、.env、锁文件、配置文件等）即使落在范围内仍会被硬拦截，除非显式写入 declared_files。
   - **并行任务（无依赖顺序）之间的 allowed_scopes 严禁重叠**，否则报 OVERLAPPING_ALLOWED_SCOPES；范围内可写但不能把整个仓库（如 "**" 或 "."）当范围。
4. **验收命令必须可满足（UNSATISFIABLE_ACCEPTANCE_COMMAND）**：
   - 代码任务必带可运行验收命令 acceptance_commands（例如后端 \`{"cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true}\`，前端 \`{"cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 120000, "required": true}\` 和 \`{"cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 120000, "required": true}\`）。\`command\` 只写单个允许的可执行程序名（白名单：\`pytest, python, python3, py, npm, npx, pnpm, yarn, node, vitest, jest, tsc, eslint, biome, ruff, turbo, nx, make, uv, cargo, go, dotnet\`），参数写入 \`args\` 数组；禁止填 \`uvicorn\` / \`npm run dev\` 等常驻服务命令或 \`cat\`/\`test\`/\`ls\`/\`echo\` 等通用 shell 命令！
   - **纯文档/纯契约文档任务**（仅产出 \`*.md\` 等非代码文件，如 \`docs/api-contract.md\`）：请将 \`acceptance_commands\` 设为 \`[]\`（空数组），不要填 \`cat\` / \`test -f\` 等 shell 命令。
   - **Monorepo 并行子包与前置共享包**：并行子任务（如并行 \`packages/server\` 与 \`packages/web\`）的 \`acceptance_commands\` 应只跑**本包测试与本包 typecheck**，不要把跨包全仓 \`typecheck\` 写进单个并行子任务（全仓跨包联验由 \`verify-*\` 统一负责）；但被下游共同依赖的前置共享包任务（如 \`packages/shared\`）应跑消费包或全仓 \`typecheck\`，避免破坏既有存量调用方。
   - **测试命令**（pytest / vitest / jest / npm test 等）要求工作区已有对应测试文件，或该任务及其依赖闭包声明至少一个真实测试文件（如 tests/test_api.py、src/App.test.tsx、*.spec.ts）；全新项目只写验收命令不声明测试文件会被直接拒绝。
   - **构建命令**（npm run build / vite build 等）要求对应 cwd 目录已有或已声明 package.json；Vite 项目还需已有或已声明入口文件（如 frontend/index.html）。存量仓库中上述文件若已存在且本次无需修改，无需写入 declared_files。
   - 验收命令的 **cwd 若不为 "."**，该目录须已在工作区存在或在该任务及其依赖闭包的声明文件中出现（如 cwd="frontend"）。
5. **技术栈一致性约束**：技术方案（techStack）必须与各任务 declared_files 的文件后缀一致及验收命令匹配（例如单栈声明 Node.js+TypeScript 则用 .ts/.tsx，不得写成其他技术栈（如 Python）；全栈项目则如实写清后端与前端各自技术栈，各任务的 declared_files 后缀分别与对应子栈一致）。
6. **Schema-First 跨栈契约前置**：全栈项目若让前端任务与后端任务并行执行，必须先设立一个前置共享接口契约任务（落盘 \`docs/api-contract.md\`、\`openapi.json\` 或共享类型文件，明确所有接口路径、请求/响应字段名、SSE 事件格式；纯文档契约任务设 \`acceptance_commands: []\`，可设 \`tests: "not-required"\` + \`testsReason\`）并让前后端共同依赖它；或者让前端直接依赖后端接口任务（系统会自动把后端真实代码签名骨架注入前端上下文）。无共享前置契约的裸并行前后端将被直接报 \`MISSING_CROSS_STACK_CONTRACT\` 拦截。
7. **任务粒度（业务垂直切片与存量防膨胀）**：按可独立验证的业务功能垂直切片拆解，业务功能任务建议 ≤6 个源文件（另加对应测试文件），不要把「聊天流 + 多组件 + 完整样式 + 多份测试」全塞进同一个任务；工程骨架/配置绑定任务可包含较多小配置文件，但任何非 verify 任务的 declared_files 都不得报超过 16 个文件（硬上限 >16 报 \`TASK_TOO_LARGE\`）。在存量仓库中扩展已有较大文件（如超过 600 行）时，应优先拆出独立的高内聚辅助模块或子组件文件，原大文件仅保留薄入口/胶水接线，避免单体文件持续膨胀。同时避免拆得过碎无法独立跑通验收；前端/后端各自一对互斥 allowed_scopes 时优先按目录边界并行。
8. **结构化产出与 blocked_reason**：output_schema 用于结构化汇报（默认 soft，不再把末尾 JSON 块当作硬校验门槛）；blocked_reason 仅在「阻断当前任务自身验收的真实缺陷/外部阻塞」时填写，属于后续下游任务的未实现功能一律留空字符串 ""，不要因下游功能尚未实现而填 blocked_reason。

请在回复最后严格按以下 JSON 结构输出代码块（不要省略 \`\`\`json 围栏）：
\`\`\`json
{
  "techStack": "Backend: Python 3 + FastAPI + SQLite (pytest); Frontend: React + Vite + TypeScript (vitest)",
  "requirements": [
    { "id": "req-backend", "summary": "后端数据与接口实现", "kind": "backend" },
    { "id": "req-frontend", "summary": "前端交互与视图实现", "kind": "frontend" }
  ],
  "tasks": [
    {
      "id": 1,
      "requirementIds": ["req-backend"],
      "description": "明确说明要实现的功能、文件与测试要求",
      "assignedAgent": "后端工程师",
      "dependencies": [],
      "declared_files": ["app/__init__.py", "app/main.py", "tests/test_api.py"],
      "allowed_scopes": ["tests/**"],
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 仅当前任务真实阻塞原因，无阻塞必须填空字符串"],
      "acceptance_commands": [
        { "cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true }
      ]
    }
  ]
}
\`\`\``
}

export function buildArchitectRepairPrompt(opts: {
  requestText: string
  specText?: string
  specPath?: string
  architectureText: string
  agents: AgentCapabilityInput[]
  diagnosticErrors: string[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = buildSpecSection(
    opts.specText,
    opts.specPath,
    MAX_SPEC_PROMPT_CHARS,
    '规格文件内容（权威需求基准）：',
  )
  const derivedSpecSection = formatDerivedSpecRequirementsPrompt(deriveSpecRequirements(opts.specText))
  const architectureText = opts.architectureText.slice(0, MAX_ARCHITECTURE_PROMPT_CHARS)
  const architectureNote = opts.architectureText.length > MAX_ARCHITECTURE_PROMPT_CHARS
    ? `\n[架构方案已按 ${MAX_ARCHITECTURE_PROMPT_CHARS} 字符截断；请优先依据上述校验错误修复 plan.json 并保留已有架构决策。]`
    : ''

  return `你上一轮产出的任务计划未能通过 Plan Compiler 校验。请保留你已设计的完整技术架构（严禁降级或删减后端/前端模块），仅针对以下错误修复并输出完整的 \`\`\`json 代码块（plan.json）：

校验失败原因：
${opts.diagnosticErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

原始用户需求：
${opts.requestText}
${specSection}${derivedSpecSection}
你上一轮的架构方案上下文（请完整保留其中的架构决策、接口契约与技术栈）：
<previous_architecture>
${architectureText}${architectureNote}
</previous_architecture>

可用角色与工具权限（只读角色严禁分配写文件任务）：
${roleTable}

修复要求（硬校验）：
- 每个代码任务必须有可运行验收命令（单次退出型测试/构建，禁止常驻服务）；\`command\` 只能写白名单内的单个程序名（\`pytest/python/npm/npx/pnpm/yarn/node/vitest/jest/tsc/eslint/biome/ruff/turbo/nx/make/uv/cargo/go/dotnet\`），参数放进 \`args\` 数组。
- 纯文档任务（仅修改 \`*.md\` 等非代码文件，如 \`docs/api-contract.md\`）请将 \`acceptance_commands\` 设为 \`[]\`，严禁填 \`cat\`/\`test\`/\`ls\`/\`echo\` 等 shell 命令。
- 测试命令（pytest/vitest/jest/npm test）对应的工作区或任务依赖闭包必须存在对应测试文件；npm run build/vite build 必须存在或声明 package.json，Vite 项目还必须存在或声明 index.html；非 "." 的 cwd 目录必须在工作区或声明文件中存在。存量仓库已存在且无需修改的文件勿列入 declared_files。
- 并行任务之间 declared_files 不得重叠、allowed_scopes 不得有交集（除非声明串行依赖）；Monorepo 并行子任务只跑本包测试与本包 typecheck，前置共享包任务跑消费包或全仓 typecheck。

只输出修复后的 \`\`\`json 代码块，确保包含合法的 techStack、requirements 和 tasks（含 requirementIds、assignedAgent、dependencies、declared_files、allowed_scopes、acceptance_commands）。`
}
