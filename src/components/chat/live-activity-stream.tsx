'use client'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { getAgentStyle } from '@/lib/agent-colors'

export interface LiveToolCallItem {
  id: string
  toolName: string
  status: 'running' | 'done' | string
  toolInput?: Record<string, unknown>
  toolResult?: string
}

export function LiveActivityStream({
  thinking,
  toolCalls,
  streaming,
  agentColorMap,
}: {
  thinking: Record<string, string>
  toolCalls: LiveToolCallItem[]
  streaming: Record<string, string>
  agentColorMap: Record<string, string>
}) {
  return (
    <>
      {Object.entries(thinking).map(([agentId, text]) => {
        if (!text) return null
        const style = getAgentStyle(agentId, agentColorMap[agentId])
        return (
          <div key={`thinking-${agentId}`} className="flex gap-2 max-w-[92%] sm:max-w-[86%]">
            <Avatar size="sm">
              <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
            </Avatar>
            <div className="rounded-lg p-3 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700">
              <div className="text-xs font-medium mb-1 text-gray-400 dark:text-gray-500">💭 {agentId} 思考中...</div>
              <div className="text-sm text-gray-500 dark:text-gray-400 italic whitespace-pre-wrap">{text}</div>
            </div>
          </div>
        )
      })}
      {toolCalls.map(tc => (
        <div key={tc.id} className="flex gap-2 max-w-[92%] sm:max-w-[86%] ml-8">
          <div className={`rounded-lg p-2 text-xs font-mono border ${tc.status === 'running' ? 'bg-blue-50 dark:bg-blue-950 border-blue-200 dark:border-blue-800' : 'bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700'}`}>
            <div className="flex items-center gap-1 mb-1">
              {tc.status === 'running' ? (
                <span className="animate-spin">⚙️</span>
              ) : (
                <span>✅</span>
              )}
              <span className="font-semibold">{tc.toolName}</span>
            </div>
            {tc.toolInput && Object.keys(tc.toolInput).length > 0 && (
              <pre className="text-xs overflow-x-auto max-w-md">{JSON.stringify(tc.toolInput, null, 2)}</pre>
            )}
            {tc.toolResult && (
              <div className="mt-1 pt-1 border-t border-gray-200">
                <pre className="text-xs overflow-x-auto max-w-md max-h-32 overflow-y-auto">{tc.toolResult}</pre>
              </div>
            )}
          </div>
        </div>
      ))}
      {Object.entries(streaming).map(([agentId, text]) => {
        const style = getAgentStyle(agentId, agentColorMap[agentId])
        return (
          <div key={agentId} className="flex gap-2 max-w-[92%] sm:max-w-[86%]">
            <Avatar size="sm">
              <AvatarFallback className={style.avatarBg}>{style.initial}</AvatarFallback>
            </Avatar>
            <div className={`rounded-lg p-3 ${style.bg}`}>
              <div className="text-xs font-medium mb-1 opacity-70">{agentId}</div>
              <div className="text-sm whitespace-pre-wrap">{text}<span className="animate-pulse">|</span></div>
            </div>
          </div>
        )
      })}
    </>
  )
}
