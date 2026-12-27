'use client'

import { useId, useMemo, useState } from 'react'
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  buildTaskDagLayout,
  truncateSvgLabel,
  type DagNode,
  type DagOrientation,
} from '@/lib/task-dag-layout'
import type { TaskBoardTask } from '@/lib/task-board'
import type { TaskLiveActivity } from '@/lib/live-task-activity'
import { DagNodeLiveInspector } from '@/components/dag-node-live-inspector'

export interface TaskDagCallbacks {
  onOpenDiff?: (taskId: string) => void
  onOpenTrace?: (taskId: string) => void
  onRedo?: (taskId: string) => void
}

interface StatusVisual {
  label: string
  borderClass: string
  fillClass: string
  dotClass: string
  badgeClass: string
}

function getNodeVisual(status: string, reviewStatus: string): StatusVisual {
  if (status === 'completed' && reviewStatus === 'accepted') {
    return {
      label: '已合入',
      borderClass: 'stroke-emerald-600 dark:stroke-emerald-400',
      fillClass: 'fill-emerald-50 dark:fill-emerald-950/45',
      dotClass: 'fill-emerald-600 dark:fill-emerald-400',
      badgeClass: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300',
    }
  }
  if (status === 'completed') {
    return {
      label: reviewStatus === 'pending' ? '待合入' : '已完成',
      borderClass: 'stroke-teal-500 dark:stroke-teal-400',
      fillClass: 'fill-white dark:fill-gray-800',
      dotClass: 'fill-teal-500 dark:fill-teal-400',
      badgeClass: 'bg-teal-100 text-teal-800 dark:bg-teal-950/70 dark:text-teal-300',
    }
  }
  if (status === 'in_progress' || status === 'reviewing') {
    return {
      label: status === 'reviewing' ? '验收中' : '执行中',
      borderClass: 'stroke-blue-500 dark:stroke-blue-400',
      fillClass: 'fill-blue-50 dark:fill-blue-950/45',
      dotClass: 'fill-blue-500 dark:fill-blue-400',
      badgeClass: 'bg-blue-100 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300',
    }
  }
  if (status === 'failed') {
    return {
      label: '失败',
      borderClass: 'stroke-red-500 dark:stroke-red-400',
      fillClass: 'fill-red-50 dark:fill-red-950/45',
      dotClass: 'fill-red-500 dark:fill-red-400',
      badgeClass: 'bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300',
    }
  }
  if (status === 'blocked') {
    return {
      label: '阻塞',
      borderClass: 'stroke-amber-500 dark:stroke-amber-400',
      fillClass: 'fill-amber-50 dark:fill-amber-950/45',
      dotClass: 'fill-amber-500 dark:fill-amber-400',
      badgeClass: 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300',
    }
  }
  return {
    label: '待执行',
    borderClass: 'stroke-gray-300 dark:stroke-gray-600',
    fillClass: 'fill-white dark:fill-gray-800',
    dotClass: 'fill-gray-400 dark:fill-gray-500',
    badgeClass: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  }
}

export interface TaskDagGraphProps extends TaskDagCallbacks {
  tasks: readonly TaskBoardTask[]
  agentNameById?: ReadonlyMap<string, string>
  reviewStatusById?: ReadonlyMap<string, string>
  liveActivityByTaskId?: ReadonlyMap<string, TaskLiveActivity>
  latestTraceByTaskId?: ReadonlyMap<string, string>
  orientation?: DagOrientation
  scale?: number
  showTransitiveEdges?: boolean
  onExpand?: () => void
}

export function TaskDagGraph({
  tasks,
  agentNameById,
  reviewStatusById,
  liveActivityByTaskId,
  latestTraceByTaskId,
  orientation = 'vertical',
  scale = 1,
  showTransitiveEdges = false,
  onExpand,
  onOpenDiff,
  onOpenTrace,
  onRedo,
}: TaskDagGraphProps) {
  const markerId = useId().replace(/:/g, '')
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const layout = useMemo(
    () =>
      buildTaskDagLayout(tasks, {
        orientation,
        agentNameById,
        reviewStatusById,
        reduceTransitiveEdges: !showTransitiveEdges,
      }),
    [tasks, orientation, agentNameById, reviewStatusById, showTransitiveEdges],
  )

  const nodeById = useMemo(
    () => new Map(layout.nodes.map(n => [n.id, n])),
    [layout.nodes],
  )

  const activeFocusId = hoveredId ?? selectedId
  const selectedNode: DagNode | undefined = selectedId ? nodeById.get(selectedId) : undefined

  const connectedNodeIds = useMemo(() => {
    if (!activeFocusId) return null
    const set = new Set<string>([activeFocusId])
    for (const edge of layout.edges) {
      if (edge.fromId === activeFocusId) set.add(edge.toId)
      if (edge.toId === activeFocusId) set.add(edge.fromId)
    }
    return set
  }, [activeFocusId, layout.edges])

  if (layout.nodes.length === 0) {
    return null
  }

  const svgWidth = Math.round(layout.width * scale)
  const svgHeight = Math.round(layout.height * scale)

  return (
    <div className="space-y-2" data-testid="task-dag-container">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-xs text-gray-500 dark:text-gray-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-gray-400" />待执行
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-blue-500" />执行中
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-teal-500" />完成
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-emerald-600" />已合入
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-red-500" />失败
          </span>
        </div>
        {onExpand && (
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-1.5 text-xs gap-1"
            onClick={onExpand}
            title="在大窗口查看全景流程图"
          >
            <Maximize2 className="h-3 w-3" />
            全景
          </Button>
        )}
      </div>

      <div className="overflow-auto rounded-xl border border-border/80 bg-card p-1">
        <svg
          width={svgWidth}
          height={svgHeight}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-label="任务依赖 DAG 流程图"
          className="block mx-auto select-none"
        >
          <defs>
            <marker
              id={`dag-arrow-${markerId}`}
              markerWidth="7"
              markerHeight="7"
              refX="6"
              refY="3.5"
              orient="auto"
            >
              <path d="M0,0.5 L6.5,3.5 L0,6.5 z" className="fill-gray-400 dark:fill-gray-500" />
            </marker>
            <marker
              id={`dag-arrow-hi-${markerId}`}
              markerWidth="7"
              markerHeight="7"
              refX="6"
              refY="3.5"
              orient="auto"
            >
              <path d="M0,0.5 L6.5,3.5 L0,6.5 z" className="fill-blue-500 dark:fill-blue-400" />
            </marker>
            <clipPath id={`dag-node-clip-${markerId}`}>
              <rect x={0} y={0} width={layout.nodes[0]?.width ?? 122} height={layout.nodes[0]?.height ?? 60} rx={8} />
            </clipPath>
          </defs>

          {/* Edges drawn under nodes */}
          <g>
            {layout.edges.map(edge => {
              const isHighlighted =
                !!activeFocusId && (edge.fromId === activeFocusId || edge.toId === activeFocusId)
              const dimmed = !!activeFocusId && !isHighlighted
              const doneEdge = edge.fromStatus === 'completed'
              return (
                <path
                  key={edge.id}
                  d={edge.pathD}
                  fill="none"
                  strokeDasharray={edge.isTransitive ? '4 3' : undefined}
                  strokeWidth={isHighlighted ? 2.2 : 1.5}
                  className={
                    isHighlighted
                      ? 'stroke-blue-500 dark:stroke-blue-400 transition-opacity'
                      : doneEdge
                        ? 'stroke-teal-400/80 dark:stroke-teal-500/60 transition-opacity'
                        : 'stroke-gray-300 dark:stroke-gray-600 transition-opacity'
                  }
                  opacity={dimmed ? 0.22 : 0.95}
                  markerEnd={`url(#${isHighlighted ? `dag-arrow-hi-${markerId}` : `dag-arrow-${markerId}`})`}
                />
              )
            })}
          </g>

          {/* Task nodes */}
          <g>
            {layout.nodes.map(node => {
              const vis = getNodeVisual(node.status, node.reviewStatus)
              const isSelected = selectedId === node.id
              const dimmed = !!connectedNodeIds && !connectedNodeIds.has(node.id)
              const isRunning = node.status === 'in_progress' || node.status === 'reviewing'
              const isHorizontal = orientation === 'horizontal'
              const live = liveActivityByTaskId?.get(node.id)
              const liveToolText = isRunning && live?.runningTool
                ? `⚙ ${live.runningTool.toolName}`
                : null

              return (
                <g
                  key={node.id}
                  data-dag-node={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  className="cursor-pointer transition-opacity"
                  opacity={dimmed ? 0.35 : 1}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => setHoveredId(prev => (prev === node.id ? null : prev))}
                  onClick={() => setSelectedId(prev => (prev === node.id ? null : node.id))}
                >
                  <title>{`#${node.index} ${node.title}${node.agentName ? ` · ${node.agentName}` : ''}（${vis.label}）`}</title>
                  <rect
                    width={node.width}
                    height={node.height}
                    rx={8}
                    strokeWidth={isSelected ? 2.4 : 1.5}
                    strokeDasharray={node.isSystem ? '4 2' : undefined}
                    className={`${vis.fillClass} ${isSelected ? 'stroke-blue-600 dark:stroke-blue-400' : vis.borderClass}`}
                  />

                  {/* Clipped text layer prevents any CJK/long-word overflow outside card */}
                  <g clipPath={`url(#dag-node-clip-${markerId})`}>
                    <circle
                      cx={12}
                      cy={15}
                      r={3.5}
                      className={`${vis.dotClass} ${isRunning ? 'animate-pulse' : ''}`}
                    />
                    <text
                      x={21}
                      y={19}
                      className="fill-gray-500 dark:fill-gray-400 text-xs"
                    >
                      {truncateSvgLabel(
                        node.isSystem
                          ? '系统校验'
                          : node.agentName
                            ? `#${node.index} ${node.agentName}`
                            : `#${node.index}`,
                        isHorizontal ? 24 : 13,
                      )}
                    </text>

                    <text
                      x={10}
                      y={isHorizontal ? 43 : 39}
                      className="fill-gray-900 dark:fill-gray-100 text-xs font-medium"
                    >
                      {node.shortTitle}
                    </text>

                    <text
                      x={10}
                      y={isHorizontal ? 63 : 53}
                      className={
                        liveToolText
                          ? 'fill-blue-600 dark:fill-blue-400 text-xs font-medium'
                          : 'fill-gray-500 dark:fill-gray-400 text-xs'
                      }
                    >
                      {liveToolText
                        ? truncateSvgLabel(liveToolText, isHorizontal ? 24 : 14)
                        : isHorizontal
                          ? `${vis.label} · 依赖 ${node.dependencyIds.length}`
                          : vis.label}
                    </text>
                  </g>
                </g>
              )
            })}
          </g>
        </svg>
      </div>

      {layout.omittedTransitiveEdgeCount > 0 && (
        <p className="px-0.5 text-xs text-gray-400 dark:text-gray-500">
          已自动折叠 {layout.omittedTransitiveEdgeCount} 条冗余跨层连线，点击节点可查看完整依赖与操作。
        </p>
      )}

      {selectedNode && (
        <DagNodeActionBar
          node={selectedNode}
          liveActivity={liveActivityByTaskId?.get(selectedNode.id)}
          latestTraceHint={latestTraceByTaskId?.get(selectedNode.id)}
          onOpenDiff={onOpenDiff}
          onOpenTrace={onOpenTrace}
          onRedo={onRedo}
        />
      )}
    </div>
  )
}

function DagNodeActionBar({
  node,
  liveActivity,
  latestTraceHint,
  onOpenDiff,
  onOpenTrace,
  onRedo,
}: {
  node: DagNode
  liveActivity?: TaskLiveActivity
  latestTraceHint?: string
} & TaskDagCallbacks) {
  const vis = getNodeVisual(node.status, node.reviewStatus)
  const canDiff = !node.isSystem && !!node.reviewStatus && node.reviewStatus !== 'not_applicable' && !!onOpenDiff
  const canRedo = (node.status === 'failed' || node.status === 'blocked' || node.status === 'completed') && !!onRedo

  return (
    <div
      data-testid="dag-selected-bar"
      className="rounded-xl border border-border/80 bg-card p-3 space-y-2 text-xs shadow-[0_1px_2px_rgba(31,29,26,0.03)] dark:shadow-none"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-medium text-foreground break-words">
            #{node.index} {node.title}
          </div>
          <div className="mt-0.5 text-muted-foreground">
            {node.agentName || '未分配'} · 第 {node.layer + 1} 层 · 依赖 {node.dependencyIds.length} 项 · 下游 {node.dependentIds.length} 项
          </div>
        </div>
        <Badge variant="secondary" className={`shrink-0 text-xs ${vis.badgeClass}`}>
          {vis.label}
        </Badge>
      </div>
      <DagNodeLiveInspector
        node={node}
        liveActivity={liveActivity}
        latestTraceHint={latestTraceHint}
      />
      <div className="flex flex-wrap gap-1.5">
        {canDiff && (
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => onOpenDiff(node.id)}>
            查看 Diff
          </Button>
        )}
        {onOpenTrace && (
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => onOpenTrace(node.id)}>
            查看轨迹
          </Button>
        )}
        {canRedo && (
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => onRedo(node.id)}>
            重做
          </Button>
        )}
      </div>
    </div>
  )
}

export interface TaskDagDialogProps extends TaskDagCallbacks {
  open: boolean
  onOpenChange: (open: boolean) => void
  tasks: readonly TaskBoardTask[]
  agentNameById?: ReadonlyMap<string, string>
  reviewStatusById?: ReadonlyMap<string, string>
  liveActivityByTaskId?: ReadonlyMap<string, TaskLiveActivity>
  latestTraceByTaskId?: ReadonlyMap<string, string>
}

export function TaskDagDialog({
  open,
  onOpenChange,
  tasks,
  agentNameById,
  reviewStatusById,
  liveActivityByTaskId,
  latestTraceByTaskId,
  onOpenDiff,
  onOpenTrace,
  onRedo,
}: TaskDagDialogProps) {
  const [scale, setScale] = useState(1)
  const [showTransitive, setShowTransitive] = useState(false)

  return (
    <Dialog open={open} onOpenChange={onOpenChange} panelClassName="max-w-5xl">
      <DialogContent>
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <DialogTitle>任务依赖流程图（DAG）</DialogTitle>
              <DialogDescription>
                按真实依赖关系自动分层与并行排布；悬停节点高亮上下游连线，点击节点可直接查看 Diff / 轨迹 / 重做。
              </DialogDescription>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setShowTransitive(v => !v)}
              >
                {showTransitive ? '折叠冗余边' : '显示全部边'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={scale <= 0.5}
                onClick={() => setScale(s => Math.max(0.5, Number((s - 0.25).toFixed(2))))}
                aria-label="缩小"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </Button>
              <span className="text-xs tabular-nums text-gray-500 w-10 text-center">
                {Math.round(scale * 100)}%
              </span>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={scale >= 1.5}
                onClick={() => setScale(s => Math.min(1.5, Number((s + 0.25).toFixed(2))))}
                aria-label="放大"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </DialogHeader>

        <TaskDagGraph
          tasks={tasks}
          agentNameById={agentNameById}
          reviewStatusById={reviewStatusById}
          liveActivityByTaskId={liveActivityByTaskId}
          latestTraceByTaskId={latestTraceByTaskId}
          orientation="horizontal"
          scale={scale}
          showTransitiveEdges={showTransitive}
          onOpenDiff={onOpenDiff ? (id) => { onOpenChange(false); onOpenDiff(id) } : undefined}
          onOpenTrace={onOpenTrace ? (id) => { onOpenChange(false); onOpenTrace(id) } : undefined}
          onRedo={onRedo ? (id) => { onOpenChange(false); onRedo(id) } : undefined}
        />
      </DialogContent>
    </Dialog>
  )
}
