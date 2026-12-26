/**
 * OpenCode 权限模型（ACP `OPENCODE_CONFIG_CONTENT` 权限对象生成器）
 *
 * 两个维度：
 * - **可用工具**：不在 `agent.tools` 白名单内的工具映射为 `deny`（硬边界，auto 模式也不放行）；
 * - **审批**：白名单内的写/执行/联网工具在 `default` 模式下映射为 `ask`，由 OpenCode ACP
 *   发出标准 `session/request_permission` 交前端逐次确认；在 `auto` 模式下映射为 `allow`
 *   （历史说明：早期 `opencode run` headless 无 TTY 会 auto-reject，ACP 统一接入后已支持逐次确认）。
 *
 * 本模块是纯函数，输出 ACP `OPENCODE_CONFIG_CONTENT` 的 permission 对象；
 * 不写盘、不碰进程。
 */

/** AgentHub 工具名 → OpenCode 权限/工具键（OpenCode edit 同时覆盖 write/apply_patch） */
export const OPENCODE_TOOL_MAP: Record<string, string> = {
  Read: 'read',
  Write: 'edit',
  Edit: 'edit',
  Bash: 'bash',
  Glob: 'glob',
  Grep: 'grep',
  List: 'list',
  Agent: 'task',
  Task: 'task',
  Skill: 'skill',
  LSP: 'lsp',
  WebFetch: 'webfetch',
  WebSearch: 'websearch',
  AskUserQuestion: 'question',
  TodoWrite: 'todowrite',
  Execute: 'execute',
}

/** 默认模式下无需写权限即可放行的工具（只读/内部状态） */
const DEFAULT_READONLY_TOOLS = new Set(['read', 'glob', 'grep', 'list', 'todowrite'])

/** OpenCode agent frontmatter 支持的工具/权限键（含 v2 新 execute/list/external_directory） */
export const OPENCODE_ALL_TOOLS = [
  'read', 'edit', 'glob', 'grep', 'list', 'bash', 'task', 'skill', 'lsp',
  'webfetch', 'websearch', 'question', 'todowrite', 'external_directory', 'execute',
] as const

export type OpenCodePermissionEffect = 'allow' | 'ask' | 'deny'

/** AgentHub Bash 同时授予 OpenCode v2 的 bash/shell 与 execute 代码执行能力 */
function expandAllowedTools(allowedTools: string[] | undefined): Set<string> {
  const available = new Set<string>()
  for (const t of allowedTools || []) {
    available.add(OPENCODE_TOOL_MAP[t] || t.toLowerCase())
    if (t === 'Bash' || t === 'bash') available.add('execute')
  }
  return available
}

export interface OpenCodeAgentGrants {
  /** 可用工具（OpenCode 键） */
  available: Set<string>
  /** 每个工具的审批效果 */
  permission: Record<string, OpenCodePermissionEffect>
  /** 是否对工具集合做了限制（allowedTools 非空） */
  restricted: boolean
}

/**
 * allowedTools（AgentHub 工具名/OpenCode 键混合）→ OpenCode 权限。
 * - `permissionMode === undefined`（后台/分析/讨论调用，无交互审批 UI）：仅只读工具 allow，变更/执行/联网工具一律 deny；
 * - `permissionMode === 'default'`：只读工具 allow，白名单内写/执行工具 ask；
 * - `permissionMode === 'auto'`：白名单内工具 allow；
 * - 非空 allowedTools：未列出的工具始终 deny（可用性 + 审批双保险）。
 */
export function buildOpenCodeGrants(
  allowedTools: string[] | undefined,
  permissionMode: string | undefined,
): OpenCodeAgentGrants {
  const restricted = !!allowedTools && allowedTools.length > 0
  const available = expandAllowedTools(allowedTools)

  const auto = permissionMode === 'auto'
  const headlessReadOnly = permissionMode === undefined
  const permission: Record<string, OpenCodePermissionEffect> = {}
  for (const tool of OPENCODE_ALL_TOOLS) {
    if (restricted && !available.has(tool)) {
      permission[tool] = 'deny'
    } else if (headlessReadOnly) {
      permission[tool] = DEFAULT_READONLY_TOOLS.has(tool) ? 'allow' : 'deny'
    } else if (auto) {
      permission[tool] = 'allow'
    } else if (DEFAULT_READONLY_TOOLS.has(tool)) {
      permission[tool] = 'allow'
    } else {
      permission[tool] = 'ask'
    }
  }
  return { available, permission, restricted }
}

/**
 * OpenCode config `permission` object for the ACP runtime (injected through
 * OPENCODE_CONFIG_CONTENT). Shares buildOpenCodeGrants with the permission
 * model so allow/ask/deny boundaries stay in one place.
 */
export function buildOpenCodePermissionConfig(
  allowedTools: string[] | undefined,
  permissionMode: string | undefined,
): Record<string, unknown> {
  const { permission } = buildOpenCodeGrants(allowedTools, permissionMode)
  const envReadEffect: OpenCodePermissionEffect = permissionMode === undefined ? 'deny' : 'ask'
  const config: Record<string, unknown> = {}
  for (const tool of OPENCODE_ALL_TOOLS) {
    const effect = permission[tool]
    if (tool === 'read' && effect === 'allow') {
      config.read = {
        '*': 'allow',
        '*.env': envReadEffect,
        '*.env.*': envReadEffect,
        '*.env.example': 'allow',
      }
      continue
    }
    config[tool] = effect
  }
  return config
}
