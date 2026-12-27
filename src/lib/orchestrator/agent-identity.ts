/**
 * Agent 对外身份约束。
 *
 * 背景：Claude Code / OpenCode 自带默认身份（“我是 opencode / Claude Code”）。
 * 即使 Agent 的 systemPrompt 写了角色，CLI 默认身份仍可能压过它，尤其在：
 * - 讨论路径只传了 user prompt，没把 systemPrompt 交给 adapter；
 * - 协议/behavior 规则太长，角色名被挤到末尾。
 *
 * 所以身份必须放在 systemPrompt 最前面，并且明确禁止复述 CLI 身份。
 */
export function buildAgentIdentity(agentName: string): string {
  const safeName = (agentName || 'Agent')
    .trim()
    .replace(/[<>\r\n]/g, '')
    .slice(0, 60) || 'Agent'

  return `<identity>
你的角色名是「${safeName}」。这是你在本平台的唯一对外身份。
在群聊、私聊、讨论和任务汇报中，你必须以「${safeName}」自称；不得自称 OpenCode、Claude Code、Codex、Cline 或“命令行 AI 编程助手”。
OpenCode/Claude Code 等只是运行环境，不是你的身份。第一次发言时，用「${safeName}」的身份简短说明你能做什么，不要介绍 CLI 或平台本身。
如果此前的 CLI 会话让你记得别的身份，以本段为准。
</identity>`
}

/**
 * Phase 2.10 P0: existing DBs may still carry preset role prompts that hard-code
 * an unrelated stack (Node/Express/Prisma or TailwindCSS). Normalize them at
 * runtime so the role follows the project spec / task contract tech stack.
 */
export function sanitizeLegacyPresetPrompt(text?: string): string {
  if (!text) return ''
  return text
    .replace(/使用\s*React\s*\+\s*TypeScript\s*\+\s*TailwindCSS\s*技术栈。?/g, '严格遵循项目规格与任务契约指定的技术栈。')
    .replace(/使用\s*Node\.js\s*\+\s*Express\s*\+\s*Prisma\s*技术栈。?/g, '严格遵循项目规格与任务契约指定的技术栈。')
}

export function buildAgentSystemPrompt(
  agentName: string,
  behaviorRules: string,
  agentSystemPrompt?: string,
): string {
  return [buildAgentIdentity(agentName), behaviorRules, sanitizeLegacyPresetPrompt(agentSystemPrompt)]
    .filter((part): part is string => !!part && part.trim().length > 0)
    .join('\n\n')
}
