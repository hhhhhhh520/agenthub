import { prisma } from '@/lib/db'
import { detectCLIPlatform } from '@/lib/cli-detect'

const LEGACY_ORCHESTRATOR_KEYS = [
  'orchestrator_apiKey',
  'orchestrator_model',
  'orchestrator_baseUrl',
] as const

/**
 * 读取历史 AppConfig 中的 orchestrator_* 配置，仅用于首次迁移至 Agent(isOrchestrator=true)。
 * 不再隐式读取 CC-Switch，避免劫持本机原生 CLI 认证。
 */
export async function getOrchestratorConfig(): Promise<{ apiKey: string; model: string; baseUrl: string }> {
  const rows = await prisma.appConfig.findMany({
    where: { key: { in: [...LEGACY_ORCHESTRATOR_KEYS] } },
  })
  const config: Record<string, string> = {}
  for (const row of rows) {
    config[row.key] = row.value
  }

  return {
    apiKey: config.orchestrator_apiKey || '',
    model: config.orchestrator_model || '',
    baseUrl: config.orchestrator_baseUrl || '',
  }
}

/**
 * 确保 Orchestrator Agent 记录存在。
 * 首次调用时从历史 AppConfig 迁移旧配置到 Agent 记录；后续调用直接跳过。
 */
export async function ensureOrchestratorAgent(): Promise<void> {
  const existing = await prisma.agent.findFirst({ where: { isOrchestrator: true } })
  if (existing) return

  const config = await getOrchestratorConfig()
  const platform = detectCLIPlatform() || 'claude-code'

  try {
    await prisma.agent.create({
      data: {
        name: 'Orchestrator',
        expertise: '任务协调、智能编排、多Agent协作',
        systemPrompt: '你是 AgentHub 的 Orchestrator，负责任务协调和智能编排。',
        platform,
        model: config.model || '',
        baseUrl: config.baseUrl || '',
        apiKey: config.apiKey || '',
        isPreset: true,
        isOrchestrator: true,
        accentColor: '#3b82f6',
      },
    })
  } catch {
    // 唯一约束冲突（名称已存在），忽略
  }
}