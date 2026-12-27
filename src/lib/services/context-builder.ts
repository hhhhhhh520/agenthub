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
    // 去掉讨论摘要标记前缀，避免污染上下文
    const cleanContent = m.rawContent.startsWith('[DISCUSSION_SUMMARY]')
      ? m.rawContent.slice(m.rawContent.indexOf(']', m.rawContent.indexOf(']') + 1) + 1)
      : m.rawContent
    const parsed = parseMessage(cleanContent)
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
    if (parsed.artifacts.length > 0) {
      content += '\n\n[工件: ' + parsed.artifacts.map(a => a.meta.filePath || a.type).join(', ') + ']'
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

// 讨论摘要仍由 review.ts 写入、由历史消息/UI 展示；它不再注入 Agent prompt。
// 旧 buildDiscussionSummary 读取端已移除，见 docs/design/legacy-inventory.md。
