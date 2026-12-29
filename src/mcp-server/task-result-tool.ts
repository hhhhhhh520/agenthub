/**
 * Pure handler for MCP tool `submit_task_result`.
 * Separated from `src/mcp-server/index.ts` so it can be unit-tested without
 * booting Prisma or stdio transports.
 */
import {
  saveStructuredTaskResult,
  validateAndNormalizeTaskResult,
} from '../lib/contracts/task-result-channel'

export interface SubmitTaskResultToolArgs {
  status?: 'completed' | 'blocked'
  summary: string
  implemented_files?: string[]
  blocked_reason?: string
  blocked_targets?: Array<{
    taskId?: string
    files?: string[]
    reason?: string
  }>
  verification_notes?: string
  verify_result?: 'PASS' | 'FAIL'
}

export interface SubmitTaskResultToolContext {
  sessionId: string
  taskId: string
  agentName: string
  workspaceRoot?: string
}

export function handleSubmitTaskResultTool(
  args: SubmitTaskResultToolArgs,
  ctx: SubmitTaskResultToolContext,
): { ok: boolean; text: string; path?: string } {
  const validated = validateAndNormalizeTaskResult({
    sessionId: ctx.sessionId,
    taskId: ctx.taskId,
    agentName: ctx.agentName,
    status: args.status,
    summary: args.summary,
    implementedFiles: args.implemented_files,
    blockedReason: args.blocked_reason,
    blockedTargets: args.blocked_targets,
    verificationNotes: args.verification_notes,
    verifyResult: args.verify_result,
  })
  if (!validated.ok) {
    return { ok: false, text: `错误：${validated.error}` }
  }
  try {
    const saved = saveStructuredTaskResult(validated.value, ctx.workspaceRoot || undefined)
    const val = validated.value
    const summaryText = val.verifyResult
      ? `已通过结构化通道记录系统验证结果（taskId=${val.taskId}，verify_result=${val.verifyResult}，targets=${val.blockedTargets.length}）`
      : val.status === 'blocked'
        ? `已通过结构化通道记录阻塞状态（taskId=${val.taskId}，targets=${val.blockedTargets.length}）`
        : `已通过结构化通道记录任务完成结果（taskId=${val.taskId}，implemented_files=${val.implementedFiles.length}）`
    return { ok: true, text: summaryText, path: saved.path }
  } catch (err) {
    return { ok: false, text: `保存结构化任务结果失败: ${err instanceof Error ? err.message : String(err)}` }
  }
}
