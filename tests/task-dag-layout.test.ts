import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildTaskDagLayout, truncateSvgLabel } from '@/lib/task-dag-layout'
import type { TaskBoardTask } from '@/lib/task-board'

describe('task-dag-layout', () => {
  it('空任务返回零尺寸空图', () => {
    const layout = buildTaskDagLayout([])
    expect(layout.nodes).toEqual([])
    expect(layout.edges).toEqual([])
    expect(layout.layerCount).toBe(0)
    expect(layout.width).toBe(0)
    expect(layout.height).toBe(0)
  })

  it('按拓扑分层排布并行分支并自动折叠 verify 的冗余传递边', () => {
    // 复刻 B4-Go 真实 10 任务拓扑：契约 → (后端链 ∥ 前端链) → QA → verify(依赖全部前 8 项)
    const tasks: TaskBoardTask[] = [
      { id: 't1', description: '编写 docs/api-contract.md 契约', status: 'completed', dependencies: '[]', assignedAgentId: 'be' },
      { id: 't2', description: '后端骨架与 SQLite', status: 'completed', dependencies: '["t1"]', assignedAgentId: 'be' },
      { id: 't3', description: '前端脚手架与类型', status: 'completed', dependencies: '["t1"]', assignedAgentId: 'fe' },
      { id: 't4', description: '意图解析与推荐引擎', status: 'completed', dependencies: '["t2"]', assignedAgentId: 'be' },
      { id: 't5', description: '流式聊天 UI', status: 'completed', dependencies: '["t3"]', assignedAgentId: 'fe' },
      { id: 't6', description: '对比引擎与 REST API', status: 'completed', dependencies: '["t4"]', assignedAgentId: 'be' },
      { id: 't7', description: '底部对比托盘与弹窗', status: 'in_progress', dependencies: '["t5"]', assignedAgentId: 'fe' },
      { id: 't8', description: 'SSE 聊天与会话续接', status: 'pending', dependencies: '["t6"]', assignedAgentId: 'be' },
      { id: 't9', description: 'QA 全栈验收与 README', status: 'pending', dependencies: '["t8","t7"]', assignedAgentId: 'qa' },
      {
        id: 'verify-1',
        description: '[系统验证任务] 验证以下产出物:\n- [t2] 后端\n- [t3] 前端',
        status: 'pending',
        dependencies: JSON.stringify(['t2', 't3', 't4', 't5', 't6', 't7', 't8', 't9']),
        assignedAgentId: 'qa',
      },
    ]

    const agents = new Map([
      ['be', '后端工程师'],
      ['fe', '前端工程师'],
      ['qa', '测试工程师'],
    ])
    const reviews = new Map([
      ['t1', 'accepted'],
      ['t2', 'pending'],
    ])

    const reduced = buildTaskDagLayout(tasks, {
      orientation: 'horizontal',
      agentNameById: agents,
      reviewStatusById: reviews,
    })

    expect(reduced.nodes).toHaveLength(10)
    expect(reduced.layerCount).toBe(7) // t1(0) -> t2/t3(1) -> t4/t5(2) -> t6/t7(3) -> t8(4) -> t9(5) -> verify-1(6)

    const byId = new Map(reduced.nodes.map(n => [n.id, n]))
    expect(byId.get('t1')!.layer).toBe(0)
    expect(byId.get('t2')!.layer).toBe(1)
    expect(byId.get('t3')!.layer).toBe(1)
    expect(byId.get('t9')!.layer).toBe(5)
    expect(byId.get('verify-1')!.layer).toBe(6)
    expect(byId.get('verify-1')!.isSystem).toBe(true)
    expect(byId.get('t1')!.reviewStatus).toBe('accepted')
    expect(byId.get('t2')!.agentName).toBe('后端工程师')

    // verify-1 声明的 8 条依赖里，t2..t8 都经过 t9 传递覆盖，默认折叠 7 条冗余边，只保留 t9 -> verify-1
    expect(reduced.omittedTransitiveEdgeCount).toBe(7)
    const verifyInEdges = reduced.edges.filter(e => e.toId === 'verify-1')
    expect(verifyInEdges.map(e => e.fromId)).toEqual(['t9'])

    // 关闭折叠时应完整保留全部 8 条入边，且标记冗余边 isTransitive=true
    const full = buildTaskDagLayout(tasks, { reduceTransitiveEdges: false })
    expect(full.omittedTransitiveEdgeCount).toBe(0)
    const fullVerifyIn = full.edges.filter(e => e.toId === 'verify-1')
    expect(fullVerifyIn).toHaveLength(8)
    expect(fullVerifyIn.filter(e => e.isTransitive)).toHaveLength(7)

    // 水平模式下每个下游节点 x 严格大于上游，且同层节点 y 不重叠
    for (const edge of reduced.edges) {
      const from = byId.get(edge.fromId)!
      const to = byId.get(edge.toId)!
      expect(to.x).toBeGreaterThan(from.x + from.width)
      expect(edge.pathD).toMatch(/^M \d+/)
    }
    expect(byId.get('t3')!.y).toBeGreaterThanOrEqual(byId.get('t2')!.y + byId.get('t2')!.height)
  })

  it('垂直模式（侧栏）同层横向居中无重叠、跨层纵向递进', () => {
    const tasks: TaskBoardTask[] = [
      { id: 'a', description: '前置任务', status: 'completed', dependencies: '[]' },
      { id: 'b', description: '并行任务一', status: 'completed', dependencies: '["a"]' },
      { id: 'c', description: '并行任务二', status: 'in_progress', dependencies: '["a"]' },
      { id: 'd', description: '汇合任务', status: 'pending', dependencies: '["b","c"]' },
    ]
    const layout = buildTaskDagLayout(tasks, { orientation: 'vertical' })
    const byId = new Map(layout.nodes.map(n => [n.id, n]))
    expect(byId.get('b')!.y).toBeGreaterThan(byId.get('a')!.y + byId.get('a')!.height)
    expect(byId.get('c')!.x).toBeGreaterThanOrEqual(byId.get('b')!.x + byId.get('b')!.width)
    expect(byId.get('d')!.y).toBeGreaterThan(byId.get('b')!.y + byId.get('b')!.height)
    expect(layout.width).toBeGreaterThan(0)
    expect(layout.height).toBeGreaterThan(0)
  })

  it('环依赖、自环、缺失依赖与无显式依赖的 verify 任务均安全降级不崩溃', () => {
    const tasks: TaskBoardTask[] = [
      { id: 'x', description: '环节点 X', status: 'pending', dependencies: '["y","x","missing"]' },
      { id: 'y', description: '环节点 Y', status: 'pending', dependencies: '["x"]' },
      { id: 'verify-tail', description: '[系统验证任务] 最终检查', status: 'pending', dependencies: '[]' },
    ]
    const layout = buildTaskDagLayout(tasks)
    expect(layout.nodes).toHaveLength(3)
    const x = layout.nodes.find(n => n.id === 'x')!
    const y = layout.nodes.find(n => n.id === 'y')!
    const verify = layout.nodes.find(n => n.id === 'verify-tail')!
    expect(verify.layer).toBeGreaterThan(Math.max(x.layer, y.layer)) // 无显式依赖的 system verify 自动排在所有用户任务之后
  })

  it('中英文混合标题按显示列宽截断', () => {
    expect(truncateSvgLabel('短标题', 16)).toBe('短标题')
    expect(truncateSvgLabel('实现底部悬浮多选对比托盘与响应式打磨', 16)).toBe('实现底部悬浮多…')
    expect(truncateSvgLabel('API contract spec for PhonePick', 16)).toBe('API contract sp…')
  })

  it('AgentPanel 已接线列表/流程图切换与放大弹窗', () => {
    const panel = readFileSync(join(process.cwd(), 'src/components/agent-panel.tsx'), 'utf8')
    expect(panel).toContain('TaskDagGraph')
    expect(panel).toContain('TaskDagDialog')
    expect(panel).toContain("setTaskViewMode('dag')")
    expect(panel).toContain('setDagDialogOpen(true)')
  })
})
