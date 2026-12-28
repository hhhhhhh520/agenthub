/**
 * 消息「重新生成」资格判定与前序用户提问解析（纯函数，客户端与服务端共用）。
 */

export interface RegenerableMessageLike {
  id: string
  role: string
  rawContent: string
  taskId?: string | null
  agentId?: string | null
  createdAt?: string | Date
}

const PLAN_MARKER = '计划编号：plan-'

/**
 * 强绑定状态机 / 任务契约的消息不可通过聊天重新生成原地覆写，
 * 避免聊天文本与数据库 Task / TaskContract 脱节。
 */
export function isNonRegenerableMessage(msg: Pick<RegenerableMessageLike, 'rawContent' | 'taskId'>): boolean {
  if (msg.taskId && msg.taskId.trim()) return true
  const text = msg.rawContent || ''
  if (text.includes(PLAN_MARKER)) return true
  if (text.startsWith('[系统验证任务]')) return true
  return false
}

export interface RegenerateResolvedInput {
  prompt: string
  context: string
  sourceMessageId?: string
}

/**
 * 从会话消息历史中回溯目标消息之前最近的一条用户消息作为重新生成的真实提问，
 * 并将更早的历史摘要为上下文；找不到时兼容回退为原消息内容。
 */
export function resolveRegenerateInput(
  original: RegenerableMessageLike,
  historyAsc: RegenerableMessageLike[] | null | undefined,
): RegenerateResolvedInput {
  const safeHistory = Array.isArray(historyAsc) ? historyAsc : []
  const idx = safeHistory.findIndex(m => m.id === original.id)
  const preceding = idx >= 0 ? safeHistory.slice(0, idx) : safeHistory

  let lastUserIndex = -1
  for (let i = preceding.length - 1; i >= 0; i--) {
    if (preceding[i].role === 'user' && preceding[i].rawContent.trim()) {
      lastUserIndex = i
      break
    }
  }

  if (lastUserIndex < 0) {
    return { prompt: original.rawContent, context: '' }
  }

  const userMsg = preceding[lastUserIndex]
  const prior = preceding.slice(Math.max(0, lastUserIndex - 12), lastUserIndex)
  const context = prior
    .filter(m => m.role !== 'system' && m.rawContent.trim())
    .map(m => {
      const speaker = m.role === 'user' ? '用户' : (m.agentId || 'Orchestrator')
      const body = m.rawContent.length > 600 ? `${m.rawContent.slice(0, 600)}…` : m.rawContent
      return `[${speaker}]: ${body}`
    })
    .join('\n\n')

  return {
    prompt: userMsg.rawContent,
    context,
    sourceMessageId: userMsg.id,
  }
}
