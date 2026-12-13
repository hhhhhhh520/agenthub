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
  agents: AgentCapabilityInput[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = opts.specText
    ? `\n\n工作区规格文件内容（权威需求基准，所有要求必须完整覆盖，不得遗漏后端或前端）：\n<spec>\n${opts.specText.slice(0, 8000)}\n</spec>`
    : ''

  return `你是本项目的软件架构师。请根据用户需求与工作区规格，输出两部分内容：
第一部分：简洁清晰的架构设计说明（architecture.md，包含技术栈、目录与模块边界、核心接口/数据契约；不要在工作区写代码文件）。
第二部分：在回复末尾附上严格的 \`\`\`json 代码块（plan.json），供计划编译器做硬校验后派发执行。

用户需求：
${opts.requestText}${specSection}

当前会话可用角色及工具权限（硬约束）：
${roleTable}

计划编译器硬校验规则（违反任一条将直接报 PLAN_INVALID 拒绝执行）：
1. **需求全覆盖**：列出 requirements 清单（含 id、summary、kind），每个 requirementId 必须至少被一个任务的 requirementIds 覆盖。若规格要求后端（如 FastAPI + SQLite）和前端（如 React + Vite），必须同时包含后端实现任务与前端实现任务，且后端任务必须分配给「后端工程师」，前端任务分配给「前端工程师」。
2. **能力严格匹配（requiredTools ⊆ allowedTools）**：
   - 只读角色（允许工具不含 Write，如仅 [Read, Glob, Grep]）**严禁分配任何写文件或跑命令任务**（包括不得让只读角色写 docs/*.md 或 README.md）！文档落盘（如 README.md）必须交给具备 Write 权限的角色；如果不需要只读角色产生产物，不要给只读角色派空任务。
3. **文件边界无冲突**：declared_files 必须完整列出该任务会创建或修改的所有相对文件路径。若两个任务存在重叠文件，必须在 dependencies 中声明先后依赖关系；鼓励按目录隔离（如后端在根目录/app/tests，前端在 frontend/）以减少重叠。
4. **代码任务必带可运行验收命令**：每个代码任务必须提供 acceptance_commands 数组（例如后端 \`{"cwd": ".", "command": "pytest", "args": ["-q"], "timeoutMs": 120000, "required": true}\`，前端 \`{"cwd": "frontend", "command": "npm", "args": ["test"], "timeoutMs": 120000, "required": true}\` 和 \`{"cwd": "frontend", "command": "npm", "args": ["run", "build"], "timeoutMs": 120000, "required": true}\`）。命令只跑单次退出型测试/构建，禁止填 \`uvicorn\` / \`npm run dev\` 等常驻服务命令！
5. **技术栈一致性约束**：技术方案（techStack）必须与各任务 declared_files 的文件后缀一致及验收命令匹配（例如单栈声明 Node.js+TypeScript 则用 .ts/.tsx，不得写成其他技术栈（如 Python）；全栈项目则如实写清后端与前端各自技术栈，各任务的 declared_files 后缀分别与对应子栈一致）。
6. **Schema-First 跨栈契约前置**：全栈项目若让前端任务与后端任务并行执行，必须先设立一个前置共享接口契约任务（落盘 \`docs/api-contract.md\`、\`openapi.json\` 或共享类型文件，明确所有接口路径、请求/响应字段名、SSE 事件格式，可设 \`tests: "not-required"\` + \`testsReason\`）并让前后端共同依赖它；或者让前端直接依赖后端接口任务（系统会自动把后端真实代码签名骨架注入前端上下文）。无共享前置契约的裸并行前后端将被直接报 \`MISSING_CROSS_STACK_CONTRACT\` 拦截。
7. **任务粒度精炼**：控制在 3–7 个高内聚可独立验收的任务，避免把半成品拆得过碎导致中间任务无法跑通测试。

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
      "output_schema": ["implemented_files:string[] - 实际落盘文件", "blocked_reason:string - 阻塞原因，无阻塞必须填空字符串"],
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
  architectureText: string
  agents: AgentCapabilityInput[]
  diagnosticErrors: string[]
}): string {
  const roleTable = formatAgentCapabilityTable(opts.agents)
  const specSection = opts.specText
    ? `\n规格文件摘要：\n<spec>\n${opts.specText.slice(0, 5000)}\n</spec>\n`
    : ''

  return `你上一轮产出的任务计划未能通过 Plan Compiler 校验。请保留你已设计的完整技术架构（严禁降级或删减后端/前端模块），仅针对以下错误修复并输出完整的 \`\`\`json 代码块（plan.json）：

校验失败原因：
${opts.diagnosticErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

原始用户需求：
${opts.requestText}
${specSection}
你上一轮的架构方案上下文（请完整保留其中的架构决策、接口契约与技术栈）：
<previous_architecture>
${opts.architectureText.slice(0, 8000)}
</previous_architecture>

可用角色与工具权限（只读角色严禁分配写文件任务）：
${roleTable}

只输出修复后的 \`\`\`json 代码块，确保包含合法的 techStack、requirements 和 tasks（含 requirementIds、assignedAgent、dependencies、declared_files、acceptance_commands）。`
}
