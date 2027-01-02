/**
 * Orchestrator credential resolution and structured LLM call gateway.
 */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { prisma } from '@/lib/db'
import { getOrchestratorConfig, ensureOrchestratorAgent } from '@/lib/app-config'
import { createAdapter, type AdapterConfig } from '../adapter'
import { processRegistry } from '../adapter/process-registry'
import { withTimeout, TIMEOUT } from './timeout'
import { readDecisionModelEnv, resolveDecisionLLMConfig, callDecisionLLM } from './decision-llm'

/**
 * 决策/结构化调用使用独立临时目录，避免 OpenCode 加载项目 AGENTS.md/CLAUDE.md，
 * 把“只输出 JSON”的决策器带偏成项目助手人格（U13 实测）。
 */
export const ANALYSIS_WORKDIR = join(tmpdir(), 'agenthub-analysis')

/**
 * 获取 Orchestrator Agent 配置。
 * Agent(isOrchestrator=true) 为唯一权威真相源；空 apiKey 代表走本机原生 CLI 认证，
 * 不再被历史 AppConfig 或 CC-Switch 隐式覆盖。
 */
export async function getOrchestratorAgent(): Promise<{
  platform: string
  model: string
  baseUrl: string
  apiKey: string
  id?: string
}> {
  await ensureOrchestratorAgent()

  const agent = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
  if (agent) {
    return { platform: agent.platform, model: agent.model, baseUrl: agent.baseUrl, apiKey: agent.apiKey, id: agent.id }
  }

  const config = await getOrchestratorConfig()
  return { platform: 'claude-code', ...config }
}

/**
 * ISSUE-028: 决策路由类结构化调用的快模型通道收口（getOrchestratorDecision）。
 * 设 AGENTHUB_DECISION_MODEL 即启用；未设返回 null（走原 adapter 路径）；
 * 调用失败直接上抛，不静默回落慢路径。
 */
export async function callDecisionLLMIfConfigured(
  systemPrompt: string,
  userPrompt: string,
  chatSessionId?: string,
): Promise<string | null> {
  const model = readDecisionModelEnv()
  if (!model) return null
  const orch = await getOrchestratorAgent()
  const cfg = resolveDecisionLLMConfig(model, orch)
  if (!cfg) return null
  return callDecisionLLM(cfg, systemPrompt, userPrompt, chatSessionId)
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
    for await (const chunk of withTimeout(adapter.send({ prompt: userPrompt }), TIMEOUT.LLM_CALL, {
      onTimeout: async () => {
        const key = adapter.getRegistryKey()
        if (key) await processRegistry.terminateByKey(key)
      },
    })) {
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
