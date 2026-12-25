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

/**
 * Extract `architecture.md` prose + structured `plan.json` from an architect's reply.
 * Supports `<plan_json>...</plan_json>`, ```json fenced blocks containing `"tasks"`,
 * or raw JSON objects containing `"tasks"`.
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

  // 1. Explicit <plan_json>...</plan_json> tag
  const tagMatch = /<plan_json>\s*([\s\S]*?)\s*<\/plan_json>/i.exec(rawOutput)
  if (tagMatch) {
    const rawPlan = parseJsonFn<RawArchitectPlan>(tagMatch[1], ['tasks'])
    const architectureMd = (rawOutput.slice(0, tagMatch.index) + rawOutput.slice(tagMatch.index + tagMatch[0].length)).trim()
    return { architectureMd, rawPlan }
  }

  // 2. Scan fenced code blocks from last to first so trailing plan.json wins over API examples in architecture.md
  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g
  const fences: Array<{ full: string; inner: string; index: number }> = []
  let m: RegExpExecArray | null
  while ((m = fenceRegex.exec(rawOutput)) !== null) {
    fences.push({ full: m[0], inner: m[1].trim(), index: m.index })
  }
  for (let i = fences.length - 1; i >= 0; i--) {
    const f = fences[i]
    if (!f.inner.includes('"tasks"')) continue
    try {
      const parsed = JSON.parse(f.inner) as RawArchitectPlan
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
        const architectureMd = (rawOutput.slice(0, f.index) + rawOutput.slice(f.index + f.full.length)).trim()
        return { architectureMd, rawPlan: parsed }
      }
    } catch {
      // Try earlier fence or fallback
    }
  }

  // 3. Fallback to general parseJSON (handles pure JSON replies)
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
  agents: AgentCapabilityInput[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = buildSpecSection(
    opts.specText,
    opts.specPath,
    MAX_SPEC_PROMPT_CHARS,
    '工作区规格文件内容（权威需求基准，所有要求必须完整覆盖，不得遗漏后端或前端；规格过长时请按提示读取原文件）：',
  )

  return `你是本项目的软件架构师。请根据用户需求与工作区规格，输出两部分内容：
第一部分：简洁清晰的架构设计说明（architecture.md，包含技术栈、目录与模块边界、核心接口/数据契约、SSE 事件与字段名；不要在工作区写代码文件）。
第二部分：在回复末尾附上严格的 \`\`\`json 代码块（plan.json），供计划编译器做硬校验后派发执行。

用户需求：
${opts.requestText}${specSection}

当前会话可用角色及工具权限（硬约束）：
${roleTable}

计划编译器硬校验规则（违反任一条将直接报 PLAN_INVALID 拒绝执行）：
1. **需求全覆盖**：列出 requirements 清单（含 id、summary、kind），每个 requirementId 必须至少被一个任务的 requirementIds 覆盖。若规格要求后端（如 FastAPI + SQLite）和前端（如 React + Vite），必须同时包含后端实现任务与前端实现任务，且后端任务必须分配给「后端工程师」，前端任务分配给「前端工程师」。
2. **能力严格匹配（requiredTools ⊆ allowedTools）**：
   - 只读角色（允许工具不含 Write，如仅 [Read, Glob, Grep]）**严禁分配任何写文件或跑命令任务**（包括不得让只读角色写 docs/*.md 或 README.md）！文档落盘（如 README.md）必须交给具备 Write 权限的角色；如果不需要只读角色产生产物，不要给只读角色派空任务。
3. **文件边界与可选 allowed_scopes（目录范围）**：
   - declared_files 必须完整列出该任务必须创建或修改的必需交付文件路径；若两个任务存在重叠文件，必须在 dependencies 中声明先后依赖关系；鼓励按目录隔离（如后端在根目录/app/tests，前端在 frontend/）。
   - 如任务会在某个目录内额外创建未逐一预知的普通文件（例如补充测试或辅助组件），可另填可选的 allowed_scopes 数组（如 ["tests/**", "frontend/src/**"]），目录内新增的普通文件会被允许并纳入本次 Diff/Accept；敏感路径（package.json、.env、锁文件、配置文件等）即使落在范围内仍会被硬拦截，除非显式写入 declared_files。
   - **并行任务（无依赖顺序）之间的 allowed_scopes 严禁重叠**，否则报 OVERLAPPING_ALLOWED_SCOPES；范围内可写但不能把整个仓库（如 "**" 或 "."）当范围。
4. **验收命令必须可满足（UNSATISFIABLE_ACCEPTANCE_COMMAND）**：
   - 代码任务必带可运行验收命令 acceptance_commands（例如后端 \`{"cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true}\`，前端 \`{"cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 120000, "required": true}\` 和 \`{"cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 120000, "required": true}\`）。命令只跑单次退出型测试/构建，禁止填 \`uvicorn\` / \`npm run dev\` 等常驻服务命令！
   - **测试命令**（pytest / vitest / jest / npm test 等）要求该任务或其依赖闭包声明至少一个真实测试文件（如 tests/test_api.py、src/App.test.tsx、*.spec.ts）；只写验收命令不声明测试文件会被直接拒绝。
   - **构建命令**（npm run build / vite build 等）要求该任务或其依赖闭包在对应 cwd 目录声明 package.json；Vite 项目还必须声明入口文件（如 frontend/index.html）。
   - 验收命令的 **cwd 若不为 "."**，该任务或其依赖闭包必须声明该 cwd 目录下的文件（如 cwd="frontend" 需声明 frontend/package.json 等）。
5. **技术栈一致性约束**：技术方案（techStack）必须与各任务 declared_files 的文件后缀一致及验收命令匹配（例如单栈声明 Node.js+TypeScript 则用 .ts/.tsx，不得写成其他技术栈（如 Python）；全栈项目则如实写清后端与前端各自技术栈，各任务的 declared_files 后缀分别与对应子栈一致）。
6. **Schema-First 跨栈契约前置**：全栈项目若让前端任务与后端任务并行执行，必须先设立一个前置共享接口契约任务（落盘 \`docs/api-contract.md\`、\`openapi.json\` 或共享类型文件，明确所有接口路径、请求/响应字段名、SSE 事件格式，可设 \`tests: "not-required"\` + \`testsReason\`）并让前后端共同依赖它；或者让前端直接依赖后端接口任务（系统会自动把后端真实代码签名骨架注入前端上下文）。无共享前置契约的裸并行前后端将被直接报 \`MISSING_CROSS_STACK_CONTRACT\` 拦截。
7. **任务粒度（垂直切片）**：按可独立验证的垂直切片拆解，每个代码任务建议 ≤6 个源文件（另加对应测试文件），避免 3–7 个巨型任务把整个前端/后端塞进一个任务，也避免拆得过碎无法独立跑通验收；前端/后端各自一对互斥 allowed_scopes 时优先按目录边界并行。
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
  const architectureText = opts.architectureText.slice(0, MAX_ARCHITECTURE_PROMPT_CHARS)
  const architectureNote = opts.architectureText.length > MAX_ARCHITECTURE_PROMPT_CHARS
    ? `\n[架构方案已按 ${MAX_ARCHITECTURE_PROMPT_CHARS} 字符截断；请优先依据上述校验错误修复 plan.json 并保留已有架构决策。]`
    : ''

  return `你上一轮产出的任务计划未能通过 Plan Compiler 校验。请保留你已设计的完整技术架构（严禁降级或删减后端/前端模块），仅针对以下错误修复并输出完整的 \`\`\`json 代码块（plan.json）：

校验失败原因：
${opts.diagnosticErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

原始用户需求：
${opts.requestText}
${specSection}
你上一轮的架构方案上下文（请完整保留其中的架构决策、接口契约与技术栈）：
<previous_architecture>
${architectureText}${architectureNote}
</previous_architecture>

可用角色与工具权限（只读角色严禁分配写文件任务）：
${roleTable}

修复要求（硬校验）：
- 每个代码任务必须有可运行验收命令（单次退出型测试/构建，禁止常驻服务）。
- 测试命令（pytest/vitest/jest/npm test）对应的任务或其依赖闭包必须声明测试文件；npm run build/vite build 必须声明 package.json，Vite 项目还必须声明 index.html；非 "." 的 cwd 目录必须已在声明文件中出现。
- 并行任务之间 declared_files 不得重叠、allowed_scopes 不得有交集（除非声明串行依赖）。

只输出修复后的 \`\`\`json 代码块，确保包含合法的 techStack、requirements 和 tasks（含 requirementIds、assignedAgent、dependencies、declared_files、allowed_scopes、acceptance_commands）。`
}
