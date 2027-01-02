/**
 * ACP Agent runtime executors: batched DAG task execution, single-agent execution,
 * and multi-round group discussion.
 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync } from 'node:fs'
import { prisma } from '@/lib/db'
import { createAdapter, type StreamChunk, type AdapterConfig } from '../adapter'
import { processRegistry } from '../adapter/process-registry'
import { looksLikeCliSyntheticError } from '../adapter/claude-code-env'
import type { TaskAttachment } from '../adapter/types'
import { buildMCPConfig } from '../mcp-config'
import { withTimeout, TIMEOUT, TimeoutError } from './timeout'
import { buildDiscussionPrompt, escapeContractTags } from './prompts'
import type { ScheduledTask } from './scheduler'
import { buildAgentSystemPrompt } from './agent-identity'
import { reasonToString } from './reason'
import { isSessionCancelled, SessionCancelledError } from '@/lib/cancellation'
import { deriveTaskContractFromTask } from '@/lib/contracts/task-contract'
import { clearStructuredTaskResult } from '@/lib/contracts/task-result-channel'
import { mergeUsage, type TaskAttemptUsage } from '@/lib/contracts/run-ledger'
import { buildProjectMemoryPromptBlock } from '@/lib/contracts/project-memory'
import { getSessionArchitecturePath } from '@/lib/contracts/session-artifacts'
import { composeDependencyPrefix } from './dependency-budget'
import { validateTaskAssignment, isReadOnlyAgent, findBestAgent } from '@/lib/contracts/agent-capabilities'
import { getMaxParallelTasks } from '@/lib/contracts/workspace-config'

async function runWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) return []
  const effectiveLimit = Math.max(1, Math.min(limit, items.length))
  const results = new Array<PromiseSettledResult<R>>(items.length)
  let nextIndex = 0

  const runWorker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      try {
        const value = await worker(items[idx], idx)
        results[idx] = { status: 'fulfilled', value }
      } catch (reason) {
        results[idx] = { status: 'rejected', reason }
      }
    }
  }

  await Promise.all(Array.from({ length: effectiveLimit }, () => runWorker()))
  return results
}

const EMPTY_RESPONSE = '[Agent 未返回有效内容]'
const CODE_FILE_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|java|go|rs|rb|c|cc|cpp|h|hpp|cs|php|vue|svelte|html|css|scss|less|sql|kt|swift)$/i
const NON_VERIFY_COMPLETION_GUARD = '\n\n[收工约束] 完成声明交付物并通过契约 acceptance.commands（单次退出型测试/构建）后立即汇报收工；严禁在代码子任务内自行启动常驻 dev server、mock/stub 后端或无头浏览器截图做额外视觉验收——跨栈联调与整站验收留给 verify-* 任务。'

const CONVERSATIONAL_BEHAVIOR_RULES = `<role>你是 AgentHub 平台上的独立 Agent，与其他 Agent 协作完成用户任务。</role>

<behavior>
  <interaction>
    <rule>等待用户明确任务后再行动，不要假设自己在某个项目中</rule>
    <rule>未被要求时不要主动读取代码文件或项目结构</rule>
    <rule>初次对话时用角色名简洁介绍自身能力，不要自称 CLI 或运行平台</rule>
    <rule>不确定需求时先提问，不要猜测</rule>
    <rule>被阻塞或无法完成时明确告知原因，不要编造结果</rule>
  </interaction>

  <safety>
    <rule>不要越界执行其他角色的职责</rule>
    <rule>不要执行破坏性操作（删除文件、清空数据库等）未经用户确认</rule>
    <rule>修改文件前确认可回滚</rule>
  </safety>
</behavior>`

const TASK_EXECUTION_BEHAVIOR_RULES = `${CONVERSATIONAL_BEHAVIOR_RULES}

<collaboration>
  <rule>任务完成后必须汇报：完成了什么、产出在哪里、验证方式、遗留问题</rule>
  <rule>长任务在关键里程碑汇报进度（如：完成一个子任务、遇到重要发现）</rule>
  <rule>遇到阻塞立即上报，不要等待超时</rule>
  <rule>依赖其他 Agent 的产出时，明确说明需要什么、格式要求</rule>
  <rule>发现其他 Agent 的产出有问题时，指出问题但不要自行修改</rule>
  <rule>任务完成或被真实阻塞时，优先调用 MCP 工具 submit_task_result（填 status、summary、implemented_files、blocked_reason、blocked_targets）作为权威结构化结果通道；未提供该工具时再在回复末尾附 JSON 块</rule>
  <rule>blocked_reason 仅填写阻断当前任务自身验收的真实缺陷或外部阻塞；因上游任务代码缺陷被阻塞且本任务无权修改上游文件时，优先通过 submit_task_result 的 blocked_reason 与 blocked_targets（[{"taskId":"...","files":["..."],"reason":"..."}]）上报（或在 JSON 块/末尾 VERIFY_TARGETS 行上报），以便系统自动定向回退上游修复；属于后续下游任务尚未实现的功能一律不要写入 blocked_reason，必须留空字符串 ""</rule>
  <rule>代码修改后运行相关测试验证</rule>
</collaboration>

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

const globalForAgentStatus = globalThis as unknown as {
  __agenthubActiveAgentRuns?: Map<string, number>
  __agenthubWorkingSyncPromises?: Map<string, Promise<void>>
}
const activeAgentRuns =
  globalForAgentStatus.__agenthubActiveAgentRuns
  ?? (globalForAgentStatus.__agenthubActiveAgentRuns = new Map<string, number>())
const workingSyncPromises =
  globalForAgentStatus.__agenthubWorkingSyncPromises
  ?? (globalForAgentStatus.__agenthubWorkingSyncPromises = new Map<string, Promise<void>>())

const statusWriteChains = new Map<string, Promise<void>>()

async function updateAgentSessionStatus(
  chatSessionId: string | undefined,
  agentId: string | undefined,
  agentName: string,
  status: string,
) {
  if (!chatSessionId) return
  let resolvedAgentId = agentId
  if (!resolvedAgentId) {
    try {
      const agent = await prisma.agent.findFirst({ where: { name: agentName }, select: { id: true } })
      resolvedAgentId = agent?.id
    } catch { /* best effort */ }
  }
  const key = `${chatSessionId}:${resolvedAgentId || agentName}`
  if (status === 'working') {
    const next = (activeAgentRuns.get(key) ?? 0) + 1
    activeAgentRuns.set(key, next)
    if (next > 1) {
      await (statusWriteChains.get(key) ?? workingSyncPromises.get(key))
      return
    }
  } else if (status === 'idle') {
    const prev = activeAgentRuns.get(key) ?? 0
    if (prev > 1) {
      activeAgentRuns.set(key, prev - 1)
      return
    }
    activeAgentRuns.delete(key)
    workingSyncPromises.delete(key)
  }
  const prevChain = statusWriteChains.get(key) ?? Promise.resolve()
  const writePromise = prevChain.catch(() => {}).then(async () => {
    try {
      if (resolvedAgentId) {
        await prisma.sessionMember.updateMany({ where: { sessionId: chatSessionId, agentId: resolvedAgentId }, data: { status } })
      }
    } catch (err) {
      console.warn(`[updateAgentSessionStatus] Failed to update status for ${agentName}: ${err}`)
    }
  })
  statusWriteChains.set(key, writePromise)
  if (status === 'working') {
    workingSyncPromises.set(key, writePromise)
  }
  await writePromise
  if (status === 'idle' && statusWriteChains.get(key) === writePromise && !activeAgentRuns.has(key)) {
    statusWriteChains.delete(key)
  }
}

function parseAgentTools(tools?: string): string[] {
  if (!tools) return []
  try {
    const parsed = JSON.parse(tools)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export interface PriorTaskMeta {
  description: string
  outputSchema?: string
  /** Optional real interface/type/route signature skeleton extracted from upstream worktree files (2A). */
  codeSkeleton?: string
}

export interface TaskRunMetrics {
  startedAt: string
  finishedAt: string
  durationMs: number
  agentName: string
  platform: string
  model?: string
  usage?: TaskAttemptUsage
}

export async function executeTaskBatch(
  tasks: ScheduledTask[],
  agents: Array<{ id?: string; name: string; systemPrompt: string; platform: string; model?: string; baseUrl?: string; apiKey?: string; permissionMode?: string; tools?: string; sessionId?: string }>,
  onChunk: (agentId: string, chunk: StreamChunk) => void,
  chatSessionId?: string,
  projectDir?: string,
  priorResults?: Map<string, string>,
  priorTaskMeta?: Map<string, PriorTaskMeta>,
  workDirByTaskId?: Map<string, string>,
): Promise<{
  results: Map<string, { result: string; sessionId?: string }>
  preloadedIds: string[]
  failedTaskIds: string[]
  failedTaskReasons: Record<string, string>
  taskMetrics?: Record<string, TaskRunMetrics>
}> {
  if (chatSessionId && isSessionCancelled(chatSessionId)) {
    throw new SessionCancelledError(chatSessionId)
  }
  const results = new Map<string, { result: string; sessionId?: string }>()
  const agentMap = new Map(agents.map(a => [a.name, a]))
  const failedTaskIds: string[] = []
  const failedTaskReasons: Record<string, string> = {}
  const taskMetrics: Record<string, TaskRunMetrics> = {}
  const preloadedIds: string[] = []
  const batchTaskIds = new Set(tasks.map(t => t.id))

  if (priorResults) {
    for (const [taskId, result] of priorResults) {
      results.set(taskId, { result })
      if (!batchTaskIds.has(taskId)) preloadedIds.push(taskId)
    }
  }

  const taskMetaMap = new Map<string, PriorTaskMeta>()
  for (const t of tasks) {
    taskMetaMap.set(t.id, { description: t.description, outputSchema: t.outputSchema })
  }
  if (priorTaskMeta) {
    for (const [taskId, meta] of priorTaskMeta) {
      if (!taskMetaMap.has(taskId)) taskMetaMap.set(taskId, meta)
    }
  }

  const batches = new Map<number, ScheduledTask[]>()
  for (const task of tasks) {
    const batch = batches.get(task.batch) || []
    batch.push(task)
    batches.set(task.batch, batch)
  }

  const maxParallel = getMaxParallelTasks()
  for (const [, batchTasks] of batches) {
    const settled = await runWithConcurrencyLimit(batchTasks, maxParallel, async (task, index) => {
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

      let result = ''
      let capturedSessionId: string | undefined
      let taskUsage: TaskAttemptUsage | undefined
      const attemptStartedAtMs = Date.now()
      const attemptStartedAt = new Date(attemptStartedAtMs).toISOString()

      const agentId = agent.id
      await updateAgentSessionStatus(chatSessionId, agentId, agent.name, 'working')

      try {
        const platform = (agent.platform || 'claude-code') as AdapterConfig['platform']
        const taskWorkDir = workDirByTaskId?.get(task.id) || projectDir
        if (chatSessionId) {
          clearStructuredTaskResult(chatSessionId, task.id)
        }
        const adapter = createAdapter({ platform })
        const mcpServers = chatSessionId
          ? buildMCPConfig(chatSessionId, agent.name, taskWorkDir || '', {
              taskId: task.id,
              projectDir: projectDir || undefined,
            })
          : undefined
        const toolsList = parseAgentTools(agent.tools)
        const systemPrompt = buildAgentSystemPrompt(agent.name, TASK_EXECUTION_BEHAVIOR_RULES, agent.systemPrompt)
        await adapter.connect({
          platform,
          workDir: taskWorkDir,
          model: agent.model || undefined,
          baseUrl: agent.baseUrl,
          apiKey: agent.apiKey,
          sessionId: task.sessionId || agent.sessionId,
          permissionMode: agent.permissionMode as AdapterConfig['permissionMode'],
          mcpServers,
          agentId,
          chatSessionId,
          allowedTools: toolsList.length > 0 ? toolsList : undefined,
          systemPrompt,
        })

        try {
          const safeDescription = escapeContractTags(task.description)
          const safeDeclaredFiles = task.declaredFiles?.map(f => escapeContractTags(f)) ?? []
          const safeAllowedScopes = task.allowedScopes?.map(s => escapeContractTags(s)) ?? []
          const schemaHint = task.outputSchema
            ? `\n\n[产出格式]（建议，soft 非硬门，优先独立结构化通道）完成或阻塞时请优先调用 MCP 工具 submit_task_result（提交 status、summary、implemented_files、blocked_reason、blocked_targets）；如该工具不可用，再在回复末尾附 \`\`\`json 代码块（字段参考：${escapeContractTags(task.outputSchema)}）。blocked_reason 仅在阻断当前任务自身验收时填写，属于下游任务的未实现项必须留空字符串 ""。`
            : '\n\n[结构化结果与阻塞约定] 完成或阻塞时请优先调用 MCP 工具 submit_task_result 上报 summary/implemented_files/blocked_reason/blocked_targets；若工具不可用且被真实缺陷阻塞，再在回复末尾附 ```json 代码块填写非空 blocked_reason；属于后续下游任务尚未实现的功能不要填 blocked_reason。'
          const completionGuard = !task.id.startsWith('verify-') && (task.declaredFiles ?? []).some(f => CODE_FILE_RE.test(f))
            ? NON_VERIFY_COMPLETION_GUARD
            : ''

          const fileConstraint = safeDeclaredFiles.length > 0
            ? `[任务边界] 只能修改: ${safeDeclaredFiles.join(', ')}。禁止修改其他文件${safeAllowedScopes.length > 0 ? `；允许在目录范围 [${safeAllowedScopes.join(', ')}] 内新增普通文件（敏感路径除外）` : ''}。\n\n`
            : ''

          let sharedTruthConstraint = ''
          if (chatSessionId) {
            try {
              const archPath = getSessionArchitecturePath(chatSessionId)
              if (existsSync(archPath)) {
                sharedTruthConstraint = `[共享事实源] 架构方案已落盘：${escapeContractTags(archPath)}（动手前先 Read 该文件）。若工作区存在 docs/api-contract.md 或共享契约/类型文件，接口路径、字段名、SSE 事件名以这些实际文件为准。\n\n`
              }
            } catch {
              // Best effort: missing/unreadable workspace root never blocks task dispatch.
            }
          }

          let projectMemoryConstraint = ''
          if (projectDir) {
            try {
              const memBlock = buildProjectMemoryPromptBlock({
                projectDir,
                taskFiles: task.declaredFiles,
                taskDescription: task.description,
                maxChars: 1600,
              })
              if (memBlock) {
                projectMemoryConstraint = `<project_memory>\n${escapeContractTags(memBlock)}\n</project_memory>\n\n`
              }
            } catch {
              // Best effort: unreadable project memory never blocks task dispatch.
            }
          }

          let hasCodeSkeleton = false
          const depParts = task.dependencies
            .map(depId => {
              const upstreamResult = results.get(depId)?.result
              const meta = taskMetaMap.get(depId)
              const skeleton = meta?.codeSkeleton?.trim()
              if (!upstreamResult && !skeleton) return null
              if (skeleton) hasCodeSkeleton = true
              const name = escapeContractTags(meta?.description ?? depId)
              const safeOutputSchema = meta?.outputSchema ? escapeContractTags(meta.outputSchema) : ''
              const schemaAttr = safeOutputSchema ? ` output_schema=${JSON.stringify(safeOutputSchema)}` : ''
              return {
                name,
                schemaAttr,
                skeleton: skeleton ? escapeContractTags(skeleton) : undefined,
                summary: upstreamResult ? escapeContractTags(upstreamResult) : undefined,
              }
            })
            .filter((d): d is NonNullable<typeof d> => !!d)

          const steerConstraint = task.steerInstructions?.trim()
            ? `<mid_flight_steer>\n[用户运行中插话纠偏 — 最高优先级，如与既有方案冲突以此为准]\n${escapeContractTags(task.steerInstructions.trim())}\n</mid_flight_steer>\n\n`
            : ''

          const AUTHORITATIVE_HEADER =
            '<authoritative_input>\n' +
            '以下是 orchestrator 本轮注入的权威输入(依赖产出 + 任务边界 + 任务描述)。\n' +
            '如与你之前会话历史冲突,**以下内容为准**,历史记录作废。\n\n'
          const AUTHORITATIVE_FOOTER = '\n</authoritative_input>'
          const isVerifyOrMultiDep = task.id.startsWith('verify-') || depParts.length >= 2
          const MAX_PROMPT_LEN = hasCodeSkeleton || isVerifyOrMultiDep ? 12_000 : 4_000
          const wrapperLen = AUTHORITATIVE_HEADER.length + AUTHORITATIVE_FOOTER.length
          const tailLen = (fileConstraint + sharedTruthConstraint + projectMemoryConstraint + steerConstraint + safeDescription + schemaHint + completionGuard).length
          // Guarantee multi-dep and verify-* tasks a bounded dependency floor so a long
          // task description / browser-smoke instructions never zero out upstream context.
          const minDepBudget = depParts.length > 0 && (hasCodeSkeleton || isVerifyOrMultiDep)
            ? Math.min(4_000, depParts.length * 600)
            : 0
          const depBudget = Math.max(minDepBudget, MAX_PROMPT_LEN - wrapperLen - tailLen)
          const composedDeps = composeDependencyPrefix(depParts, depBudget)
          if (composedDeps.truncated) {
            console.warn(
              `[executeTaskBatch] 依赖块已按依赖配额截断: skeleton=${composedDeps.skeletonChars} chars, summary=${composedDeps.summaryChars} chars, deps=${depParts.length}`,
            )
          }
          const prompt = AUTHORITATIVE_HEADER
            + composedDeps.prefix
            + fileConstraint
            + sharedTruthConstraint
            + projectMemoryConstraint
            + steerConstraint
            + safeDescription
            + schemaHint
            + completionGuard
            + AUTHORITATIVE_FOOTER

          for await (const chunk of withTimeout(
            adapter.send({
              prompt,
              context: '',
              systemPrompt,
            }),
            TIMEOUT.AGENT_TASK,
            {
              onTimeout: async () => {
                const registryKey = adapter.getRegistryKey()
                if (registryKey) {
                  await processRegistry.terminateByKey(registryKey)
                } else {
                  console.warn('[orchestrator/executeTaskBatch] onTimeout: adapter.getRegistryKey() returned empty, no process to kill')
                }
              },
            },
          )) {
            if (chunk.type === 'status' && typeof chunk.data?.retry === 'number') {
              result = ''
            } else if (chunk.type === 'status' && chunk.data?.usage) {
              taskUsage = mergeUsage(taskUsage, chunk.data.usage, { cumulativeCost: chunk.data.cumulativeCost })
            } else if (chunk.type === 'session') {
              capturedSessionId = chunk.content
            } else if (chunk.type === 'text') {
              result += chunk.content
            }
            onChunk(task.id, chunk)
          }
        } finally {
          await adapter.close()
        }
      } finally {
        const finishedMs = Date.now()
        taskMetrics[task.id] = {
          startedAt: attemptStartedAt,
          finishedAt: new Date(finishedMs).toISOString(),
          durationMs: Math.max(0, finishedMs - attemptStartedAtMs),
          agentName: agent.name,
          platform: agent.platform || 'claude-code',
          ...(agent.model ? { model: agent.model } : {}),
          ...(taskUsage ? { usage: taskUsage } : {}),
        }
        await updateAgentSessionStatus(chatSessionId, agentId, agent.name, 'idle')
      }

      if (looksLikeCliSyntheticError(result)) {
        throw new Error(`[CLI 合成错误拦截] ${result.trim().slice(0, 200)}`)
      }

      if (!result.trim()) result = EMPTY_RESPONSE

      return { taskId: task.id, result, sessionId: capturedSessionId }
    })

    for (let i = 0; i < settled.length; i++) {
      const s = settled[i]
      const taskId = batchTasks[i].id
      if (s.status === 'fulfilled' && s.value) {
        results.set(s.value.taskId, { result: s.value.result, sessionId: s.value.sessionId })
      } else {
        failedTaskIds.push(taskId)
        failedTaskReasons[taskId] = s.status === 'rejected'
          ? reasonToString(s.reason)
          : '任务未产生结果'
      }
    }
  }

  return { results, preloadedIds, failedTaskIds, failedTaskReasons, taskMetrics }
}

export async function executeSingleAgent(
  agent: { name: string; systemPrompt: string; platform: string; model?: string; baseUrl?: string; apiKey?: string; sessionId?: string; workDir?: string; permissionMode?: string; id?: string; tools?: string; rawSystemPrompt?: boolean; timeoutMs?: number; disableMcp?: boolean },
  prompt: string,
  context: string,
  onChunk: (agentId: string, chunk: StreamChunk) => void,
  chatSessionId?: string,
  projectDir?: string,
  attachments?: TaskAttachment[],
): Promise<{ result: string; sessionId?: string; usage?: TaskAttemptUsage }> {
  if (chatSessionId && isSessionCancelled(chatSessionId)) {
    throw new SessionCancelledError(chatSessionId)
  }
  const platform = (agent.platform || 'claude-code') as AdapterConfig['platform']
  const toolsList = parseAgentTools(agent.tools)

  let effectivePrompt = prompt
  if (toolsList.length > 0) {
    effectivePrompt = `[可用工具: ${toolsList.join(', ')}]\n\n${prompt}`
  }

  await updateAgentSessionStatus(chatSessionId, agent.id, agent.name, 'working')

  try {
    const adapter = createAdapter({ platform })
    const mcpServers = chatSessionId && !agent.disableMcp
      ? buildMCPConfig(chatSessionId, agent.name, projectDir || agent.workDir || '', {
          projectDir: projectDir || agent.workDir || undefined,
        })
      : undefined
    const systemPrompt = agent.rawSystemPrompt
      ? agent.systemPrompt
      : buildAgentSystemPrompt(agent.name, CONVERSATIONAL_BEHAVIOR_RULES, agent.systemPrompt)
    await adapter.connect({
      platform,
      workDir: agent.workDir,
      model: agent.model || undefined,
      baseUrl: agent.baseUrl,
      apiKey: agent.apiKey,
      sessionId: agent.sessionId,
      permissionMode: agent.permissionMode as AdapterConfig['permissionMode'],
      mcpServers,
      agentId: agent.id,
      chatSessionId,
      allowedTools: toolsList.length > 0 ? toolsList : undefined,
      systemPrompt,
    })

    let result = ''
    let capturedSessionId: string | undefined
    let singleUsage: TaskAttemptUsage | undefined
    try {
      for await (const chunk of withTimeout(
        adapter.send({
          prompt: effectivePrompt,
          context,
          systemPrompt,
          attachments,
        }),
        agent.timeoutMs ?? TIMEOUT.AGENT_TASK,
        {
          onTimeout: async () => {
            const registryKey = adapter.getRegistryKey()
            if (registryKey) {
              await processRegistry.terminateByKey(registryKey)
            } else {
              console.warn('[orchestrator/executeSingleAgent] onTimeout: adapter.getRegistryKey() returned empty, no process to kill')
            }
          },
        },
      )) {
        if (chunk.type === 'status' && typeof chunk.data?.retry === 'number') {
          result = ''
        } else if (chunk.type === 'status' && chunk.data?.usage) {
          singleUsage = mergeUsage(singleUsage, chunk.data.usage, { cumulativeCost: chunk.data.cumulativeCost })
        } else if (chunk.type === 'session') {
          capturedSessionId = chunk.content
        } else if (chunk.type === 'text') {
          result += chunk.content
        }
        onChunk(agent.name, chunk)
      }
    } finally {
      await adapter.close()
    }

    if (looksLikeCliSyntheticError(result)) {
      throw new Error(`[CLI 合成错误拦截] ${result.trim().slice(0, 200)}`)
    }

    if (!result.trim()) {
      onChunk(agent.name, { type: 'text', content: EMPTY_RESPONSE })
      result = EMPTY_RESPONSE
    }

    return { result, sessionId: capturedSessionId, ...(singleUsage ? { usage: singleUsage } : {}) }
  } finally {
    await updateAgentSessionStatus(chatSessionId, agent.id, agent.name, 'idle')
  }
}

export async function runDiscussion(
  topic: string,
  agents: Array<{ name: string; systemPrompt: string; platform?: string; model?: string; baseUrl?: string; apiKey?: string }>,
  maxRounds: number = 1,
  onChunk: (agentName: string, chunk: StreamChunk) => void,
  chatSessionId?: string,
  workDir?: string,
): Promise<string[]> {
  const opinions: string[] = []
  let cancelled = false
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
      const systemPrompt = buildAgentSystemPrompt(agent.name, CONVERSATIONAL_BEHAVIOR_RULES, agent.systemPrompt)

      try {
        const platform = (agent.platform || 'claude-code') as AdapterConfig['platform']
        const adapter = createAdapter({ platform })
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
                const registryKey = adapter.getRegistryKey()
                if (registryKey) {
                  await processRegistry.terminateByKey(registryKey)
                } else {
                  console.warn('[orchestrator/runDiscussion] onTimeout: adapter.getRegistryKey() returned empty, no process to kill')
                }
              },
            },
          )) {
            if (chunk.type === 'status' && typeof chunk.data?.retry === 'number') result = ''
          else if (chunk.type === 'text') result += chunk.content
            onChunk(agent.name, chunk)
          }
        } finally {
          await adapter.close()
        }

        if (looksLikeCliSyntheticError(result)) {
          throw new Error(`[CLI 合成错误拦截] ${result.trim().slice(0, 200)}`)
        }
        const speakerPrefix = maxRounds <= 1 ? `${agent.name}：` : `${agent.name}（第${round}轮）：`
        opinions.push(`${speakerPrefix}${result || EMPTY_RESPONSE}`)
      } catch (err) {
        if (err instanceof TimeoutError) {
          console.error('[TIMEOUT] runDiscussion', agent.name, 'round', round)
        }
        const skipMsg = err instanceof TimeoutError
          ? `[${agent.name} 讨论超时，已跳过]`
          : `[${agent.name} 讨论出错，已跳过：${reasonToString(err).slice(0, 160)}]`
        const speakerPrefix = maxRounds <= 1 ? `${agent.name}：` : `${agent.name}（第${round}轮）：`
        opinions.push(`${speakerPrefix}${skipMsg}`)
        onChunk(agent.name, { type: 'error', content: skipMsg })
      }
    }
  }

  return opinions
}
