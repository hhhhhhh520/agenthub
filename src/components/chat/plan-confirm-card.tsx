'use client'

import { useState } from 'react'
import { CheckCircle2, ChevronDown, ChevronUp, FileText, Layers, MessageSquare, Play, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { MarkdownMessage } from '@/components/markdown-message'
import type { ParsedPlanMessage } from '@/lib/plan-message-parser'

export const PLAN_APPROVE_BUTTON_LABEL = '批准并开始执行'

export const TEAM_REVIEW_PROMPT =
  '@所有人 请结合各自职责（前端/后端/测试），针对上述架构方案与任务计划做一轮简短只读评审：只列出关键接口风险、边界遗漏或兼容性隐患，不要修改或写入任何代码文件。'

export interface PlanConfirmCardProps {
  plan: ParsedPlanMessage
  canApprove: boolean
  loading: boolean
  onApprove?: () => void
  onTeamReview?: () => void
}

export function PlanConfirmCard({
  plan,
  canApprove,
  loading,
  onApprove,
  onTeamReview,
}: PlanConfirmCardProps) {
  const [showProse, setShowProse] = useState(false)
  const [showAllTasks, setShowAllTasks] = useState(false)

  const visibleTasks = showAllTasks ? plan.tasks : plan.tasks.slice(0, 6)
  const hiddenTaskCount = Math.max(0, plan.tasks.length - visibleTasks.length)

  return (
    <div
      data-testid="plan-confirm-card"
      className="rounded-xl border border-border/80 bg-card overflow-hidden"
    >
      {/* Card Header */}
      <div className="px-4 py-3 border-b border-border/70 bg-secondary/35 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">开发执行计划确认卡</span>
            <Badge variant="secondary" className="text-xs bg-emerald-100/80 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
              计划编译通过
            </Badge>
            {plan.hasBrowserSmoke && (
              <Badge variant="secondary" className="text-xs bg-accent text-accent-foreground">
                含浏览器双视口验收
              </Badge>
            )}
          </div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {plan.businessTaskCount > 0
              ? `${plan.businessTaskCount} 个业务任务${plan.verifyTaskCount > 0 ? ` + ${plan.verifyTaskCount} 项系统验证` : ''}`
              : `${plan.tasks.length} 个可执行任务`}
            {plan.batchCount > 0 && ` · ${plan.batchCount} 批次`}
            {plan.roles.length > 0 && ` · ${plan.roles.join(' / ')}`}
          </div>
        </div>

        {plan.architectureProse && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs gap-1 rounded-full shrink-0"
            onClick={() => setShowProse(v => !v)}
          >
            <FileText className="h-3.5 w-3.5" />
            <span>{showProse ? '收起完整方案' : `完整架构方案 (${plan.proseSizeKb})`}</span>
            {showProse ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </Button>
        )}
      </div>

      {/* Spec coverage pills */}
      {plan.specIds.length > 0 && (
        <div className="px-4 py-2.5 border-b border-border/60 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="inline-flex items-center gap-1 font-medium text-muted-foreground mr-1">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            规格覆盖 ({plan.specIds.length})
          </span>
          {plan.specIds.map(spec => (
            <span
              key={spec}
              className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200/70 dark:border-emerald-800/60 px-2 py-0.5 text-xs text-emerald-800 dark:text-emerald-300"
            >
              <CheckCircle2 className="h-3 w-3" />
              {spec}
            </span>
          ))}
        </div>
      )}

      {/* Collapsible Full Architecture Prose */}
      {showProse && plan.architectureProse && (
        <div
          data-testid="plan-prose-drawer"
          className="px-4 py-3.5 border-b border-border/70 bg-background/70 max-h-[420px] overflow-y-auto text-sm"
        >
          <MarkdownMessage content={plan.architectureProse} />
        </div>
      )}

      {/* Clean Task Summary List (Machine directives stripped!) */}
      {plan.tasks.length > 0 && (
        <div className="px-4 py-3 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
            <span className="inline-flex items-center gap-1 font-medium">
              <Layers className="h-3.5 w-3.5" />
              任务拆解概览（已隐藏内部协议指令）
            </span>
            <span>{plan.tasks.length} 项</span>
          </div>
          <ol className="space-y-1.5">
            {visibleTasks.map(task => (
              <li
                key={`${task.index}-${task.title.slice(0, 16)}`}
                className={`flex items-start justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs ${
                  task.isVerify
                    ? 'border border-dashed border-border bg-secondary/35'
                    : 'bg-secondary/45'
                }`}
              >
                <span className="min-w-0 text-foreground leading-relaxed">
                  <span className="font-mono text-muted-foreground mr-1.5">
                    {task.batch ? `B${task.batch} · #${task.index}` : `#${task.index}`}
                  </span>
                  {task.title}
                </span>
                <span className="shrink-0 rounded-full bg-card border border-border/80 px-2 py-0.5 text-xs text-muted-foreground">
                  {task.role}
                </span>
              </li>
            ))}
          </ol>
          {hiddenTaskCount > 0 && (
            <button
              type="button"
              onClick={() => setShowAllTasks(true)}
              className="text-xs text-primary hover:underline pt-0.5"
            >
              展开其余 {hiddenTaskCount} 个任务…
            </button>
          )}
          {showAllTasks && plan.tasks.length > 6 && (
            <button
              type="button"
              onClick={() => setShowAllTasks(false)}
              className="text-xs text-muted-foreground hover:text-foreground pt-0.5"
            >
              收起任务清单
            </button>
          )}
        </div>
      )}

      {/* Action Footer */}
      {canApprove && (onApprove || onTeamReview) && (
        <div className="px-4 py-2.5 border-t border-border/70 bg-secondary/35 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            满意可直接开跑；复杂需求可先让工程师只读评审一轮
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {onTeamReview && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={onTeamReview}
                className="h-7 px-3 text-xs rounded-full gap-1"
              >
                <MessageSquare className="h-3.5 w-3.5" />
                让团队先快评 1 轮
              </Button>
            )}
            {onApprove && (
              <Button
                type="button"
                size="sm"
                disabled={loading}
                onClick={onApprove}
                className="h-7 px-3.5 text-xs rounded-full gap-1"
              >
                <Play className="h-3.5 w-3.5" />
                {PLAN_APPROVE_BUTTON_LABEL}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
