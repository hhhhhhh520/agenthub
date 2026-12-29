'use client'

import { CheckCircle2, MessageSquare, Play, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PLAN_APPROVE_BUTTON_LABEL, TEAM_REVIEW_PROMPT } from './plan-confirm-card'

export const RESUME_EXECUTION_BUTTON_LABEL = '断点继续执行'
export const CONFIRM_REQUIREMENTS_PROMPT = '确认需求，请由架构师拆解架构方案与可执行任务计划'

export interface ContextActionBarProps {
  awaitingInput: string | null
  phase: string
  phaseStep?: string
  loading: boolean
  hasResumableTasks: boolean
  onQuickAction: (message: string, options?: { mentionAll?: boolean }) => void
}

export function ContextActionBar({
  awaitingInput,
  phase,
  phaseStep,
  loading,
  hasResumableTasks,
  onQuickAction,
}: ContextActionBarProps) {
  if (loading) return null

  const step = awaitingInput || (phase === 'alignment' ? phaseStep : null)

  if (step === 'pm_confirm') {
    return (
      <div
        data-testid="context-action-bar"
        className="border-t border-border bg-accent/50 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
      >
        <span className="text-accent-foreground font-medium">
          产品经理已复述需求边界，你可以直接确认或补充细节
        </span>
        <Button
          type="button"
          size="sm"
          className="h-7 px-3 text-xs rounded-full gap-1"
          onClick={() => onQuickAction(CONFIRM_REQUIREMENTS_PROMPT)}
        >
          <CheckCircle2 className="h-3.5 w-3.5" />
          确认需求，拆解方案
        </Button>
      </div>
    )
  }

  if (step === 'architect_plan') {
    return (
      <div
        data-testid="context-action-bar"
        className="border-t border-border bg-accent/50 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
      >
        <span className="text-accent-foreground font-medium">
          架构师已出可执行计划，确认无误后一键开跑
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-3 text-xs rounded-full gap-1 bg-card"
            onClick={() => onQuickAction(TEAM_REVIEW_PROMPT, { mentionAll: true })}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            让团队先快评 1 轮
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 px-3.5 text-xs rounded-full gap-1"
            onClick={() => onQuickAction('确认执行')}
          >
            <Play className="h-3.5 w-3.5" />
            {PLAN_APPROVE_BUTTON_LABEL}
          </Button>
        </div>
      </div>
    )
  }

  if (step === 'agent_qa') {
    return (
      <div
        data-testid="context-action-bar"
        className="border-t border-border bg-amber-50/80 dark:bg-amber-950/35 px-4 py-2 text-xs text-amber-800 dark:text-amber-300"
      >
        智能体有待澄清的问题，请在下方直接回复补充即可继续。
      </div>
    )
  }

  if (hasResumableTasks && phase === 'execution') {
    return (
      <div
        data-testid="context-action-bar"
        className="border-t border-border bg-secondary/60 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
      >
        <span className="text-muted-foreground">
          当前仍有待执行或可恢复的任务，可直接从断点继续
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-3 text-xs rounded-full gap-1 bg-card"
          onClick={() => onQuickAction('继续执行')}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {RESUME_EXECUTION_BUTTON_LABEL}
        </Button>
      </div>
    )
  }

  if (awaitingInput) {
    return (
      <div
        data-testid="context-action-bar"
        className="border-t border-border bg-accent/40 px-4 py-2 text-xs text-accent-foreground"
      >
        等待你的输入与确认…
      </div>
    )
  }

  return null
}
