'use client'
import { Component, useState, type ReactNode } from 'react'
import type { ParsedMessage } from '@/lib/message-parser'
import { MarkdownMessage } from '@/components/markdown-message'
import { FileCard } from '@/components/file-card'

export interface MessageAttachmentItem {
  id: string
  filename: string
  mimeType: string
  size: number
}

export function MessageAttachmentList({ attachments }: { attachments?: MessageAttachmentItem[] }) {
  if (!attachments || attachments.length === 0) return null
  return (
    <div className="flex flex-wrap gap-2 mb-2">
      {attachments.map(att => (
        att.mimeType.startsWith('image/') ? (
          <img
            key={att.id}
            src={`/api/attachments/${att.id}`}
            alt={att.filename}
            className="max-w-[300px] max-h-[200px] rounded border object-contain cursor-pointer"
            onClick={() => window.open(`/api/attachments/${att.id}`, '_blank')}
          />
        ) : (
          <FileCard
            key={att.id}
            fileName={att.filename}
            fileSize={att.size}
            downloadUrl={`/api/attachments/${att.id}`}
          />
        )
      ))}
    </div>
  )
}

export class MessageErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false }
  static getDerivedStateFromError() { return { hasError: true } }
  render() {
    if (this.state.hasError) {
      return <div className="text-xs text-red-500 dark:text-red-400 italic p-2 rounded bg-red-50 dark:bg-red-950">消息渲染失败</div>
    }
    return this.props.children
  }
}

export function MessageContent({ parsed, markdown = true }: { parsed: ParsedMessage; markdown?: boolean }) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null)

  const handleCopy = (code: string, idx: number) => {
    navigator.clipboard.writeText(code)
    setCopiedIdx(idx)
    setTimeout(() => setCopiedIdx(null), 2000)
  }

  const parts = parsed.text.split(/__(?:CODE_BLOCK|ARTIFACT)_(\d+)__/)
  return (
    <div className="text-sm leading-relaxed">
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          const codeBlock = parsed.codeBlocks[parseInt(part)]
          if (codeBlock) {
            return (
              <div key={i} className="relative my-2 rounded bg-gray-900 text-gray-100">
                <div className="flex items-center justify-between px-3 py-1 text-xs text-gray-400 border-b border-gray-700">
                  <span>{codeBlock.language}</span>
                  <button onClick={() => handleCopy(codeBlock.code, i)} className="hover:text-white">
                    {copiedIdx === i ? '已复制' : '复制'}
                  </button>
                </div>
                <pre className="p-3 overflow-x-auto"><code>{codeBlock.code}</code></pre>
              </div>
            )
          }

          const artifact = parsed.artifacts[parseInt(part)]
          if (artifact) {
            if (artifact.type === 'file') {
              return (
                <div key={i} className="my-2">
                  <FileCard
                    fileName={artifact.meta.fileName || 'file'}
                    fileSize={artifact.meta.fileSize ? parseInt(artifact.meta.fileSize) : undefined}
                    downloadUrl={artifact.meta.downloadUrl}
                  />
                </div>
              )
            }
            return <div key={i} className="my-2 text-xs text-gray-500">[{artifact.type}]</div>
          }

          return null
        }
        return part ? (
          markdown
            ? <MarkdownMessage key={i} content={part} />
            : <span key={i} className="whitespace-pre-wrap">{part}</span>
        ) : null
      })}
    </div>
  )
}
