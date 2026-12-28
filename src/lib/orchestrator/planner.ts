/**
 * Orchestrator decision making, scene/role generation, task decomposition,
 * and Markdown plan formatting.
 */
import { parseJSON } from '@/lib/contracts/json-extract'
import { SCENE_ANALYSIS_PROMPT, ROLE_GENERATION_PROMPT, TASK_DECOMPOSITION_PROMPT, ORCHESTRATOR_DECISION_PROMPT } from './prompts'
import { topologicalSort, type ScheduledTask } from './scheduler'
import { ANALYSIS_WORKDIR, getOrchestratorAgent, callDecisionLLMIfConfigured, callLLM } from './llm-gateway'
import { executeSingleAgent } from './agent-executor'

export interface OrchestratorDecision {
  action: 'self' | 'delegate' | 'discuss' | 'align_confirm' | 'align_decompose' | 'align_qa' | 'execute' | 'verify' | 'done'
  target?: string | null
  targets?: string[] | null
  message: string
  reason: string
}

const ORCHESTRATOR_ACTIONS = new Set([
  'self', 'delegate', 'discuss', 'align_confirm', 'align_decompose', 'align_qa', 'execute', 'verify', 'done',
])

function normalizeDecision(raw: Partial<OrchestratorDecision>): OrchestratorDecision {
  if (!raw.action || !ORCHESTRATOR_ACTIONS.has(raw.action)) {
    throw new Error(`Invalid orchestrator action: ${JSON.stringify(raw.action)}`)
  }
  return {
    action: raw.action,
    target: raw.target ?? null,
    targets: raw.targets ?? null,
    message: raw.message || '',
    reason: raw.reason || '模型未提供原因',
  }
}

export async function analyzeScene(
  userMessage: string,
  chatSessionId?: string,
): Promise<{ type: string; complexity: string; description: string }> {
  const response = await callLLM(SCENE_ANALYSIS_PROMPT, userMessage, chatSessionId)
  return parseJSON(response, ['type', 'complexity', 'description'])
}

export async function getOrchestratorDecision(
  userMessage: string,
  agents: Array<{ name: string; expertise: string; platform: string }>,
  context: string,
  workDir?: string,
  permissionMode?: string,
  chatSessionId?: string,
): Promise<{ decision: OrchestratorDecision; sessionId?: string }> {
  const agentList = agents.map(a => `- ${a.name}（${a.expertise}，平台：${a.platform}）`).join('\n')
  const systemPrompt = ORCHESTRATOR_DECISION_PROMPT.replace('{agentList}', agentList || '（无）')
  void workDir

  const fullPrompt = `用户消息：${userMessage}

对话历史：
${context}

请决定下一步该谁发言。

只输出 JSON。第一个字符必须是 {，最后一个字符必须是 }。不要输出任何其他内容。`

  const fast = await callDecisionLLMIfConfigured(systemPrompt, fullPrompt, chatSessionId)
  if (fast !== null) {
    return { decision: normalizeDecision(parseJSON(fast, ['action'])), sessionId: undefined }
  }

  const orch = await getOrchestratorAgent()
  const { result: response, sessionId } = await executeSingleAgent(
    {
      name: 'Orchestrator',
      systemPrompt,
      rawSystemPrompt: true,
      platform: orch.platform,
      model: orch.model || undefined,
      baseUrl: orch.baseUrl || undefined,
      apiKey: orch.apiKey || undefined,
      id: orch.id,
      workDir: ANALYSIS_WORKDIR,
      // Orchestrator decision is a pure JSON routing call with empty onChunk; never
      // pass 'default' permission mode here or a tool prompt would hang for 6 minutes.
      permissionMode: undefined,
    },
    fullPrompt,
    '',
    () => {},
    chatSessionId,
  )

  return { decision: normalizeDecision(parseJSON(response, ['action'])), sessionId }
}

export async function generateRoles(
  taskType: string,
  taskDescription: string,
  chatSessionId?: string,
): Promise<Array<{ name: string; expertise: string; systemPrompt: string; platform: string }>> {
  const response = await callLLM(ROLE_GENERATION_PROMPT, `任务类型：${taskType}\n任务描述：${taskDescription}`, chatSessionId)
  const parsed = parseJSON<{ agents: Array<{ name: string; expertise: string; systemPrompt: string; platform: string }> }>(response, ['agents'])
  if (!parsed.agents || parsed.agents.length === 0) throw new Error('generateRoles returned empty agents list')
  return parsed.agents
}

export async function decomposeTasks(
  taskDescription: string,
  agents: Array<{ name: string; expertise: string }>,
  chatSessionId?: string,
): Promise<ScheduledTask[]> {
  const agentList = agents.map(a => `${a.name}（${a.expertise}）`).join('、')
  const response = await callLLM(TASK_DECOMPOSITION_PROMPT, `任务描述：${taskDescription}\n可用角色：${agentList}`, chatSessionId)
  const parsed = parseJSON<{ tasks: Array<{ id: number; description: string; assignedAgent: string; dependencies: number[]; declared_files?: string[]; output_schema?: string[] }> }>(response, ['tasks'])

  const idMap = new Map<number, string>()
  parsed.tasks.forEach(t => idMap.set(t.id, crypto.randomUUID()))

  const tasks: ScheduledTask[] = parsed.tasks.map(t => ({
    id: idMap.get(t.id)!,
    description: t.description,
    assignedAgent: t.assignedAgent,
    dependencies: t.dependencies.map(d => idMap.get(d)!).filter(Boolean),
    declaredFiles: t.declared_files || [],
    outputSchema: t.output_schema ? JSON.stringify(t.output_schema) : undefined,
    batch: 0,
  }))

  return topologicalSort(tasks)
}

export function formatArchitectPlan(
  tasks: ScheduledTask[],
  agents: Array<{ name: string; expertise: string }>,
): string {
  void agents
  const lines = ['## 架构师方案\n', '### 任务拆解：\n']
  const batches = new Map<number, ScheduledTask[]>()
  for (const t of tasks) {
    const batch = batches.get(t.batch) || []
    batch.push(t)
    batches.set(t.batch, batch)
  }
  for (const [batchNum, batchTasks] of batches) {
    lines.push(`**批次 ${batchNum + 1}（可并行）：**`)
    for (const t of batchTasks) {
      const deps = t.dependencies.length > 0 ? `，依赖：${t.dependencies.join(', ')}` : ''
      const files = t.declaredFiles.length > 0 ? `\n  修改文件：${t.declaredFiles.join(', ')}` : ''
      const schema = t.outputSchema ? `\n  产出字段：${t.outputSchema}` : ''
      lines.push(`- ${t.description} → ${t.assignedAgent}${deps}${files}${schema}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
