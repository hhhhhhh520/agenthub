import {
  isSystemTask,
  splitTaskBoard,
  summarizeTasks,
  systemTaskTitle,
  taskDisplayTitle,
  type TaskBoardTask,
} from './task-board'
import { parseReviewState } from './u14/review'

export type BatchMilestoneState = 'completed' | 'running' | 'attention' | 'pending'

export interface BatchTaskBrief {
  id: string
  title: string
  status: string
  agentName?: string
  reviewStatus: string
  isSystem: boolean
}

export interface BatchMilestone {
  key: string
  label: string
  isSystem: boolean
  state: BatchMilestoneState
  total: number
  done: number
  running: number
  failed: number
  blocked: number
  pending: number
  acceptedCount: number
  pendingAcceptCount: number
  agentNames: string[]
  tasks: BatchTaskBrief[]
}

export interface ExecutionBroadcastSummary {
  shouldShow: boolean
  totalUserTasks: number
  doneUserTasks: number
  runningCount: number
  failedCount: number
  blockedCount: number
  pendingAcceptCount: number
  acceptedCount: number
  systemStatus: 'none' | 'pending' | 'running' | 'passed' | 'failed'
  allCompleted: boolean
  activeMilestones: BatchMilestone[]
  upcomingBatchCount: number
}

function resolveBatchState(counts: {
  total: number
  done: number
  running: number
  failed: number
  blocked: number
}): BatchMilestoneState {
  if (counts.failed > 0 || counts.blocked > 0) return 'attention'
  if (counts.running > 0) return 'running'
  if (counts.total > 0 && counts.done === counts.total) return 'completed'
  return 'pending'
}

function buildMilestone(
  key: string,
  label: string,
  isSystem: boolean,
  batchTasks: readonly TaskBoardTask[],
  agentNameById: Readonly<Record<string, string>>,
): BatchMilestone {
  const counts = summarizeTasks([...batchTasks])
  const agentSet = new Set<string>()
  let acceptedCount = 0
  let pendingAcceptCount = 0

  const tasks: BatchTaskBrief[] = batchTasks.map(task => {
    const agentName = task.assignedAgentId ? agentNameById[task.assignedAgentId] : undefined
    if (agentName) agentSet.add(agentName)
    const reviewStatus = parseReviewState(task.trace, { hasWorkspace: !!task.trace?.includes('review') })?.status || ''
    if (!isSystem && task.status === 'completed') {
      if (reviewStatus === 'accepted') acceptedCount += 1
      else if (reviewStatus === 'pending') pendingAcceptCount += 1
    }
    return {
      id: task.id,
      title: isSystem ? systemTaskTitle(task.description) : taskDisplayTitle(task.description, 68),
      status: task.status,
      agentName,
      reviewStatus,
      isSystem,
    }
  })

  return {
    key,
    label,
    isSystem,
    state: resolveBatchState(counts),
    total: counts.total,
    done: counts.done,
    running: counts.running,
    failed: counts.failed,
    blocked: counts.blocked,
    pending: counts.pending,
    acceptedCount,
    pendingAcceptCount,
    agentNames: [...agentSet],
    tasks,
  }
}

/**
 * 纯展示层派生「聊天区批次完成轻播报卡」所需数据：
 * - 复用 `splitTaskBoard` 拓扑分批逻辑，与右侧任务板、DAG 保持 100% 同源；
 * - 仅暴露已有进展（已完成/执行中/异常）的批次，未启动的后续批次折叠为计数，避免刷屏。
 */
export function buildExecutionBroadcast(
  tasks: readonly TaskBoardTask[],
  phase: string,
  agentNameById: Readonly<Record<string, string>> = {},
): ExecutionBroadcastSummary {
  if (tasks.length === 0) {
    return {
      shouldShow: false,
      totalUserTasks: 0,
      doneUserTasks: 0,
      runningCount: 0,
      failedCount: 0,
      blockedCount: 0,
      pendingAcceptCount: 0,
      acceptedCount: 0,
      systemStatus: 'none',
      allCompleted: false,
      activeMilestones: [],
      upcomingBatchCount: 0,
    }
  }

  const { batches, systemTasks } = splitTaskBoard([...tasks])
  const userMilestones = batches.map(({ batch, tasks: batchTasks }) =>
    buildMilestone(`batch-${batch}`, `第 ${batch + 1} 批`, false, batchTasks, agentNameById),
  )

  const systemMilestone = systemTasks.length > 0
    ? buildMilestone('system-verify', '系统校验', true, systemTasks, agentNameById)
    : null

  const allMilestones = systemMilestone ? [...userMilestones, systemMilestone] : userMilestones
  const activeMilestones = allMilestones.filter(m => m.state !== 'pending' || m.done > 0)
  const upcomingBatchCount = allMilestones.length - activeMilestones.length

  const userTasks = tasks.filter(t => !isSystemTask(t.description, t.id))
  const userCounts = summarizeTasks(userTasks)

  let pendingAcceptCount = 0
  let acceptedCount = 0
  for (const m of userMilestones) {
    pendingAcceptCount += m.pendingAcceptCount
    acceptedCount += m.acceptedCount
  }

  let systemStatus: ExecutionBroadcastSummary['systemStatus'] = 'none'
  if (systemMilestone) {
    if (systemMilestone.state === 'attention') systemStatus = 'failed'
    else if (systemMilestone.state === 'running') systemStatus = 'running'
    else if (systemMilestone.state === 'completed') systemStatus = 'passed'
    else systemStatus = 'pending'
  }

  const runningCount = allMilestones.reduce((sum, m) => sum + m.running, 0)
  const failedCount = allMilestones.reduce((sum, m) => sum + m.failed, 0)
  const blockedCount = allMilestones.reduce((sum, m) => sum + m.blocked, 0)
  const hasAnyProgress = activeMilestones.length > 0
  const shouldShow = hasAnyProgress || phase === 'execution' || phase === 'done'

  const allCompleted =
    userCounts.total > 0
    && userCounts.done === userCounts.total
    && runningCount === 0
    && failedCount === 0
    && blockedCount === 0
    && (systemStatus === 'none' || systemStatus === 'passed')

  return {
    shouldShow,
    totalUserTasks: userCounts.total,
    doneUserTasks: userCounts.done,
    runningCount,
    failedCount,
    blockedCount,
    pendingAcceptCount,
    acceptedCount,
    systemStatus,
    allCompleted,
    activeMilestones,
    upcomingBatchCount,
  }
}
