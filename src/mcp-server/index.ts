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
const WORK_DIR = resolve(process.env.AGENTHUB_WORK_DIR || '.')

import { isPathSafe as _isPathSafe } from '../lib/path-safety'
import { listProjectFiles } from '../lib/list-dir'
import { isSensitivePath } from '../lib/services/sensitive-paths'
import { buildChannelQuery } from './message-channel'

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
    if (isSensitivePath(filePath) || isSensitivePath(relPath)) {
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
      })
      const lines = tasks.map(t => {
        const dep = t.dependencies !== '[]' ? ` (依赖: ${t.dependencies})` : ''
        return `[${t.status}] ${t.description} → ${t.assignedAgentId || '未分配'}${dep}`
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

// 启动
async function main() {
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
main().catch(err => {
  console.error('MCP Server 启动失败:', err)
  process.exit(1)
})
