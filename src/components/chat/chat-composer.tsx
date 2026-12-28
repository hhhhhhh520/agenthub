'use client'

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { CornerDownLeft, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  AttachmentInput,
  AttachmentStrip,
  useAttachmentUpload,
  type AttachmentPreview,
} from '@/components/attachment-input'
import {
  buildMentionOptions,
  filterSlashCommands,
  MentionPickerMenu,
  SlashCommandMenu,
} from './composer-panels'

const MAX_TEXTAREA_HEIGHT = 180

export interface ReplyTarget {
  id: string
  rawContent: string
  role: string
}

export interface ChatComposerProps {
  sessionId: string | null
  input: string
  onInputChange: (next: string) => void
  attachments: AttachmentPreview[]
  onAttachmentsChange: Dispatch<SetStateAction<AttachmentPreview[]>>
  replyTo: ReplyTarget | null
  onCancelReply: () => void
  loading: boolean
  canSteer?: boolean
  steering: boolean
  agentNames: string[]
  agentColorMap: Record<string, string>
  onSend: () => void
  onStop: () => void
}

export function ChatComposer({
  sessionId,
  input,
  onInputChange,
  attachments,
  onAttachmentsChange,
  replyTo,
  onCancelReply,
  loading,
  canSteer = false,
  steering,
  agentNames,
  agentColorMap,
  onSend,
  onStop,
}: ChatComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const dragDepthRef = useRef(0)

  const [showCommands, setShowCommands] = useState(false)
  const [showMentions, setShowMentions] = useState(false)
  const [mentionQuery, setMentionQuery] = useState('')
  const [menuIndex, setMenuIndex] = useState(0)
  const [isDragging, setIsDragging] = useState(false)

  const { uploadFiles, removeAttachment } = useAttachmentUpload(sessionId, onAttachmentsChange)

  // Auto-resize textarea cleanly from 1 line up to MAX_TEXTAREA_HEIGHT
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)
    el.style.height = `${Math.max(36, nextHeight)}px`
  }, [input])

  // Close menus cleanly when switching sessions or entering loading state
  useEffect(() => {
    if (loading) {
      setShowCommands(false)
      setShowMentions(false)
    }
  }, [loading, sessionId])

  const slashItems = showCommands && !loading ? filterSlashCommands(input) : []
  const mentionItems = showMentions && !loading ? buildMentionOptions(agentNames, mentionQuery) : []

  const updateMenus = (value: string) => {
    const startsSlash = value.startsWith('/') && !value.includes('\n')
    setShowCommands(startsSlash)

    const lastAt = value.lastIndexOf('@')
    if (lastAt !== -1 && lastAt === value.length - 1) {
      setShowMentions(true)
      setMentionQuery('')
      setMenuIndex(0)
    } else if (lastAt !== -1) {
      const query = value.slice(lastAt + 1)
      if (!query.includes(' ') && !query.includes('\n')) {
        setShowMentions(true)
        setMentionQuery(query)
        setMenuIndex(0)
      } else {
        setShowMentions(false)
      }
    } else {
      setShowMentions(false)
    }
    if (startsSlash) setMenuIndex(0)
  }

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value
    onInputChange(value)
    updateMenus(value)
  }

  const handleCommandSelect = (command: string) => {
    onInputChange(command)
    setShowCommands(false)
    textareaRef.current?.focus()
  }

  const handleMentionSelect = (name: string) => {
    const lastAt = input.lastIndexOf('@')
    const before = lastAt >= 0 ? input.slice(0, lastAt) : input
    onInputChange(`${before}@${name} `)
    setShowMentions(false)
    textareaRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文 / 日文输入法候选上屏时严禁误触发送或菜单选择
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }

    if (slashItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMenuIndex(i => (i + 1) % slashItems.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMenuIndex(i => (i - 1 + slashItems.length) % slashItems.length)
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        const picked = slashItems[Math.min(menuIndex, slashItems.length - 1)]
        if (picked) handleCommandSelect(picked.name)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setShowCommands(false)
        return
      }
    }

    if (mentionItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMenuIndex(i => (i + 1) % mentionItems.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMenuIndex(i => (i - 1 + mentionItems.length) % mentionItems.length)
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        const picked = mentionItems[Math.min(menuIndex, mentionItems.length - 1)]
        if (picked) handleMentionSelect(picked.name)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setShowMentions(false)
        return
      }
    }

    if (e.key === 'Escape' && replyTo) {
      e.preventDefault()
      onCancelReply()
      return
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (loading) {
        if (canSteer && input.trim()) onSend()
        return
      }
      if (input.trim() || attachments.length > 0) {
        onSend()
      }
    }
  }

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (loading || !sessionId) return
    const items = Array.from(e.clipboardData.items || [])
    const imageFiles = items
      .filter(item => item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((f): f is File => f !== null)
    if (imageFiles.length > 0) {
      e.preventDefault()
      void uploadFiles(imageFiles)
    }
  }

  const handleDragEnter = (e: React.DragEvent) => {
    if (loading || !sessionId) return
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDragging(true)
  }

  const handleDragOver = (e: React.DragEvent) => {
    if (loading || !sessionId) return
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
  }

  const handleDragLeave = (e: React.DragEvent) => {
    if (dragDepthRef.current === 0) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragging(false)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDragging(false)
    if (loading || !sessionId) return
    const files = Array.from(e.dataTransfer.files || [])
    if (files.length > 0) {
      void uploadFiles(files)
    }
  }

  const canSendMessage = Boolean(input.trim()) || (!loading && attachments.length > 0)

  return (
    <>
      {replyTo && (
        <div className="border-t border-border bg-secondary/50 px-4 py-2 text-xs text-muted-foreground">
          <div className="max-w-3xl mx-auto flex items-center gap-2">
            <span className="truncate flex-1">
              回复 <strong className="text-foreground/90">{replyTo.role}</strong>：{replyTo.rawContent.slice(0, 72)}
              {replyTo.rawContent.length > 72 ? '…' : ''}
            </span>
            <button
              type="button"
              onClick={onCancelReply}
              aria-label="取消回复"
              className="p-0.5 rounded hover:bg-secondary hover:text-foreground transition-colors"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div
        className="border-t border-border bg-card/85 backdrop-blur-sm px-4 py-3"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="max-w-3xl mx-auto">
          {slashItems.length > 0 && (
            <SlashCommandMenu
              input={input}
              activeIndex={menuIndex}
              onSelect={handleCommandSelect}
            />
          )}
          {showMentions && !loading && (
            <MentionPickerMenu
              agentNames={agentNames}
              mentionQuery={mentionQuery}
              agentColorMap={agentColorMap}
              activeIndex={menuIndex}
              onSelect={handleMentionSelect}
            />
          )}

          {!loading && (
            <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />
          )}

          <div
            className={`relative rounded-2xl border bg-background px-2.5 py-2 shadow-[0_1px_2px_rgba(31,29,26,0.03)] transition-colors ${
              isDragging
                ? 'border-primary border-dashed bg-primary/5 ring-2 ring-primary/20'
                : 'border-border focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/15'
            }`}
          >
            {isDragging && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-2xl bg-background/90 text-xs font-medium text-primary">
                <Upload className="h-4 w-4" />
                松开鼠标上传附件
              </div>
            )}

            <div className="flex items-end gap-2">
              {sessionId && (
                <div className="pb-0.5">
                  <AttachmentInput
                    sessionId={sessionId}
                    attachments={attachments}
                    onAttachmentsChange={onAttachmentsChange}
                    hideStrip
                    disabled={loading}
                  />
                </div>
              )}

              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={handleChange}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onCompositionStart={() => { composingRef.current = true }}
                onCompositionEnd={() => { composingRef.current = false }}
                aria-label="聊天输入框"
                className="flex-1 min-h-[36px] max-h-[180px] resize-none overflow-y-auto bg-transparent px-1.5 py-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground outline-none"
                placeholder={loading
                  ? (canSteer
                    ? '运行中可随时插话纠偏…（Enter 入队，Shift+Enter 换行，不中断当前执行）'
                    : '当前正在处理回复，可先输入草稿，完成后按 Enter 发送…')
                  : '输入消息…（Enter 发送，Shift+Enter 换行，/ 命令，@ 提及，支持粘贴截图）'}
              />

              <div className="flex items-center gap-1.5 pb-0.5 shrink-0">
                {loading ? (
                  <>
                    {canSteer && (
                      <Button
                        type="button"
                        onClick={onSend}
                        disabled={!input.trim() || steering}
                        variant="secondary"
                        size="sm"
                        className="rounded-full"
                      >
                        {steering ? '入队中...' : '插话'}
                      </Button>
                    )}
                    <Button
                      type="button"
                      onClick={onStop}
                      variant="destructive"
                      size="sm"
                      className="rounded-full"
                    >
                      停止
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    onClick={onSend}
                    disabled={!canSendMessage}
                    size="sm"
                    className="rounded-full px-4 gap-1"
                  >
                    <span>发送</span>
                    <CornerDownLeft className="h-3.5 w-3.5 opacity-80" />
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="mt-1.5 flex items-center justify-between px-2 text-xs text-muted-foreground/80">
            <span>
              {loading
                ? (canSteer
                  ? '插话将在下批任务或重试时自动注入，不影响当前正在执行的任务'
                  : '等待当前回复完成（草稿会自动保存在本地）；如需中断请点「停止」')
                : 'Shift+Enter 换行 · 支持粘贴截图 / 拖入文件 · ↑↓ 选命令或 @成员'}
            </span>
          </div>
        </div>
      </div>
    </>
  )
}
