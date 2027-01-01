import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { PrismaClient } from '../generated/prisma/client'
import { PrismaLibSql } from '@prisma/adapter-libsql'
import { readFileSync, statSync } from 'fs'
import { relative, resolve } from 'path'
import { z } from 'zod'

// 独立 Prisma 初始化（不依赖 Next.js）
const dbAdapter = new PrismaLibSql({
  url: process.env.DATABASE_URL || 'file:./dev.db',
})
const prisma = new PrismaClient({ adapter: dbAdapter })
prisma.$executeRawUnsafe('PRAGMA journal_mode=WAL').catch(() => {})
prisma.$executeRawUnsafe('PRAGMA busy_timeout=5000').catch(() => {})
prisma.$executeRawUnsafe('PRAGMA foreign_keys=ON').catch(() => {})

const SESSION_ID = process.env.AGENTHUB_SESSION_ID || ''
const AGENT_NAME = process.env.AGENTHUB_AGENT_NAME || ''
const TASK_ID = process.env.AGENTHUB_TASK_ID || ''
const WORKSPACE_ROOT = process.env.AGENTHUB_WORKSPACE_ROOT || ''
const WORK_DIR = resolve(process.env.AGENTHUB_WORK_DIR || '.')

import { isPathSafe as _isPathSafe } from '../lib/path-safety'
import { listProjectFiles } from '../lib/list-dir'
import { isSecretReadPath } from '../lib/services/sensitive-paths'
import { buildChannelQuery } from './message-channel'
import { handleSubmitTaskResultTool } from './task-result-tool'

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024

function isPathSafe(filePath: string): boolean {
  return _isPathSafe(filePath, WORK_DIR)
}

const server = new McpServer({
  name: 'agenthub',
  version: '1.0.0',
})

// 工具 1: 读取项目目录中的文件
server.tool(
  'read_artifact',
  '读取项目中的文件内容。路径相对于项目根目录。不要读取 .env、密钥或数据库文件。示例：src/App.tsx、README.md',
  { path: z.string().describe('相对于项目根目录的文件路径，如 src/App.tsx') },
  async ({ path: filePath }) => {
    const fullPath = resolve(WORK_DIR, filePath)
    if (!isPathSafe(fullPath)) {
      return { content: [{ type: 'text', text: '错误：路径超出项目目录' }] }
    }
    const relPath = relative(WORK_DIR, fullPath).replace(/\\/g, '/')
    if (isSecretReadPath(filePath) || isSecretReadPath(relPath)) {
      return { content: [{ type: 'text', text: '错误：禁止读取敏感文件（如 .env、密钥或数据库文件）' }] }
    }
    try {
      const stat = statSync(fullPath)
      if (!stat.isFile()) {
        return { content: [{ type: 'text', text: '错误：目标不是普通文件' }] }
      }
      if (stat.size > MAX_ARTIFACT_BYTES) {
        return { content: [{ type: 'text', text: `错误：文件过大（${stat.size} 字节，上限 ${MAX_ARTIFACT_BYTES} 字节）` }] }
      }
      const content = readFileSync(fullPath, 'utf-8')
      return { content: [{ type: 'text', text: content }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `读取失败: ${err}` }] }
    }
  }
)

// 工具 2: 列出目录中的文件
server.tool(
  'list_files',
  '列出项目目录中的文件。可指定子目录，如 src/、docs/；默认列出根目录',
  { dir: z.string().optional().describe('相对于项目根目录的目录路径，如 src/、docs/，默认列出根目录') },
  async ({ dir }) => {
    return { content: [{ type: 'text', text: listProjectFiles(dir, WORK_DIR) }] }
  }
)

// 工具 3: 查看所有任务状态
server.tool(
  'list_tasks',
  '查看当前会话中所有任务的状态和分配情况',
  {},
  async () => {
    if (!SESSION_ID) {
      return { content: [{ type: 'text', text: '错误：未设置 SESSION_ID' }] }
    }
    try {
      const tasks = await prisma.task.findMany({
        where: { sessionId: SESSION_ID },
        orderBy: { createdAt: 'asc' },
        include: { assignedAgent: { select: { name: true } } },
      })
      const lines = tasks.map(t => {
        const dep = t.dependencies !== '[]' ? ` (依赖: ${t.dependencies})` : ''
        const owner = t.assignedAgent?.name || t.assignedAgentId || '未分配'
        return `[${t.status}] ${t.description} → ${owner}${dep}`
      })
      return { content: [{ type: 'text', text: lines.join('\n') || '暂无任务' }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `查询失败: ${err}` }] }
    }
  }
)

// 工具 4: 发消息到共享频道
server.tool(
  'post_message',
  '向其他Agent发送消息（在协作频道中发言）',
  { content: z.string().describe('消息内容') },
  async ({ content }) => {
    if (!SESSION_ID || !AGENT_NAME) {
      return { content: [{ type: 'text', text: '错误：未设置 SESSION_ID 或 AGENT_NAME' }] }
    }
    try {
      await prisma.message.create({
        data: {
          role: 'agent',
          rawContent: content,
          sessionId: SESSION_ID,
          agentId: AGENT_NAME,
        },
      })
      return { content: [{ type: 'text', text: '消息已发送' }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `发送失败: ${err}` }] }
    }
  }
)

// 工具 5: 读取协作频道消息（ISSUE-028: 全角色可见，不再只过滤 role:'agent'）
server.tool(
  'read_messages',
  '读取协作频道中的消息（含用户需求、Orchestrator 编排发言与各 Agent 的产出讨论）',
  { since: z.string().optional().describe('只读取此时间之后的消息（ISO时间戳）') },
  async ({ since }) => {
    if (!SESSION_ID) {
      return { content: [{ type: 'text', text: '错误：未设置 SESSION_ID' }] }
    }
    try {
      const messages = await prisma.message.findMany(buildChannelQuery(SESSION_ID, since))
      messages.reverse()
      const lines = messages.map(m =>
        `[${m.createdAt.toISOString()}] ${m.agentId}: ${m.rawContent.slice(0, 500)}`
      )
      return { content: [{ type: 'text', text: lines.join('\n') || '暂无消息' }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `读取失败: ${err}` }] }
    }
  }
)

// 工具 6: 通过独立结构化通道提交当前任务完成/阻塞结果（解耦自然语言汇报与 Proof/2B 阻塞解析）
server.tool(
  'submit_task_result',
  '提交当前任务的结构化执行结果（落盘至独立结果通道，权威用于 Proof of Done 与跨任务阻塞定向回退）。任务完成或遇到真实上游阻塞时优先调用。',
  {
    status: z.enum(['completed', 'blocked']).optional().describe('任务状态：completed 或 blocked（blocked 时必须填 blocked_reason）'),
    summary: z.string().describe('一句话概括完成内容或阻塞情况'),
    implemented_files: z.array(z.string()).optional().describe('实际创建或修改的工作区相对文件路径列表'),
    blocked_reason: z.string().optional().describe('仅阻断当前任务自身验收的真实缺陷或外部阻塞；无阻塞必须留空字符串 ""'),
    blocked_targets: z.array(z.object({
      taskId: z.string().optional().describe('需要回退修复的上游任务 ID'),
      files: z.array(z.string()).optional().describe('涉及的上游文件路径列表'),
      reason: z.string().describe('具体失配原因与修复要求'),
    })).optional().describe('因上游缺陷阻塞时，指定需定向回退的最小上游任务集合'),
    verification_notes: z.string().optional().describe('已执行的验证命令与结果摘要'),
    verify_result: z.enum(['PASS', 'FAIL']).optional().describe('系统验证任务（verify-*）专用权威结论：全部通过传 PASS，存在问题传 FAIL（可配 blocked_targets 定位失配上游）'),
  },
  async (args) => {
    const outcome = handleSubmitTaskResultTool(args, {
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      agentName: AGENT_NAME,
      workspaceRoot: WORKSPACE_ROOT || undefined,
    })
    return { content: [{ type: 'text', text: outcome.text }] }
  }
)

// 启动
async function main() {
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
main().catch(err => {
  console.error('MCP Server 启动失败:', err)
  process.exit(1)
})
