import type { TaskBoardTask } from './task-board'

export interface LiveToolCallRecord {
  id: string
  agentId: string
  toolName: string
  toolInput?: Record<string, unknown>
  toolResult?: string
  status: 'running' | 'completed' | string
}

export interface LiveActivitySnapshot {
  toolCalls: LiveToolCallRecord[]
  thinking: Record<string, string>
  streaming: Record<string, string>
}

export interface TaskLiveActivity {
  taskId: string
  runningTool: LiveToolCallRecord | null
  recentTools: LiveToolCallRecord[]
  thinkingTail: string
  streamingTail: string
}

const MAX_RECENT_TOOLS = 6
const MAX_PREVIEW_CHARS = 240

function clipTail(text: string | undefined, max = MAX_PREVIEW_CHARS): string {
  if (!text) return ''
  const normalized = text.trim()
  if (!normalized) return ''
  if (normalized.length <= max) return normalized
  return `…${normalized.slice(-max)}`
}

/**
 * 将工具调用参数压成一行高信号摘要（优先抽 command / file_path / path / pattern / query），
 * 供 DAG 实时透视面板与工具条直接展示，避免长段原始 JSON 刷屏。
 */
export function formatToolCallSummary(
  toolName: string,
  toolInput?: Record<string, unknown>,
  maxArgLen = 64,
): string {
  if (!toolInput || Object.keys(toolInput).length === 0) return toolName
  const priorityKeys = [
    'command',
    'cmd',
    'file_path',
    'filePath',
    'path',
    'filename',
    'pattern',
    'query',
    'url',
    'description',
  ]

  let valueText = ''
  for (const key of priorityKeys) {
    const v = toolInput[key]
    if (typeof v === 'string' && v.trim()) {
      valueText = v.replace(/\s+/g, ' ').trim()
      break
    }
  }
  if (!valueText) {
    for (const v of Object.values(toolInput)) {
      if (typeof v === 'string' && v.trim()) {
        valueText = v.replace(/\s+/g, ' ').trim()
        break
      }
    }
  }
  if (!valueText) return toolName
  const clipped = valueText.length > maxArgLen ? `${valueText.slice(0, maxArgLen - 1)}…` : valueText
  return `${toolName} · ${clipped}`
}

/**
 * 将 useChat 的实时流快照（toolCalls / thinking / streaming）精准绑定到 taskId：
 * - 执行阶段 u14-pipeline / pipeline 会以 `agentId: task.id` 发送实时帧（精确匹配）；
 * - 若事件携带的是角色名且该角色当前仅有 1 个运行中任务，也兼容归属到该任务。
 */
export function buildTaskLiveActivityMap(
  tasks: readonly TaskBoardTask[],
  snapshot: LiveActivitySnapshot | null | undefined,
  agentNameById?: ReadonlyMap<string, string>,
): Map<string, TaskLiveActivity> {
  const result = new Map<string, TaskLiveActivity>()
  if (!snapshot || tasks.length === 0) return result

  const taskIds = new Set(tasks.map(t => t.id))

  // 仅当某角色名在当前只有一个 running/reviewing 任务时，允许按角色名兜底归属
  const runningByAgentName = new Map<string, string[]>()
  if (agentNameById) {
    for (const task of tasks) {
      if (task.status !== 'in_progress' && task.status !== 'reviewing') continue
      const name = task.assignedAgentId ? agentNameById.get(task.assignedAgentId) : undefined
      if (!name) continue
      const list = runningByAgentName.get(name) ?? []
      list.push(task.id)
      runningByAgentName.set(name, list)
    }
  }

  const resolveTaskId = (rawAgentId: string): string | null => {
    if (taskIds.has(rawAgentId)) return rawAgentId
    const byName = runningByAgentName.get(rawAgentId)
    if (byName && byName.length === 1) return byName[0]
    return null
  }

  const toolsByTask = new Map<string, LiveToolCallRecord[]>()
  for (const tc of snapshot.toolCalls) {
    const tid = resolveTaskId(tc.agentId)
    if (!tid) continue
    const list = toolsByTask.get(tid) ?? []
    list.push(tc)
    toolsByTask.set(tid, list)
  }

  const thinkingByTask = new Map<string, string>()
  for (const [key, text] of Object.entries(snapshot.thinking)) {
    if (!text?.trim()) continue
    const tid = resolveTaskId(key)
    if (!tid) continue
    thinkingByTask.set(tid, text)
  }

  const streamingByTask = new Map<string, string>()
  for (const [key, text] of Object.entries(snapshot.streaming)) {
    if (!text?.trim()) continue
    const tid = resolveTaskId(key)
    if (!tid) continue
    streamingByTask.set(tid, text)
  }

  const touchedIds = new Set<string>([
    ...toolsByTask.keys(),
    ...thinkingByTask.keys(),
    ...streamingByTask.keys(),
  ])

  for (const taskId of touchedIds) {
    const tools = toolsByTask.get(taskId) ?? []
    let runningTool: LiveToolCallRecord | null = null
    for (let i = tools.length - 1; i >= 0; i--) {
      if (tools[i].status === 'running') {
        runningTool = tools[i]
        break
      }
    }
    const recentTools = tools.slice(-MAX_RECENT_TOOLS).reverse()
    result.set(taskId, {
      taskId,
      runningTool,
      recentTools,
      thinkingTail: clipTail(thinkingByTask.get(taskId)),
      streamingTail: clipTail(streamingByTask.get(taskId)),
    })
  }

  return result
}
