import { parseMessage } from '@/lib/message-parser'

interface HistoryMessage {
  role: string
  agentId?: string | null
  rawContent: string
  isPinned?: boolean
  attachments?: Array<{ filename: string; mimeType: string; path?: string }>
}

export function buildContextFromHistory(history: HistoryMessage[]): string {
  // system 是内部审批/状态记录，不进入模型对话上下文，也不显示在聊天 UI。
  const visible = history.filter(m => m.role !== 'system')
  const pinned = visible.filter(m => m.isPinned)
  const normal = visible.filter(m => !m.isPinned)

  const format = (m: HistoryMessage) => {
    const role = m.role === 'user' ? 'User' : m.agentId || 'Agent'
    // parseMessage 内部会调用 stripProtocolMarkers，历史 [DISCUSSION_SUMMARY]/[STATUS:...] 前缀自动剥离
    const parsed = parseMessage(m.rawContent)
    let content = parsed.text

    // Include attachment info
    if (m.attachments && m.attachments.length > 0) {
      const attInfo = m.attachments
        .map(a => a.mimeType.startsWith('image/') ? `[图片: ${a.filename}]` : `[文件: ${a.filename}]`)
        .join(' ')
      content = `${attInfo}\n${content}`
    }

    if (parsed.codeBlocks.length > 0) {
      content += '\n\n[代码块]\n' + parsed.codeBlocks.map(b => '```' + (b.language || '') + '\n' + b.code + '\n```').join('\n')
    }
    return `--- ${role} ---\n${content}`
  }

  let context = ''
  if (pinned.length > 0) {
    context += '=== 重要上下文（用户标记） ===\n'
    context += pinned.map(format).join('\n\n')
    context += '\n\n=== 对话历史 ===\n'
  }
  context += normal.map(format).join('\n\n')
  return context
}

// 讨论消息不再写入 [DISCUSSION_SUMMARY] 协议前缀；旧历史消息由 message-parser.ts 的 stripProtocolMarkers 自动剥离。
