"use client"

import { useRef, useCallback, type Dispatch, type SetStateAction } from "react"
import { Paperclip, X, Loader2 } from "lucide-react"
import { toast } from "sonner"
import {
  appendPlaceholders,
  mergeUploaded,
  removePlaceholders,
  type AttachmentUploadState,
  type UploadedAttachment,
} from '@/lib/attachment-upload'

export type AttachmentPreview = AttachmentUploadState

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

export function useAttachmentUpload(
  sessionId: string | null,
  onAttachmentsChange: Dispatch<SetStateAction<AttachmentPreview[]>>,
) {
  const uploadFiles = useCallback(async (files: File[]) => {
    if (!sessionId || files.length === 0) return

    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(`文件 ${file.name} 超过 10MB 限制`)
        return
      }
    }

    const placeholders: AttachmentPreview[] = files.map(file => ({
      id: crypto.randomUUID(),
      filename: file.name || `pasted-image-${Date.now()}.png`,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      uploading: true,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }))
    onAttachmentsChange(prev => appendPlaceholders(prev, placeholders))

    const formData = new FormData()
    files.forEach((f, idx) => formData.append('files', f, placeholders[idx].filename))

    try {
      const res = await fetch(`/api/sessions/${sessionId}/attachments`, {
        method: 'POST',
        body: formData,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string }
        throw new Error(err.error || 'Upload failed')
      }
      const result: UploadedAttachment[] = await res.json()
      if (result.length !== placeholders.length) {
        throw new Error(`上传结果数量不一致：期望 ${placeholders.length}，实际 ${result.length}`)
      }

      const hasImages = result.some(r => r.mimeType.startsWith('image/'))
      if (hasImages) {
        toast.info('已附带图片，请确认当前模型支持图片输入')
      }

      // 函数式合并：两个并发上传各自只更新自己的占位，不覆盖对方的批次。
      onAttachmentsChange(prev => mergeUploaded(prev, placeholders, result))
    } catch (err) {
      console.error('Upload failed:', err)
      toast.error(err instanceof Error && err.message !== 'Upload failed' ? err.message : '附件上传失败')
      onAttachmentsChange(prev => removePlaceholders(prev, placeholders))
    }
  }, [sessionId, onAttachmentsChange])

  const removeAttachment = useCallback((id: string) => {
    onAttachmentsChange(prev => prev.filter(a => a.id !== id))
  }, [onAttachmentsChange])

  return { uploadFiles, removeAttachment }
}

export function AttachmentStrip({
  attachments,
  onRemove,
}: {
  attachments: AttachmentPreview[]
  onRemove: (id: string) => void
}) {
  if (attachments.length === 0) return null
  return (
    <div className="mb-2 flex flex-wrap gap-2 px-1">
      {attachments.map(att => (
        <div key={att.id} className="relative group">
          {att.uploading ? (
            <div className="h-14 w-14 rounded-lg border border-border bg-muted flex items-center justify-center">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          ) : att.previewUrl ? (
            <img
              src={att.previewUrl}
              alt={att.filename}
              className="h-14 w-14 rounded-lg border border-border object-cover"
            />
          ) : (
            <div
              className="h-14 max-w-[140px] rounded-lg border border-border bg-secondary/70 px-2.5 flex items-center justify-center text-xs text-foreground truncate"
              title={att.filename}
            >
              <span className="truncate">{att.filename}</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => onRemove(att.id)}
            aria-label={`移除附件 ${att.filename}`}
            className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center shadow-xs opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  )
}

interface AttachmentInputProps {
  sessionId: string
  attachments: AttachmentPreview[]
  onAttachmentsChange: Dispatch<SetStateAction<AttachmentPreview[]>>
  hideStrip?: boolean
  disabled?: boolean
}

export function AttachmentInput({
  sessionId,
  attachments,
  onAttachmentsChange,
  hideStrip = false,
  disabled = false,
}: AttachmentInputProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const { uploadFiles, removeAttachment } = useAttachmentUpload(sessionId, onAttachmentsChange)

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    if (files.length > 0) void uploadFiles(files)
    e.target.value = ''
  }, [uploadFiles])

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileSelect}
        accept="image/*,.pdf,.txt,.md,.json,.csv,.zip"
      />
      {!hideStrip && (
        <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => fileInputRef.current?.click()}
        className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary/70 disabled:opacity-40 transition-colors shrink-0"
        title="添加附件（也支持直接粘贴截图或拖入文件）"
        aria-label="添加附件"
      >
        <Paperclip className="h-4 w-4" />
      </button>
    </>
  )
}
