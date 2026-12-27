import {
  isSystemTask,
  parseTaskDependencies,
  systemTaskTitle,
  taskDisplayTitle,
  type TaskBoardTask,
} from './task-board'

export type DagOrientation = 'vertical' | 'horizontal'

export interface DagNode {
  id: string
  index: number
  title: string
  shortTitle: string
  status: string
  reviewStatus: string
  agentName?: string
  isSystem: boolean
  layer: number
  orderInLayer: number
  x: number
  y: number
  width: number
  height: number
  dependencyIds: string[]
  directDependencyIds: string[]
  dependentIds: string[]
}

export interface DagEdge {
  id: string
  fromId: string
  toId: string
  isTransitive: boolean
  pathD: string
  fromStatus: string
  toStatus: string
}

export interface DagLayout {
  orientation: DagOrientation
  width: number
  height: number
  layerCount: number
  nodes: DagNode[]
  edges: DagEdge[]
  omittedTransitiveEdgeCount: number
}

export interface BuildTaskDagOptions {
  orientation?: DagOrientation
  agentNameById?: ReadonlyMap<string, string>
  reviewStatusById?: ReadonlyMap<string, string>
  /** Default true: hide redundant shortcut edges (A -> C when A -> B -> C exists) to keep verify/fan-in readable. */
  reduceTransitiveEdges?: boolean
}

const LAYOUT_METRICS: Record<
  DagOrientation,
  {
    nodeW: number
    nodeH: number
    gapCross: number
    gapMain: number
    padX: number
    padY: number
    titleMaxCols: number
  }
> = {
  vertical: {
    nodeW: 122,
    nodeH: 60,
    gapCross: 12,
    gapMain: 34,
    padX: 8,
    padY: 12,
    titleMaxCols: 16,
  },
  horizontal: {
    nodeW: 192,
    nodeH: 76,
    gapCross: 20,
    gapMain: 58,
    padX: 20,
    padY: 20,
    titleMaxCols: 28,
  },
}

/** Display-width-aware truncation (CJK = 2 cols, ASCII = 1 col) so SVG labels never overflow nodes. */
export function truncateSvgLabel(text: string, maxCols: number): string {
  let cols = 0
  let out = ''
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 0x7f ? 2 : 1
    if (cols + w > maxCols - 1) {
      return `${out}…`
    }
    out += ch
    cols += w
  }
  return out
}

/**
 * Pure DAG topological layout for AgentHub tasks.
 * - Zero React / Node dependencies (safe in browser & Vitest).
 * - Cycle-safe & missing-dep-safe (fail-open to layer 0).
 * - Transitive reduction folds redundant verify fan-in lines so multi-lane pipelines stay clean.
 * - Barycenter ordering minimizes edge crossings across parallel backend/frontend lanes.
 */
export function buildTaskDagLayout(
  tasks: readonly TaskBoardTask[],
  options: BuildTaskDagOptions = {},
): DagLayout {
  const orientation: DagOrientation = options.orientation ?? 'horizontal'
  const reduceTransitiveEdges = options.reduceTransitiveEdges ?? true
  const m = LAYOUT_METRICS[orientation]

  if (tasks.length === 0) {
    return {
      orientation,
      width: 0,
      height: 0,
      layerCount: 0,
      nodes: [],
      edges: [],
      omittedTransitiveEdgeCount: 0,
    }
  }

  const byId = new Map(tasks.map(t => [t.id, t]))
  const orderIndex = new Map(tasks.map((t, idx) => [t.id, idx]))

  // 1. Clean dependency lists (existing tasks only, no self-loops, deduplicated)
  const depsMap = new Map<string, string[]>()
  for (const task of tasks) {
    const raw = parseTaskDependencies(task.dependencies)
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const dep of raw) {
      if (dep === task.id || !byId.has(dep) || seen.has(dep)) continue
      seen.add(dep)
      cleaned.push(dep)
    }
    depsMap.set(task.id, cleaned)
  }

  // 2. Topological layer assignment (memoized, cycle-safe)
  const layerMemo = new Map<string, number>()
  const visiting = new Set<string>()
  const layerOf = (id: string): number => {
    const cached = layerMemo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    const deps = depsMap.get(id) ?? []
    const layer = deps.length > 0 ? Math.max(...deps.map(layerOf)) + 1 : 0
    visiting.delete(id)
    layerMemo.set(id, layer)
    return layer
  }

  let maxUserLayer = -1
  for (const task of tasks) {
    const l = layerOf(task.id)
    if (!isSystemTask(task.description, task.id) && l > maxUserLayer) {
      maxUserLayer = l
    }
  }
  // System verification tasks without explicit deps naturally sink to the final layer.
  for (const task of tasks) {
    if (isSystemTask(task.description, task.id) && (depsMap.get(task.id)?.length ?? 0) === 0 && maxUserLayer >= 0) {
      layerMemo.set(task.id, maxUserLayer + 1)
    }
  }

  // 3. Build ancestor reachability (cycle-safe) for transitive reduction
  const ancestorsCache = new Map<string, Set<string>>()
  const getAncestors = (id: string, stack = new Set<string>()): Set<string> => {
    const cached = ancestorsCache.get(id)
    if (cached) return cached
    const result = new Set<string>()
    if (stack.has(id)) return result
    stack.add(id)
    for (const dep of depsMap.get(id) ?? []) {
      result.add(dep)
      for (const grand of getAncestors(dep, stack)) {
        result.add(grand)
      }
    }
    stack.delete(id)
    if (stack.size === 0) ancestorsCache.set(id, result)
    return result
  }

  const directDepsMap = new Map<string, string[]>()
  const transitiveEdgePairs = new Set<string>()
  let omittedTransitiveEdgeCount = 0

  for (const task of tasks) {
    const deps = depsMap.get(task.id) ?? []
    const direct: string[] = []
    for (const dep of deps) {
      const coveredByOtherDep = deps.some(
        other => other !== dep && getAncestors(other).has(dep),
      )
      if (coveredByOtherDep) {
        transitiveEdgePairs.add(`${dep}->${task.id}`)
        if (reduceTransitiveEdges) {
          omittedTransitiveEdgeCount++
          continue
        }
      }
      direct.push(dep)
    }
    directDepsMap.set(task.id, direct)
  }

  // 4. Group by layer and apply single-pass barycenter ordering to reduce lane crossings
  const layerBuckets = new Map<number, TaskBoardTask[]>()
  for (const task of tasks) {
    const l = layerMemo.get(task.id) ?? 0
    const bucket = layerBuckets.get(l) ?? []
    bucket.push(task)
    layerBuckets.set(l, bucket)
  }

  const sortedLayers = [...layerBuckets.keys()].sort((a, b) => a - b)
  const layerPosition = new Map<string, number>()

  for (const layer of sortedLayers) {
    const bucket = layerBuckets.get(layer)!
    bucket.sort((a, b) => {
      const aParents = directDepsMap.get(a.id) ?? []
      const bParents = directDepsMap.get(b.id) ?? []
      const aScore = aParents.length > 0
        ? aParents.reduce((sum, p) => sum + (layerPosition.get(p) ?? 0), 0) / aParents.length
        : (orderIndex.get(a.id) ?? 0)
      const bScore = bParents.length > 0
        ? bParents.reduce((sum, p) => sum + (layerPosition.get(p) ?? 0), 0) / bParents.length
        : (orderIndex.get(b.id) ?? 0)
      if (aScore !== bScore) return aScore - bScore
      return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0)
    })
    bucket.forEach((task, idx) => layerPosition.set(task.id, idx))
  }

  // 5. Compute centered coordinates per layer
  const maxBucketSize = Math.max(...sortedLayers.map(l => layerBuckets.get(l)!.length))
  const crossSpanMax = maxBucketSize * (orientation === 'horizontal' ? m.nodeH : m.nodeW)
    + Math.max(0, maxBucketSize - 1) * m.gapCross

  const mainSpanTotal = sortedLayers.length * (orientation === 'horizontal' ? m.nodeW : m.nodeH)
    + Math.max(0, sortedLayers.length - 1) * m.gapMain

  const width = orientation === 'horizontal'
    ? mainSpanTotal + m.padX * 2
    : crossSpanMax + m.padX * 2
  const height = orientation === 'horizontal'
    ? crossSpanMax + m.padY * 2
    : mainSpanTotal + m.padY * 2

  const dependentsMap = new Map<string, string[]>()
  for (const task of tasks) dependentsMap.set(task.id, [])
  for (const task of tasks) {
    for (const dep of directDepsMap.get(task.id) ?? []) {
      dependentsMap.get(dep)?.push(task.id)
    }
  }

  const nodes: DagNode[] = []
  const nodeById = new Map<string, DagNode>()

  sortedLayers.forEach((layer, layerIdx) => {
    const bucket = layerBuckets.get(layer)!
    const count = bucket.length
    const crossItemSize = orientation === 'horizontal' ? m.nodeH : m.nodeW
    const bucketCrossSpan = count * crossItemSize + Math.max(0, count - 1) * m.gapCross
    const crossOffset = (crossSpanMax - bucketCrossSpan) / 2

    bucket.forEach((task, itemIdx) => {
      const sys = isSystemTask(task.description, task.id)
      const fullTitle = sys ? systemTaskTitle(task.description) : taskDisplayTitle(task.description, 88)
      const shortTitle = truncateSvgLabel(fullTitle, m.titleMaxCols)
      const x = orientation === 'horizontal'
        ? m.padX + layerIdx * (m.nodeW + m.gapMain)
        : m.padX + crossOffset + itemIdx * (m.nodeW + m.gapCross)
      const y = orientation === 'horizontal'
        ? m.padY + crossOffset + itemIdx * (m.nodeH + m.gapCross)
        : m.padY + layerIdx * (m.nodeH + m.gapMain)

      const node: DagNode = {
        id: task.id,
        index: (orderIndex.get(task.id) ?? 0) + 1,
        title: fullTitle,
        shortTitle,
        status: task.status,
        reviewStatus: options.reviewStatusById?.get(task.id) ?? '',
        agentName: task.assignedAgentId ? options.agentNameById?.get(task.assignedAgentId) : undefined,
        isSystem: sys,
        layer: layerIdx,
        orderInLayer: itemIdx,
        x,
        y,
        width: m.nodeW,
        height: m.nodeH,
        dependencyIds: depsMap.get(task.id) ?? [],
        directDependencyIds: directDepsMap.get(task.id) ?? [],
        dependentIds: dependentsMap.get(task.id) ?? [],
      }
      nodes.push(node)
      nodeById.set(node.id, node)
    })
  })

  // 6. Build smooth cubic Bezier paths between nodes
  const edges: DagEdge[] = []
  for (const node of nodes) {
    for (const depId of node.directDependencyIds) {
      const from = nodeById.get(depId)
      if (!from) continue
      const isTransitive = transitiveEdgePairs.has(`${from.id}->${node.id}`)
      let pathD: string
      if (orientation === 'horizontal') {
        const x1 = from.x + from.width
        const y1 = from.y + from.height / 2
        const x2 = node.x
        const y2 = node.y + node.height / 2
        const dx = Math.max(24, Math.abs(x2 - x1) * 0.45)
        pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      } else {
        const x1 = from.x + from.width / 2
        const y1 = from.y + from.height
        const x2 = node.x + node.width / 2
        const y2 = node.y
        const dy = Math.max(18, Math.abs(y2 - y1) * 0.48)
        pathD = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`
      }
      edges.push({
        id: `${from.id}->${node.id}`,
        fromId: from.id,
        toId: node.id,
        isTransitive,
        pathD,
        fromStatus: from.status,
        toStatus: node.status,
      })
    }
  }

  return {
    orientation,
    width: Math.ceil(width),
    height: Math.ceil(height),
    layerCount: sortedLayers.length,
    nodes,
    edges,
    omittedTransitiveEdgeCount,
  }
}
