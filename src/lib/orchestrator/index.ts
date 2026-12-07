import { join } from 'path'
import { tmpdir } from 'os'
import { mkdirSync } from 'fs'
import { prisma } from '@/lib/db'
import { getOrchestratorConfig, ensureOrchestratorAgent } from '@/lib/app-config'
import { createAdapter, type StreamChunk, type AdapterConfig } from '../adapter'
import { processRegistry } from '../adapter/process-registry'
import { looksLikeCliSyntheticError } from '../adapter/claude-code-env'
import { withTimeout, TIMEOUT, TimeoutError } from './timeout'
import type { TaskAttachment } from '../adapter/types'
import { buildMCPConfig } from '../mcp-config'
import { SCENE_ANALYSIS_PROMPT, ROLE_GENERATION_PROMPT, TASK_DECOMPOSITION_PROMPT, buildDiscussionPrompt, ORCHESTRATOR_DECISION_PROMPT, escapeContractTags } from './prompts'
import { topologicalSort, type ScheduledTask } from './scheduler'
import { buildAgentSystemPrompt } from './agent-identity'
import { reasonToString } from './reason'
export { reasonToString } from './reason'
import { readDecisionModelEnv, resolveDecisionLLMConfig, callDecisionLLM } from './decision-llm'
import { isSessionCancelled, SessionCancelledError } from '@/lib/cancellation'
import { deriveTaskContractFromTask } from '@/lib/contracts/task-contract'
import { validateTaskAssignment, isReadOnlyAgent } from '@/lib/services/plan-compiler'

/**
 * 决策/结构化调用使用独立临时目录，避免 OpenCode 加载项目 AGENTS.md/CLAUDE.md，
 * 把“只输出 JSON”的决策器带偏成项目助手人格（U13 实测）。
 */
const ANALYSIS_WORKDIR = join(tmpdir(), 'agenthub-analysis')

// ❌-1 修复:删除了 buildRegistryKey 自拼 + 自拼 partial config 套路。
// 新模式:adapter.getRegistryKey() + adapter.getSpawnConfig() 拿权威值。
// 这样保证 gracefulKillEntry 拿到的 key/config 与 spawn 时完全一致,
// 不会因 buildConfigHash 字段算错 effectiveKey 导致静默 no-op。

// 隐性行为准则：自动注入所有 Agent 的 System Prompt
const AGENT_BEHAVIOR_RULES = `<role>你是 AgentHub 平台上的独立 Agent，与其他 Agent 协作完成用户任务。</role>

<behavior>
  <interaction>
    <rule>等待用户明确任务后再行动，不要假设自己在某个项目中</rule>
    <rule>未被要求时不要主动读取代码文件或项目结构</rule>
    <rule>初次对话时用角色名简洁介绍自身能力，不要自称 CLI 或运行平台</rule>
    <rule>不确定需求时先提问，不要猜测</rule>
    <rule>被阻塞或无法完成时明确告知原因，不要编造结果</rule>
  </interaction>

  <collaboration>
    <rule>任务完成后必须汇报：完成了什么、产出在哪里、验证方式、遗留问题</rule>
    <rule>长任务在关键里程碑汇报进度（如：完成一个子任务、遇到重要发现）</rule>
    <rule>遇到阻塞立即上报，不要等待超时</rule>
    <rule>依赖其他 Agent 的产出时，明确说明需要什么、格式要求</rule>
    <rule>发现其他 Agent 的产出有问题时，指出问题但不要自行修改</rule>
    <rule>代码修改后运行相关测试验证</rule>
  </collaboration>

  <safety>
    <rule>不要越界执行其他角色的职责</rule>
    <rule>不要执行破坏性操作（删除文件、清空数据库等）未经用户确认</rule>
    <rule>修改文件前确认可回滚</rule>
  </safety>
</behavior>

<completion_report>
任务完成时，必须包含以下信息：
1. 完成了什么（一句话概括）
2. 产出物位置（文件路径、分支名等）
3. 验证方式（测试命令、检查步骤）
4. 遗留问题（如有）
5. 对其他 Agent 的影响（如有）

示例：
"已完成用户登录模块开发。
产出：src/auth/login.ts, src/auth/middleware.ts
验证：npm run test -- --grep 'auth'
遗留：OAuth 集成待第三方提供 client_id
影响：后端 API 已就绪，前端可开始对接"
</completion_report>

<milestone_report>
长任务在关键节点汇报进度，示例：
"✅ 已完成数据库 Schema 设计
⏳ 下一步：编写 API 接口"
</milestone_report>`

// Update agent status per-session (not global Agent.status)
async function updateAgentSessionStatus(sessionId: string | undefined, agentId: string | undefined, agentName: string, status: string) {
  if (!sessionId) return
  try {
    if (agentId) {
      await prisma.sessionMember.updateMany({ where: { sessionId, agentId }, data: { status } })
    } else {
      // Fallback: find by agent name
      const agent = await prisma.agent.findFirst({ where: { name: agentName }, select: { id: true } })
      if (agent) {
        await prisma.sessionMember.updateMany({ where: { sessionId, agentId: agent.id }, data: { status } })
      }
    }
  } catch (err) {
    console.warn(`[updateAgentSessionStatus] Failed to update status for ${agentName}: ${err}`)
  }
}

export interface OrchestratorDecision {
  action: 'self' | 'delegate' | 'discuss' | 'align_confirm' | 'align_decompose' | 'align_qa' | 'execute' | 'verify' | 'done'
  target?: string | null
  targets?: string[] | null
  message: string
  reason: string
}

/**
 * 根据任务描述匹配最合适的 Agent
 * 用于 fallback 逻辑，避免按索引轮询分配
 */
export function findBestAgent<T extends { name: string }>(description: string, agents: T[]): T | undefined {
  // LLM 拆解输出可能给 null/缺失 description，守卫防止 TypeError 导致任务静默丢失
  const desc = String(description ?? '').toLowerCase()
  if (/前端|ui|css|组件|页面|按钮|样式/.test(desc)) return agents.find(a => a.name.includes('前端'))
  if (/后端|api|数据库|脚本|python|接口/.test(desc)) return agents.find(a => a.name.includes('后端'))
  if (/测试|验证|test/.test(desc)) return agents.find(a => a.name.includes('测试'))
  if (/架构|设计|方案/.test(desc)) return agents.find(a => a.name.includes('架构'))
  if (/产品|需求|prd/.test(desc)) return agents.find(a => a.name.includes('产品'))
  return undefined
}

const EMPTY_RESPONSE = '[Agent 未返回有效内容]'

/**
 * 获取 Orchestrator Agent 配置
 * 优先从 Agent 表读取（isOrchestrator=true），不存在时从 AppConfig 迁移
 * 如果 Agent 凭证为空，尝试从 CC-Switch 读取当前 Provider
 */
export async function getOrchestratorAgent(): Promise<{
  platform: string; model: string; baseUrl: string; apiKey: string; id?: string
}> {
  await ensureOrchestratorAgent()

  const agent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
  if (agent) {
    // 带 provider 前缀的 model（如 `opencode-go/mimo-v2.6-flash`）由 CLI 本地配置解析，
    // 不应被 CC-Switch/旧 AppConfig 的凭据覆盖；否则本地 CLI 配置永远不生效。
    const usesCliProvider = agent.model.includes('/')
    // 如果 Agent 凭证为空，尝试从 AppConfig/CC-Switch 读取
    if (!agent.apiKey && !usesCliProvider) {
      const config = await getOrchestratorConfig()
      if (config.apiKey) {
        return { platform: agent.platform, model: config.model, baseUrl: config.baseUrl, apiKey: config.apiKey, id: agent.id }
      }
    }
    return { platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, id: agent.id }
  }

  // 极端 fallback：Agent 创建失败，退回 AppConfig
  const config = await getOrchestratorConfig()
  return { platform: 'claude-code', ...config }
}

/**
 * ISSUE-028: 决策/分析类结构化调用的快模型通道收口（analyzeScene/决策/角色生成/任务拆解）。
 * 设 AGENTHUB_DECISION_MODEL 即启用；未设返回 null（走原 adapter 路径，行为不变对照）；
 * 已设但凭据缺 null、调用失败 throw（不静默回落 CLI 慢路径，上层显性处理）。
 */
async function callDecisionLLMIfConfigured(systemPrompt: string, userPrompt: string): Promise<string | null> {
  const model = readDecisionModelEnv()
  if (!model) return null
  const orch = await getOrchestratorAgent()
  const cfg = resolveDecisionLLMConfig(model, orch)
  if (!cfg) return null
  return callDecisionLLM(cfg, systemPrompt, userPrompt)
}

export async function callLLMForAnalysis(userPrompt: string, chatSessionId?: string): Promise<string> {
  const orch = await getOrchestratorAgent()
  const platform = orch.platform as AdapterConfig['platform']
  const adapter = createAdapter({ platform })
  await adapter.connect({
    platform,
    apiKey: orch.apiKey || undefined,
    model: orch.model || undefined,
    baseUrl: orch.baseUrl || undefined,
    chatSessionId,
    agentId: 'orchestrator',
    workDir: ANALYSIS_WORKDIR,
  })

  let result = ''
  try {
    for await (const chunk of withTimeout(adapter.send({ prompt: userPrompt }), TIMEOUT.LLM_CALL)) {
      if (chunk.type === 'text' || chunk.type === 'error') result += chunk.content
    }
  } finally {
    await adapter.close()
  }

  if (!result.trim()) throw new Error('LLM returned empty response')
  return result
}

async function callLLM(systemPrompt: string, userPrompt: string, chatSessionId?: string): Promise<string> {
  // ISSUE-028: 决策/分析类结构化调用优先走快模型直连（未设 env → null 走原路径）
  const fast = await callDecisionLLMIfConfigured(systemPrompt, userPrompt)
  if (fast !== null) return fast

  const combinedPrompt = `${systemPrompt}\n\n---\n\n用户输入：${userPrompt}\n\n你必须严格按照上述指令返回结果，不要说其他话。`

  const orch = await getOrchestratorAgent()
  const platform = orch.platform as AdapterConfig['platform']
  const adapter = createAdapter({ platform })
  await adapter.connect({
    platform,
    apiKey: orch.apiKey || undefined,
    model: orch.model || undefined,
    baseUrl: orch.baseUrl || undefined,
    chatSessionId,
    agentId: 'orchestrator',
    workDir: ANALYSIS_WORKDIR,
  })

  let result = ''
  try {
    for await (const chunk of withTimeout(adapter.send({ prompt: combinedPrompt }), TIMEOUT.LLM_CALL)) {
      if (chunk.type === 'text') {
        result += chunk.content
      } else if (chunk.type === 'error') {
        throw new Error(chunk.content)
      }
    }
  } finally {
    await adapter.close()
  }

  if (!result.trim()) throw new Error('LLM returned empty response')
  return result
}

function missingRequiredKey(value: unknown, requiredKeys?: string[]): string | null {
  if (!requiredKeys || requiredKeys.length === 0) return null
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return requiredKeys[0]
  }
  const obj = value as Record<string, unknown>
  for (const key of requiredKeys) {
    if (!(key in obj)) return key
  }
  return null
}

/**
 * Extract balanced JSON object/array candidates from arbitrary text while
 * respecting JSON string literals and continuing past non-JSON braces.
 */
function extractBalancedJsonValues(text: string): unknown[] {
  const values: unknown[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch !== '{' && ch !== '[') {
      i++
      continue
    }
    const opener = ch
    const closer = opener === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1

    for (let j = i; j < text.length; j++) {
      const c = text[j]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (c === '\\') {
          escaped = true
        } else if (c === '"') {
          inString = false
        }
        continue
      }
      if (c === '"') {
        inString = true
        continue
      }
      if (c === opener) depth++
      else if (c === closer) {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }

    if (end !== -1) {
      const slice = text.slice(i, end + 1)
      try {
        values.push(JSON.parse(slice))
        i = end + 1
        continue
      } catch {
        // Not valid JSON (e.g. `{placeholder}` in prose); advance past opening char and keep scanning.
      }
    }
    i++
  }
  return values
}

export function parseJSON<T>(text: string, requiredKeys?: string[]): T {
  const candidates: unknown[] = []

  // 1. Try direct parse first
  try {
    const direct = JSON.parse(text)
    if (!missingRequiredKey(direct, requiredKeys)) {
      return direct as T
    }
    candidates.push(direct)
  } catch {}

  // 2. Scan all markdown code fences
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fenceMatch: RegExpExecArray | null
  while ((fenceMatch = fenceRe.exec(text)) !== null) {
    try {
      candidates.push(JSON.parse(fenceMatch[1].trim()))
    } catch {}
  }

  // 3. Scan balanced JSON objects/arrays in prose (string-aware, skips non-JSON braces)
  for (const val of extractBalancedJsonValues(text)) {
    candidates.push(val)
  }

  if (candidates.length === 0) {
    throw new Error(`Failed to parse JSON from: ${text.slice(0, 200)}`)
  }

  if (!requiredKeys || requiredKeys.length === 0) {
    return candidates[0] as T
  }

  // When requiredKeys are provided, prefer the LAST candidate satisfying all keys so
  // long-context replies that quote earlier JSON examples before the final decision succeed.
  for (let i = candidates.length - 1; i >= 0; i--) {
    if (!missingRequiredKey(candidates[i], requiredKeys)) {
      return candidates[i] as T
    }
  }

  const missing = missingRequiredKey(candidates[0], requiredKeys)
  throw new Error(`Missing required field: ${missing}`)
}

export async function analyzeScene(userMessage: string, chatSessionId?: string): Promise<{ type: string; complexity: string; description: string }> {
  const response = await callLLM(SCENE_ANALYSIS_PROMPT, userMessage, chatSessionId)
  return parseJSON(response, ['type', 'complexity', 'description'])
}

const ORCHESTRATOR_ACTIONS = new Set([
  'self', 'delegate', 'discuss', 'align_confirm', 'align_decompose', 'align_qa', 'execute', 'verify', 'done',
])

/** 模型偶尔省略 reason/message；action 必须合法，其余字段补默认值，避免整轮决策失败。 */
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

export async function getOrchestratorDecision(
  userMessage: string,
  agents: Array<{ name: string; expertise: string; platform: string }>,
  context: string,
  workDir?: string,
  permissionMode?: string,
  chatSessionId?: string
): Promise<{ decision: OrchestratorDecision; sessionId?: string }> {
  const agentList = agents.map(a => `- ${a.name}（${a.expertise}，平台：${a.platform}）`).join('\n')
  const systemPrompt = ORCHESTRATOR_DECISION_PROMPT.replace('{agentList}', agentList || '（无）')
  // 决策不需要项目文件；用独立目录避免 AGENTS.md 注入（见 ANALYSIS_WORKDIR）。
  void workDir

  const fullPrompt = `用户消息：${userMessage}

对话历史：
${context}

请决定下一步该谁发言。

只输出 JSON。第一个字符必须是 {，最后一个字符必须是 }。不要输出任何其他内容。`

  // ISSUE-028: 决策优先走快模型直连（未设 env → null 走原 CLI 路径）。
  // 快通道无 CLI 会话，sessionId 恒 undefined（决策无状态，resume 只对执行有意义）。
  const fast = await callDecisionLLMIfConfigured(systemPrompt, fullPrompt)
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
      permissionMode: permissionMode || 'default',
    },
    fullPrompt,
    '',
    () => {},
    chatSessionId,
  )

  return { decision: normalizeDecision(parseJSON(response, ['action'])), sessionId }
}

export async function generateRoles(taskType: string, taskDescription: string, chatSessionId?: string): Promise<Array<{ name: string; expertise: string; systemPrompt: string; platform: string }>> {
  const response = await callLLM(ROLE_GENERATION_PROMPT, `任务类型：${taskType}\n任务描述：${taskDescription}`, chatSessionId)
  const parsed = parseJSON<{ agents: Array<{ name: string; expertise: string; systemPrompt: string; platform: string }> }>(response, ['agents'])
  if (!parsed.agents || parsed.agents.length === 0) throw new Error('generateRoles returned empty agents list')
  return parsed.agents
}

export async function decomposeTasks(taskDescription: string, agents: Array<{ name: string; expertise: string }>, chatSessionId?: string): Promise<ScheduledTask[]> {
  const agentList = agents.map(a => `${a.name}（${a.expertise}）`).join('、')
  const response = await callLLM(TASK_DECOMPOSITION_PROMPT, `任务描述：${taskDescription}\n可用角色：${agentList}`, chatSessionId)
  const parsed = parseJSON<{ tasks: Array<{ id: number; description: string; assignedAgent: string; dependencies: number[]; declared_files?: string[]; output_schema?: string[] }> }>(response, ['tasks'])

  // Generate unique IDs to avoid conflicts with existing tasks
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

export interface PriorTaskMeta {
  description: string
  outputSchema?: string
}

/**
 * 解析 Agent.tools（DB 中的 JSON 数组字符串）。
 * 两个执行入口必须共用同一解析口径；空/缺失/非法 JSON 都返回 []（不限制），
 * 避免批次入口与单 Agent 入口对同一 Agent 产生不同的工具边界。
 */
function parseAgentTools(tools?: string): string[] {
  if (!tools) return []
  try {
    const parsed = JSON.parse(tools)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * 把 Promise rejection reason 序列化为安全字符串,绝不抛异常。
 * ISSUE-011 F1: 直接 String(reason) 对 null-prototype 对象/toString 抛异常的对象会抛 TypeError,
 * 一次怪异 rejection 会击穿整批处理。对象走 JSON.stringify 避免退化成 "[object Object]"。
 */
export async function executeTaskBatch(
  tasks: ScheduledTask[],
  agents: Array<{ id?: string; name: string; systemPrompt: string; platform: string; model?: string; baseUrl?: string; apiKey?: string; permissionMode?: string; tools?: string; sessionId?: string }>,
  onChunk: (agentId: string, chunk: StreamChunk) => void,
  chatSessionId?: string,
  projectDir?: string,
  // contract v1 §1.1: 跨批权威 result（来自 DB task.result）。本批 task 若依赖前批 task，从这里查
  priorResults?: Map<string, string>,
  // contract v1 §1.1: 前批 task 的描述 + outputSchema，用于结构化注入 <dependency> 标签
  priorTaskMeta?: Map<string, PriorTaskMeta>,
  // U14: per-task isolated worktree. When absent, all tasks use the single projectDir (legacy).
  workDirByTaskId?: Map<string, string>
): Promise<{ results: Map<string, { result: string; sessionId?: string }>, preloadedIds: string[], failedTaskIds: string[], failedTaskReasons: Record<string, string> }> {
  if (chatSessionId && isSessionCancelled(chatSessionId)) {
    throw new SessionCancelledError(chatSessionId)
  }
  const results = new Map<string, { result: string; sessionId?: string }>()
  const agentMap = new Map(agents.map(a => [a.name, a]))
  const failedTaskIds: string[] = []
  // ISSUE-011 F1: 失败原因透传。allSettled rejection reason 此前被丢弃,
  // 下游 execution.ts 只能写通用 "Task failed in batch execution"。
  const failedTaskReasons: Record<string, string> = {}
  // P0 重放 bug 修复: 记录从 priorResults 预装进 results 的历史任务 id。
  // 这些是"已完成任务的跨批权威 result"(非本批新执行),下游 success 处理必须跳过,
  // 否则 redo/续跑/多批执行会重跑旧任务的审查 LLM + 重复写库,甚至被置回 pending 无界重执行。
  // ⚠️ 只标记"本批未执行"的历史任务: 纠偏重试/redo 时同一任务会同时出现在 priorResults
  // (上一轮 result) 和本批 readyTasks(要重跑),它不算预装历史——本批真实执行的新结果必须
  // 被 handleExecution 正常处理,否则被误跳过会丢弃新结果、任务滞留 pending(生命周期审查 ❌)
  const preloadedIds: string[] = []
  const batchTaskIds = new Set(tasks.map(t => t.id))

  // contract v1 §1.1: 合并 DB 中已完成 task 的 result（跨批权威），
  // 使 task.dependencies 查找时能命中前批 task 的交付物
  if (priorResults) {
    for (const [taskId, result] of priorResults) {
      results.set(taskId, { result })
      if (!batchTaskIds.has(taskId)) preloadedIds.push(taskId)
    }
  }

  // contract v1 §1.1: 构建 taskId -> {description, outputSchema} 元数据查找表
  // 本批任务自己的描述/schema 直接从 tasks 取，前批的从 priorTaskMeta 补
  const taskMetaMap = new Map<string, PriorTaskMeta>()
  for (const t of tasks) {
    taskMetaMap.set(t.id, { description: t.description, outputSchema: t.outputSchema })
  }
  if (priorTaskMeta) {
    for (const [taskId, meta] of priorTaskMeta) {
      if (!taskMetaMap.has(taskId)) taskMetaMap.set(taskId, meta)
    }
  }

  // Group tasks by batch for sequential execution (same batch parallel, different batch sequential)
  const batches = new Map<number, ScheduledTask[]>()
  for (const task of tasks) {
    const batch = batches.get(task.batch) || []
    batch.push(task)
    batches.set(task.batch, batch)
  }

  for (const [, batchTasks] of batches) {
    const settled = await Promise.allSettled(batchTasks.map(async (task, index) => {
      if (chatSessionId && isSessionCancelled(chatSessionId)) {
        throw new SessionCancelledError(chatSessionId)
      }
      const needsWrite = (task.declaredFiles?.length ?? 0) > 0 && !task.id.startsWith('verify-')
      const capablePool = needsWrite ? agents.filter(a => !isReadOnlyAgent(a)) : agents
      const fallbackPool = capablePool.length > 0 ? capablePool : agents
      const agent = agentMap.get(task.assignedAgent)
        || findBestAgent(task.description, fallbackPool)
        || fallbackPool[index % fallbackPool.length]
      if (!agent) return { taskId: task.id, result: '', sessionId: undefined }

      // Phase 2.9 能力调度硬门禁：派发前校验 contract.requiredTools ⊆ agent.allowedTools，
      // 严禁把写文件任务实际派发给只读角色。
      const dispatchContract = deriveTaskContractFromTask({
        id: task.id,
        description: task.description,
        declaredFiles: task.declaredFiles,
        outputSchema: task.outputSchema ?? null,
      })
      const capabilityCheck = validateTaskAssignment(dispatchContract, agent)
      if (!capabilityCheck.ok) {
        throw new Error(`CAPABILITY_MISMATCH: ${capabilityCheck.reason}`)
      }

      // 依赖任务的文本结果以 <dependency> 块形式注入（见下方 depBlocks 构造）
      let result = ''
      let capturedSessionId: string | undefined

      // Design decision #20: update Agent status per-session
      const agentId = agent.id
      await updateAgentSessionStatus(chatSessionId, agentId, agent.name, 'working')

      try {
        const platform = (agent.platform || 'claude-code') as AdapterConfig['platform']
        const taskWorkDir = workDirByTaskId?.get(task.id) || projectDir
        const adapter = createAdapter({ platform })
        const mcpConfig = chatSessionId
          ? buildMCPConfig(chatSessionId, agent.name, taskWorkDir || '')
          : undefined
        const toolsList = parseAgentTools(agent.tools)
        const systemPrompt = buildAgentSystemPrompt(agent.name, AGENT_BEHAVIOR_RULES, agent.systemPrompt)
        await adapter.connect({
          platform,
          workDir: taskWorkDir,
          model: agent.model || undefined,
          baseUrl: agent.baseUrl,
          apiKey: agent.apiKey,
          sessionId: task.sessionId || agent.sessionId,
          permissionMode: agent.permissionMode as AdapterConfig['permissionMode'],
          mcpConfig,
          agentId: agentId,
          chatSessionId: chatSessionId,
          // 与 executeSingleAgent 同口径：空/缺失 = 不限制；非空即 CLI 硬白名单
          allowedTools: toolsList.length > 0 ? toolsList : undefined,
          systemPrompt,
        })

        // ⚠️-C1 修复:外部内容拼进权威标签前必须 escapeContractTags
        // 防止 task.description / declaredFiles / upstream result 中的字面
        // </authoritative_input> </dependency> 闭合包装注入伪指令
        const safeDescription = escapeContractTags(task.description)
        const safeDeclaredFiles = task.declaredFiles?.map(f => escapeContractTags(f)) ?? []
        const schemaHint = task.outputSchema
          ? `\n\n[产出格式] 在最终回复末尾附上一个 \`\`\`json 代码块，字段必须包含：${escapeContractTags(task.outputSchema)}`
          : ''

        // P0: 注入文件约束，防止越界修改
        const fileConstraint = safeDeclaredFiles.length > 0
          ? `[任务边界] 只能修改: ${safeDeclaredFiles.join(', ')}。禁止修改其他文件。\n\n`
          : ''

        // contract v1 §1.1: 结构化注入依赖任务的交付物
        // 每个上游任务渲染成 <dependency name="..." output_schema="..."> ... </dependency>
        // 下游 LLM 看到的就是 orchestrator 决定让它看到的，不再自行选通道
        const depBlocks = task.dependencies
          .map(depId => {
            const upstreamResult = results.get(depId)?.result
            if (!upstreamResult) return ''
            const meta = taskMetaMap.get(depId)
            // ⚠️-C1 F4 修复:name 和 outputSchema 也来自架构师 LLM 输出,需要转义。
            // JSON.stringify 只转义引号和反斜杠,不转义 < > —— 仅靠它无法阻挡闭合标签注入
            const name = escapeContractTags(meta?.description ?? depId)
            const safeOutputSchema = meta?.outputSchema ? escapeContractTags(meta.outputSchema) : ''
            const schemaAttr = safeOutputSchema ? ` output_schema=${JSON.stringify(safeOutputSchema)}` : ''
            // ⚠️-C1: upstreamResult 来自上游 LLM,必须转义
            return `<dependency name=${JSON.stringify(name)}${schemaAttr}>\n${escapeContractTags(upstreamResult)}\n</dependency>`
          })
          .filter(Boolean)
        const depPrefix = depBlocks.length > 0 ? depBlocks.join('\n\n') + '\n\n' : ''

        // contract v1 §1.3 P0 (动作 8): 用 <authoritative_input> 包装权威输入
        // 告知 LLM:以下内容是 orchestrator 注入的当前权威输入,与历史冲突时以此为准
        // CLI 历史在 prompt 之前由 --resume 拼接,本包装放在历史之后,利用 LLM 末尾注意力偏向引导
        const AUTHORITATIVE_HEADER =
          '<authoritative_input>\n' +
          '以下是 orchestrator 本轮注入的权威输入(依赖产出 + 任务边界 + 任务描述)。\n' +
          '如与你之前会话历史冲突,**以下内容为准**,历史记录作废。\n\n'
        const AUTHORITATIVE_FOOTER = '\n</authoritative_input>'
        const innerPrompt = depPrefix + fileConstraint + safeDescription + schemaHint
        let prompt = AUTHORITATIVE_HEADER + innerPrompt + AUTHORITATIVE_FOOTER

        // 通用 prompt 截断保护:超过上限时按比例截掉 depPrefix(保留 fileConstraint + 任务描述 + 权威包装完整)
        const MAX_PROMPT_LEN = 4000
        const wrapperLen = AUTHORITATIVE_HEADER.length + AUTHORITATIVE_FOOTER.length
        if (prompt.length > MAX_PROMPT_LEN && depPrefix) {
          const tailLen = (fileConstraint + safeDescription).length
          const allowedDepLen = Math.max(0, MAX_PROMPT_LEN - tailLen - wrapperLen)
          const truncatedDep = depPrefix.slice(0, allowedDepLen)
          const truncationNote = allowedDepLen < depPrefix.length
            ? '\n[...依赖内容已截断...]\n\n'
            : ''
          prompt = AUTHORITATIVE_HEADER + truncatedDep + truncationNote + fileConstraint + safeDescription + AUTHORITATIVE_FOOTER
          console.warn(`[executeTaskBatch] 依赖块已截断: ${depPrefix.length} -> ${truncatedDep.length} 字符`)
        }

        try {
          for await (const chunk of withTimeout(
            adapter.send({
              prompt,
              context: '',  // 不传 context，CLI 通过 session 恢复管理历史
              systemPrompt,
            }),
            TIMEOUT.AGENT_TASK,
            {
              onTimeout: async () => {
                // ❌-1 修复:用 adapter.getSpawnConfig() 拿权威完整 config 杀进程
                const spawnConfig = adapter.getSpawnConfig()
                if (spawnConfig) {
                  await processRegistry.gracefulKillEntry(adapter.getRegistryKey(), spawnConfig)
                } else {
                  // send 还没进 spawn 阶段(adapter 未真正起进程),无需杀
                  console.warn(`[orchestrator/executeTaskBatch] onTimeout: adapter.getSpawnConfig() returned null, no process to kill`)
                }
              }
            },
          )) {
            if (chunk.type === 'session') {
              capturedSessionId = chunk.content
            } else if (chunk.type === 'text') {
              result += chunk.content
            }
            // error chunk 不拼入 result，只通过 onChunk 发送给前端
            onChunk(task.id, chunk)
          }
        } finally {
          await adapter.close()
        }
      } finally {
        await updateAgentSessionStatus(chatSessionId, agentId, agent.name, 'idle')
      }

      // ISSUE-027 收口（第三堆积点，行为回归审查 🟡）：CLI 合成错误文本不当任务交付物——
      // throw 落进 allSettled → failedTaskIds/failedTaskReasons 管道（零新结构），
      // 任务标失败而非 completed，防止错误文本经 result → 依赖注入/审查继续消费
      if (looksLikeCliSyntheticError(result)) {
        throw new Error(`[CLI 合成错误拦截] ${result.trim().slice(0, 200)}`)
      }

      // Guard: empty response
      if (!result.trim()) result = EMPTY_RESPONSE

      return { taskId: task.id, result, sessionId: capturedSessionId }
    }))

    // Write current batch results immediately so next batch can read dependencies
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i]
      const taskId = batchTasks[i].id
      if (s.status === 'fulfilled' && s.value) {
        results.set(s.value.taskId, { result: s.value.result, sessionId: s.value.sessionId })
      } else {
        failedTaskIds.push(taskId)
        // ISSUE-011 F1: 把 rejection reason 记下来,不再静默丢弃
        failedTaskReasons[taskId] = s.status === 'rejected'
          ? reasonToString(s.reason)
          : '任务未产生结果'
      }
    }
  }

  return { results, preloadedIds, failedTaskIds, failedTaskReasons }
}

export async function executeSingleAgent(
  agent: { name: string; systemPrompt: string; platform: string; model?: string; baseUrl?: string; apiKey?: string; sessionId?: string; workDir?: string; permissionMode?: string; id?: string; tools?: string; rawSystemPrompt?: boolean },
  prompt: string,
  context: string,
  onChunk: (agentId: string, chunk: StreamChunk) => void,
  chatSessionId?: string,
  projectDir?: string,
  attachments?: TaskAttachment[]
): Promise<{ result: string; sessionId?: string }> {
  if (chatSessionId && isSessionCancelled(chatSessionId)) {
    throw new SessionCancelledError(chatSessionId)
  }
  const platform = (agent.platform || 'claude-code') as AdapterConfig['platform']

  // 解析工具配置（与 executeTaskBatch 共用同一口径）
  const toolsList = parseAgentTools(agent.tools)

  // 软引导：prompt 注入告知 LLM 可用工具（兜底）
  let effectivePrompt = prompt
  if (toolsList.length > 0) {
    effectivePrompt = `[可用工具: ${toolsList.join(', ')}]\n\n${prompt}`
  }

  // Design decision #20: update Agent status per-session
  await updateAgentSessionStatus(chatSessionId, agent.id, agent.name, 'working')

  try {
    const adapter = createAdapter({ platform })
    const mcpConfig = chatSessionId
      ? buildMCPConfig(chatSessionId, agent.name, projectDir || agent.workDir || '')
      : undefined
    const systemPrompt = agent.rawSystemPrompt
      ? agent.systemPrompt
      : buildAgentSystemPrompt(agent.name, AGENT_BEHAVIOR_RULES, agent.systemPrompt)
    await adapter.connect({
      platform,
      workDir: agent.workDir,
      model: agent.model || undefined,
      baseUrl: agent.baseUrl,
      apiKey: agent.apiKey,
      sessionId: agent.sessionId,
      permissionMode: agent.permissionMode as AdapterConfig['permissionMode'],
      mcpConfig,
      agentId: agent.id,
      chatSessionId: chatSessionId,
      allowedTools: toolsList.length > 0 ? toolsList : undefined,
      systemPrompt,
    })

    let result = ''
    let capturedSessionId: string | undefined
    try {
      for await (const chunk of withTimeout(
        adapter.send({
          prompt: effectivePrompt,
          context,
          systemPrompt,
          attachments,
        }),
        TIMEOUT.AGENT_TASK,
        {
          onTimeout: async () => {
            // ❌-1 修复:用 adapter.getSpawnConfig() 拿权威完整 config 杀进程
            const spawnConfig = adapter.getSpawnConfig()
            if (spawnConfig) {
              await processRegistry.gracefulKillEntry(adapter.getRegistryKey(), spawnConfig)
            } else {
              console.warn(`[orchestrator/executeSingleAgent] onTimeout: adapter.getSpawnConfig() returned null, no process to kill`)
            }
          }
        },
      )) {
        if (chunk.type === 'session') {
          capturedSessionId = chunk.content
        } else if (chunk.type === 'text') {
          result += chunk.content
        }
        // error chunk 不拼入 result，status chunk 也不拼入
        onChunk(agent.name, chunk)
      }
    } finally {
      await adapter.close()
    }

    // ISSUE-027 收口：CLI 合成错误（401 包装/"issue with the selected model"）是错误不是回复——
    // 上抛给调用方（isPermanentError 同族语义：配置类错误重试无意义），防错误文本被当 agent
    // 产出消费（09-27 聊天路径 HTTP 200 假成功的死相）。合成错误是单行短文本，正常长回复
    // 不受影响（looksLikeCliSyntheticError 内置 <300 长度上限）。
    if (looksLikeCliSyntheticError(result)) {
      throw new Error(`[CLI 合成错误拦截] ${result.trim().slice(0, 200)}`)
    }

    // Guard: empty response
    if (!result.trim()) {
      onChunk(agent.name, { type: 'text', content: EMPTY_RESPONSE })
      result = EMPTY_RESPONSE
    }

    return { result, sessionId: capturedSessionId }
  } finally {
    // Design decision #20: reset Agent status per-session
    await updateAgentSessionStatus(chatSessionId, agent.id, agent.name, 'idle')
  }
}

export async function runDiscussion(
  topic: string,
  agents: Array<{ name: string; systemPrompt: string; platform?: string; model?: string; baseUrl?: string; apiKey?: string }>,
  maxRounds: number = 3,
  onChunk: (agentName: string, chunk: StreamChunk) => void,
  chatSessionId?: string,
  workDir?: string
): Promise<string[]> {
  const opinions: string[] = []
  let cancelled = false
  // ACP connections require an absolute cwd. Chat callers pass the session
  // project/scratch directory; fall back to a dedicated scratch dir so the
  // discussion entry never falls back to the application source tree.
  const discussionWorkDir = workDir || join(tmpdir(), 'agenthub-discussion')
  mkdirSync(discussionWorkDir, { recursive: true })

  for (let round = 1; round <= maxRounds; round++) {
    if (cancelled) break
    for (const agent of agents) {
      if (chatSessionId && isSessionCancelled(chatSessionId)) {
        opinions.push('[讨论已停止]')
        cancelled = true
        break
      }
      const discussionPrompt = buildDiscussionPrompt(round, maxRounds, opinions.join('\n\n'), agent.name, topic)
      const combinedPrompt = `${discussionPrompt}\n\n请严格按照上述角色设定发言，控制在200字以内。`
      const systemPrompt = buildAgentSystemPrompt(agent.name, AGENT_BEHAVIOR_RULES, agent.systemPrompt)

      try {
        const platform = (agent.platform || 'claude-code') as AdapterConfig['platform']
        const adapter = createAdapter({ platform })
        // ISSUE-003 根本修复:讨论阶段不注入 MCP,物理隔离工具(Agent 只交换观点,不应读文件/查数据库)。
        // 进程级隔离必须显式保留:按 (chatSessionId, agent.name) 独立 registry key → 独立 CLI 进程。
        // 旧代码靠 mcpConfig 里的 AGENTHUB_AGENT_NAME 隐式区分进程,移除 MCP 后不显式传
        // agentId/chatSessionId 会让同凭证 Agent 全部撞进同一会话串话(pre-commit 审查 ❌ 修复)
        await adapter.connect({
          platform,
          workDir: discussionWorkDir,
          model: agent.model || undefined,
          baseUrl: agent.baseUrl,
          apiKey: agent.apiKey,
          chatSessionId,
          agentId: agent.name,
          systemPrompt,
        })

        let result = ''
        try {
          for await (const chunk of withTimeout(
            adapter.send({ prompt: combinedPrompt, systemPrompt }),
            TIMEOUT.DISCUSSION,
            {
              onTimeout: async () => {
                // ❌-1 修复:用 adapter.getSpawnConfig() 拿权威完整 config 杀进程
                const spawnConfig = adapter.getSpawnConfig()
                if (spawnConfig) {
                  await processRegistry.gracefulKillEntry(adapter.getRegistryKey(), spawnConfig)
                } else {
                  console.warn(`[orchestrator/runDiscussion] onTimeout: adapter.getSpawnConfig() returned null, no process to kill`)
                }
              }
            },
          )) {
            if (chunk.type === 'text') result += chunk.content
            onChunk(agent.name, chunk)
          }
        } finally {
          await adapter.close()
        }

        // ISSUE-027 收口：合成错误文本不当观点消费（同 executeSingleAgent 拦截语义）
        if (looksLikeCliSyntheticError(result)) {
          throw new Error(`[CLI 合成错误拦截] ${result.trim().slice(0, 200)}`)
        }
        opinions.push(`${agent.name}（第${round}轮）：${result || EMPTY_RESPONSE}`)
      } catch (err) {
        if (err instanceof TimeoutError) {
          console.error('[TIMEOUT] runDiscussion', agent.name, 'round', round)
        }
        // ISSUE-027 透传：真实错误文本进 skipMsg（09-27 全灭只剩「超时」二字的根治面）；
        // reasonToString 复用 ISSUE-011 F1 的序列化防线（行为回归审查 🟢）
        const skipMsg = err instanceof TimeoutError
          ? `[${agent.name} 讨论超时，已跳过]`
          : `[${agent.name} 讨论出错，已跳过：${reasonToString(err).slice(0, 160)}]`
        opinions.push(`${agent.name}（第${round}轮）：${skipMsg}`)
        onChunk(agent.name, { type: 'error', content: skipMsg })
      }
    }
  }

  return opinions
}

export function formatArchitectPlan(
  tasks: ScheduledTask[],
  agents: Array<{ name: string; expertise: string }>
): string {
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
