import { prisma } from '@/lib/db'
import type { Prisma } from '@/generated/prisma/client'

/**
 * contract v1 §1.3（动作 7）/ redo（❌-2）共用的 cliSessionId 统一失效入口
 * （roadmap §2.4：此前 6 处散点两表同写靠人肉复制，曾两次出一致性风险 ⚠️-C2/F3/F10）。
 *
 * 语义：推翻 agent 的既有 CLI 会话——Task.cliSessionId 与该 agent 的
 * SessionMember.cliSessionId 在同一事务内清空，下次执行强制起新 CLI session，
 * 不携带失败/被推翻的角色记忆。两表同写包事务，防中间崩溃产生半残
 * （task 清了 member 没清 → 下次 fallback 拿到脏 sessionId，护栏失效）。
 *
 * §3.2（generation CAS）：expectedFrom 前置状态条件——仅当 task 当前 status 匹配才执行，
 * 防僵尸流（SSE 超时 / abort 释放锁后后台续跑）的晚到失效写覆盖新流已推进的状态
 * （如新流已把任务 redo 后推进，旧流的纠偏退回又把它拉回 pending）。条件不匹配时
 * applied:false，调用方据此弃权；member 清空仍执行（清空方向 fail-safe 无害）。
 * 缺省（不传 expectedFrom）保持旧行为：无条件清。
 *
 * 不含进程管理：三条调用路径（redo 重置 / 敏感失败 / 纠偏退回）发生时 agent
 * 进程均已退出（结果处理阶段）；杀活跃进程属 process-registry 职责，不在此处。
 */
export interface InvalidateCliSessionEntry {
  taskId: string
  sessionId: string
  agentId?: string | null
  /** 与 cliSessionId: null 一并写入 Task 的附加字段（各调用方语义不同） */
  taskData?: Prisma.TaskUpdateInput
  /** §3.2 状态前置条件：仅当 task 当前 status 匹配才执行（缺省 = 不加条件，兼容旧语义） */
  expectedFrom?: string | string[]
}

export async function invalidateCliSession(opts: InvalidateCliSessionEntry): Promise<{ applied: boolean }> {
  const { taskId, sessionId, agentId, taskData, expectedFrom } = opts
  const [taskRes] = await prisma.$transaction([
    prisma.task.updateMany({
      where: { id: taskId, ...(expectedFrom ? { status: { in: Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom] } } : {}) },
      // cliSessionId: null 放在 spread 之后，即使 taskData 携带脏值也被强制覆盖
      data: { ...taskData, cliSessionId: null },
    }),
    ...(agentId ? [
      prisma.sessionMember.updateMany({
        where: { sessionId, agentId },
        data: { cliSessionId: null },
      }),
    ] : []),
  ])
  return { applied: taskRes.count === 1 }
}

class BatchCasRollbackError extends Error {
  constructor() {
    super('CLI_SESSION_BATCH_CAS_MISMATCH')
  }
}

/**
 * 多任务原子回退（如 2B 跨任务定向重置 / verify 失败回退）：
 * 在单个交互式数据库事务中对所有目标任务做 CAS 更新并清空 cliSessionId。
 * 只要任意一个任务的前置状态不匹配（count !== 1），立即抛哨兵异常触发事务整体回滚，
 * 杜绝「一半上游已重置为 pending、另一半维持 completed」的半残状态。
 */
export async function invalidateCliSessionsBatch(
  entries: InvalidateCliSessionEntry[],
): Promise<{ applied: boolean }> {
  if (entries.length === 0) return { applied: true }
  try {
    await prisma.$transaction(async (tx) => {
      const memberPairs = new Map<string, { sessionId: string; agentId: string }>()
      for (const entry of entries) {
        const { taskId, sessionId, agentId, taskData, expectedFrom } = entry
        const res = await tx.task.updateMany({
          where: {
            id: taskId,
            ...(expectedFrom
              ? { status: { in: Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom] } }
              : {}),
          },
          data: { ...taskData, cliSessionId: null },
        })
        if (res.count !== 1) {
          throw new BatchCasRollbackError()
        }
        if (agentId) {
          memberPairs.set(`${sessionId}\0${agentId}`, { sessionId, agentId })
        }
      }
      for (const { sessionId, agentId } of memberPairs.values()) {
        await tx.sessionMember.updateMany({
          where: { sessionId, agentId },
          data: { cliSessionId: null },
        })
      }
    })
    return { applied: true }
  } catch (err) {
    if (err instanceof BatchCasRollbackError) {
      return { applied: false }
    }
    throw err
  }
}

/**
 * U6：Agent 的角色名 / systemPrompt / 平台变更后，清空该 Agent 在所有会话与任务上的
 * CLI sessionId。旧 CLI 会话里“我是 opencode / Claude Code”的身份记忆不能带进新角色。
 * 只允许在本文件写 `cliSessionId: null`（架构守卫要求统一入口）。
 */
export async function invalidateAgentCliSessions(agentId: string): Promise<void> {
  await prisma.$transaction([
    prisma.sessionMember.updateMany({
      where: { agentId },
      data: { cliSessionId: null },
    }),
    prisma.task.updateMany({
      where: { assignedAgentId: agentId },
      data: { cliSessionId: null },
    }),
  ])
}
