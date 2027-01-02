import { describe, it, expect, vi, beforeEach } from 'vitest'

// --- Mocks ---
const { mockMessageFindMany, mockTaskCount, mockTaskFindMany, mockTaskFindFirst, mockSessionUpdate, mockSessionUpdateMany, mockSessionFindUnique, mockMessageCreate, mockAgentFindFirst } = vi.hoisted(() => ({
  mockMessageFindMany: vi.fn().mockResolvedValue([]),
  mockTaskCount: vi.fn().mockResolvedValue(0),
  mockTaskFindMany: vi.fn().mockResolvedValue([]),
  mockTaskFindFirst: vi.fn().mockResolvedValue(null),
  mockSessionUpdate: vi.fn(),
  mockSessionUpdateMany: vi.fn(),
  mockSessionFindUnique: vi.fn(),
  mockMessageCreate: vi.fn(),
  mockAgentFindFirst: vi.fn().mockResolvedValue({ id: 'orch-id' }),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    message: { findMany: mockMessageFindMany, create: mockMessageCreate },
    task: { count: mockTaskCount, findMany: mockTaskFindMany, findFirst: mockTaskFindFirst },
    session: { update: mockSessionUpdate, updateMany: mockSessionUpdateMany, findUnique: mockSessionFindUnique },
    agent: { findFirst: mockAgentFindFirst },
  },
}))

const { mockGetOrchestratorDecision, mockExecuteSingleAgent, mockGetOrchestratorAgent } = vi.hoisted(() => ({
  mockGetOrchestratorDecision: vi.fn(),
  mockExecuteSingleAgent: vi.fn().mockResolvedValue({ result: 'agent reply' }),
  mockGetOrchestratorAgent: vi.fn().mockReturnValue({ platform: 'claude-code', apiKey: 'sk', model: 'test', baseUrl: '' }),
}))

vi.mock('@/lib/orchestrator', () => ({
  getOrchestratorDecision: mockGetOrchestratorDecision,
  executeSingleAgent: mockExecuteSingleAgent,
  getOrchestratorAgent: mockGetOrchestratorAgent,
}))

vi.mock('@/lib/services/context-builder', () => ({
  buildContextFromHistory: vi.fn().mockReturnValue('context'),
}))

const { mockDelegateToAgent, mockRunMultiAgentDiscussion } = vi.hoisted(() => ({
  mockDelegateToAgent: vi.fn(),
  mockRunMultiAgentDiscussion: vi.fn(),
}))

vi.mock('@/lib/services/review', () => ({
  delegateToAgent: mockDelegateToAgent,
  runMultiAgentDiscussion: mockRunMultiAgentDiscussion,
}))

const { mockHandlePMConfirm, mockHandleArchitectPlan, mockHandleAgentQA, mockTransitionToExecution, mockIsCodeTask, mockRecordPlanApproval } = vi.hoisted(() => ({
  mockHandlePMConfirm: vi.fn(),
  mockHandleArchitectPlan: vi.fn(),
  mockHandleAgentQA: vi.fn(),
  mockTransitionToExecution: vi.fn(),
  mockIsCodeTask: vi.fn().mockReturnValue(false),
  mockRecordPlanApproval: vi.fn().mockResolvedValue(false),
}))

vi.mock('@/lib/services/alignment', () => ({
  handlePMConfirm: mockHandlePMConfirm,
  handleArchitectPlan: mockHandleArchitectPlan,
  handleAgentQA: mockHandleAgentQA,
  transitionToExecution: mockTransitionToExecution,
  isCodeTask: mockIsCodeTask,
  recordPlanApproval: mockRecordPlanApproval,
}))

import { handleOrchestratorDecision, handleOrchestratorChat, parseDeclaredFiles, canDirectReplySelf } from '@/lib/services/chat-router'
import { TimeoutError } from '@/lib/orchestrator/timeout'

const sendEvent = vi.fn()
const agents = [
  { id: 'a1', name: 'PM', systemPrompt: '', platform: 'claude-code', expertise: 'product', model: '', baseUrl: '', apiKey: '', tools: '[]' },
  { id: 'a2', name: '架构师', systemPrompt: '', platform: 'claude-code', expertise: 'arch', model: '', baseUrl: '', apiKey: '', tools: '[]' },
]

beforeEach(() => {
  // resetAllMocks: 清空 pending mockResolvedValueOnce 队列（clearAllMocks 不清，跨测试泄漏）
  vi.resetAllMocks()
  mockMessageFindMany.mockResolvedValue([])
  mockTaskCount.mockResolvedValue(0)
  mockTaskFindMany.mockResolvedValue([])
  mockTaskFindFirst.mockResolvedValue(null)
  mockSessionUpdateMany.mockResolvedValue({ count: 1 }) // appendDecisionTrace 乐观锁写：默认成功（生命周期审查整改）
  mockIsCodeTask.mockReturnValue(false)
  mockExecuteSingleAgent.mockResolvedValue({ result: 'agent reply' })
  mockGetOrchestratorAgent.mockReturnValue({ platform: 'claude-code', apiKey: 'sk', model: 'test', baseUrl: '' })
})

// validateDecision 已由 state-machine（canonicalCorrect + applyTransition）替代，P1。
// 原 validateDecision 单测意图迁移到 tests/state-machine.test.ts + 下方 handleOrchestratorDecision 集成测试。

describe('handleOrchestratorDecision', () => {
  // 状态机复合态（phase × phaseStep）
  const idle = { phase: 'idle', phaseStep: '' }
  const alignPm = { phase: 'alignment', phaseStep: 'pm_confirm' }
  const alignArch = { phase: 'alignment', phaseStep: 'architect_plan' }
  const exec = { phase: 'execution', phaseStep: '' }
  it('sends "思考中" status first', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'self', message: 'hi', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ content: '思考中...' }))
  })

  it('action=delegate → calls delegateToAgent', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'delegate', target: 'PM', message: 'do it', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(mockDelegateToAgent).toHaveBeenCalledWith('PM', 'do it', 's1', agents, sendEvent, undefined)
  })

  it('action=discuss → calls runMultiAgentDiscussion', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'discuss', targets: ['PM', '架构师'], message: 'discuss', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(mockRunMultiAgentDiscussion).toHaveBeenCalledWith(['PM', '架构师'], 'discuss', 's1', agents, sendEvent, undefined)
  })

  it('action=discuss passes the session workDir to ACP-capable discussion', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'discuss', targets: ['PM', '架构师'], message: 'discuss', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle, undefined, '/project')
    expect(mockRunMultiAgentDiscussion).toHaveBeenCalledWith(['PM', '架构师'], 'discuss', 's1', agents, sendEvent, '/project')
  })

  it('action=align_confirm → calls handlePMConfirm', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_confirm', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignPm)
    // P4 T1 (声明vs实现 Finding 5): 决策点已记(append 成功) → 抑制,传 recordTrace:false 防双记
    expect(mockHandlePMConfirm).toHaveBeenCalledWith('hello', 's1', agents, sendEvent, { recordTrace: false })
  })

  it('action=align_decompose → calls handleArchitectPlan', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_decompose', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignArch)
    // P4 T1: 决策点已记 → 抑制,传 recordTrace:false 防 handleArchitectPlan 内部 transitionPhase 双记
    expect(mockHandleArchitectPlan).toHaveBeenCalledWith('hello', 's1', agents, sendEvent, { recordTrace: false })
  })

  it('action=align_qa → calls handleAgentQA', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_qa', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignArch)
    // P4 T1: 决策点已记 → 抑制 align_qa 入口写
    expect(mockHandleAgentQA).toHaveBeenCalledWith('hello', 's1', agents, sendEvent, undefined, { recordTrace: false })
  })

  it('action=execute → calls transitionToExecution', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'execute', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskFindMany.mockResolvedValueOnce([{ description: '有任务', declaredFiles: '[]' }]) // 非 idle,有任务即可执行
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    // P4 T1: 决策点已记 execute → 抑制内部 transitionPhase,传 recordExecuteTrace:false
    expect(mockTransitionToExecution).toHaveBeenCalledWith('s1', agents, sendEvent, 'hello', 'orch-ses', undefined, { recordExecuteTrace: false })
  })

  it('P4 T1 审查整改(攻击者⚠️3.2): 决策点 append 失败 → handler 不抑制(recordTrace:true 兜底补记)', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_confirm', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockSessionUpdateMany.mockRejectedValue(new Error('db down')) // 决策点 append 写库异常 → appendDecisionTrace 返回 null
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignPm)
    // decisionRecorded=false → 抑制转兜底补记: 否则该次 phase 写入无任何 trace
    expect(mockHandlePMConfirm).toHaveBeenCalledWith('hello', 's1', agents, sendEvent, { recordTrace: true })
  })

  it('action=execute with 0 tasks → redirect to align_decompose', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'execute', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskFindMany.mockResolvedValueOnce([])
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockHandleArchitectPlan).toHaveBeenCalled()
    expect(mockTransitionToExecution).not.toHaveBeenCalled()
  })

  it('P2 回归守卫 T1: idle + execute + 已有代码任务 → 确定性闸门拦截,redirect align_decompose', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'execute', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    // 旧代码只查 taskCount: count=1 会放行 execute;新代码闸门看 isCodeTask → 拒绝跳步
    mockTaskCount.mockResolvedValueOnce(1) // 保证旧代码(只读 count)下必红
    mockTaskFindMany.mockResolvedValueOnce([{ description: '实现登录', declaredFiles: '["src/login.ts"]' }])
    mockIsCodeTask.mockReturnValueOnce(true)
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(mockHandleArchitectPlan).toHaveBeenCalled()
    expect(mockTransitionToExecution).not.toHaveBeenCalled()
  })

  it('P2 闸门放行: idle + execute + 已有任务且全非代码 → 允许简单任务跳步', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'execute', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskFindMany.mockResolvedValueOnce([{ description: '整理文档', declaredFiles: '[]' }])
    mockIsCodeTask.mockReturnValueOnce(false)
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(mockTransitionToExecution).toHaveBeenCalled()
  })

  it('action=verify with target → calls delegateToAgent（验证不静默丢失）', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'verify', target: '架构师', message: '请验证产出物', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockDelegateToAgent).toHaveBeenCalledWith('架构师', '请验证产出物', 's1', agents, sendEvent, undefined)
  })

  it('action=verify without target → Orchestrator 自己验证（走 CLI 执行）', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'verify', target: null, message: '让我验证一下', reason: 'r' }, sessionId: 'orch-ses' })
    mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '/dir' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockDelegateToAgent).not.toHaveBeenCalled()
    expect(mockExecuteSingleAgent).toHaveBeenCalled()
  })

  it('action=done → transitionPhase 写 done 并发送 done 事件', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: 'all done', reason: 'r' }, sessionId: 'orch-ses' })
    mockSessionFindUnique.mockResolvedValueOnce({ phase: 'idle', phaseStep: '' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    // 回归守卫:必须经 transitionPhase(先读 state 再写),回退为裸 prisma.session.update 必红
    // P4 T1: transitionPhase 读 select 含 decisionTrace(补记代码驱动转移需读当前值)
    expect(mockSessionFindUnique).toHaveBeenCalledWith({ where: { id: 's1' }, select: { phase: true, phaseStep: true, decisionTrace: true } })
    expect(mockSessionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 's1' }), data: { phase: 'done', phaseStep: '' } })) // §3.2: 快照条件写
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'done' }))
    // P4 T1: 决策点记 done(1 次 updateMany) + transitionPhase recordTrace:false 抑制 trace → 不双记
    // §3.2: transitionPhase 的 phase 写也走 updateMany（快照条件写）→ 共 2 次（1 trace + 1 phase）
    expect(mockSessionUpdateMany).toHaveBeenCalledTimes(2)
  })

  it('P3 #12: action=done 但 phase 写入失败 → 报错并停止，不发送成功 done', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: 'all done', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskCount.mockResolvedValueOnce(0)
    mockSessionFindUnique.mockResolvedValue({ phase: 'idle', phaseStep: '', decisionTrace: null })
    mockSessionUpdateMany.mockResolvedValue({ count: 0 })

    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)

    expect(sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', content: expect.stringContaining('完成状态失败') }),
    )
    expect(sendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'awaiting_user_input', content: 'escalate' }),
    )
    expect(sendEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'done', content: 'all done' }),
    )
  })

  it('getOrchestratorDecision throws → falls back to handleOrchestratorChat', async () => {
    mockGetOrchestratorDecision.mockRejectedValueOnce(new Error('LLM down'))
    mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '/dir' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(mockExecuteSingleAgent).toHaveBeenCalled()
  })

  // ── P1 新增:状态机转移表集成测试(Hybrid 纠正 + escalate 回归守卫)──

  it('非法转移 → escalate(不静默): align_pm 提议 align_qa(无 history) → 需人工介入', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_qa', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignPm)
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('需人工介入') }))
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'awaiting_user_input', content: 'escalate' }))
    expect(mockHandleAgentQA).not.toHaveBeenCalled()
  })

  it('Hybrid 规则1: align_pm 提议 done → redirect align_decompose(推进架构师,非原地重确认)', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignPm)
    expect(mockHandleArchitectPlan).toHaveBeenCalled()
    expect(mockHandlePMConfirm).not.toHaveBeenCalled()
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('规范化纠正') }))
  })

  it('Hybrid 规则2: exec 提议 align_confirm → redirect execute(继续执行,不回退对齐)', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_confirm', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskFindMany.mockResolvedValueOnce([{ description: '有任务', declaredFiles: '[]' }])
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockTransitionToExecution).toHaveBeenCalled()
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('规范化纠正') }))
  })

  it('Hybrid 规则3: align_arch 提议 align_qa 但 Q&A 已答 → redirect execute', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_qa', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockMessageFindMany.mockResolvedValueOnce([
      { role: 'agent', agentId: '前端工程师', rawContent: '用什么框架？' },
      { role: 'user', agentId: null, rawContent: 'React' },
    ])
    mockTaskFindMany.mockResolvedValueOnce([{ description: '有任务', declaredFiles: '[]' }])
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignArch)
    expect(mockTransitionToExecution).toHaveBeenCalled()
    expect(mockHandleAgentQA).not.toHaveBeenCalled()
  })

  it('done 守卫(exec→done 需全员 completed): exec 态有未完成任务(含 failed/blocked) -> redirect execute 继续执行', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskCount.mockResolvedValueOnce(1) // done 守卫: U14 默认要求全部 completed（不含 blocked）
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockTaskCount).toHaveBeenCalledWith({ where: { sessionId: 's1', status: { not: 'completed' } } })
    expect(mockTransitionToExecution).toHaveBeenCalled()
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('未完成') }))
    // P3 声明vs实现审查 F5: done 守卫的 corrections 内容要有断言（reason 字符串改动会被拦）
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    expect(JSON.parse(traceCall![0].data.decisionTrace)[0].corrections)
      .toEqual([{ from: 'done', to: 'execute', reason: '还有 1 个未完成任务，继续执行' }])
  })

  it('done 守卫放行: exec 态无未完成任务 -> 直接 done', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskCount.mockResolvedValueOnce(0) // 无未完成任务
    mockSessionFindUnique.mockResolvedValueOnce({ phase: 'execution', phaseStep: '' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockTransitionToExecution).not.toHaveBeenCalled()
    expect(mockSessionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 's1' }), data: { phase: 'done', phaseStep: '' } })) // §3.2: 快照条件写
  })

  it('P2 回归守卫 T2: exec + done + verify 任务 blocked → 不关闭会话,redirect execute', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskCount.mockResolvedValueOnce(0) // blocked 计入 allDone,unfinished=0
    mockTaskFindMany.mockResolvedValueOnce([{ id: 'verify-1', description: '[系统验证任务] 验证', status: 'blocked', result: null }])
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    // 旧代码: blocked 不在 unfinished → 直接 done;新代码: verify 未完成 → redirect execute
    expect(mockTransitionToExecution).toHaveBeenCalled()
    // P3 起 session.update 会被 decisionTrace 写入调用——只断言"没写 done phase"（trace 写是设计内行为）
    expect(mockSessionUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { phase: 'done', phaseStep: '' } })) // §3.2: 快照条件写
    // P3 声明vs实现审查 F5: verify-blocked 变体的 corrections 内容断言
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    expect(JSON.parse(traceCall![0].data.decisionTrace)[0].corrections)
      .toEqual([{ from: 'done', to: 'execute', reason: '系统验证任务尚未执行（等待上游任务）' }])
  })

  it('P2 done-verify 放行: verify 已 completed + 合法 PASS → 正常 done', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskCount.mockResolvedValueOnce(0)
    mockTaskFindMany.mockResolvedValueOnce([{ id: 'verify-1', description: '[系统验证任务] 验证', status: 'completed', result: '检查完成\nVERIFY_RESULT: PASS' }])
    mockSessionFindUnique.mockResolvedValueOnce({ phase: 'execution', phaseStep: '' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockTransitionToExecution).not.toHaveBeenCalled()
    expect(mockSessionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 's1' }), data: { phase: 'done', phaseStep: '' } })) // §3.2: 快照条件写
  })

  it('P2 done-verify 守卫: completed 但缺少 VERIFY_RESULT 标记 → 不写 done,redirect execute', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskCount.mockResolvedValueOnce(0)
    mockTaskFindMany.mockResolvedValueOnce([{ id: 'verify-1', description: '[系统验证任务] 验证', status: 'completed', result: '最终结论：验证通过' }])
    mockSessionFindUnique.mockResolvedValueOnce({ phase: 'execution', phaseStep: '' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    expect(mockTransitionToExecution).toHaveBeenCalled()
    expect(mockSessionUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { phase: 'done', phaseStep: '' } }))
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    expect(JSON.parse(traceCall![0].data.decisionTrace)[0].corrections)
      .toEqual([{ from: 'done', to: 'execute', reason: '系统验证未通过或缺少合法的 VERIFY_RESULT 标记' }])
  })

  // ── P3 新增:决策输入 trace 回归守卫（§5.6 六字段,回退 trace 钩子必红）──

  it('P3 回归守卫: 决策点把决策输入写进 decisionTrace（6 字段可还原"为什么"）', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'execute', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskFindMany.mockResolvedValueOnce([{ description: '有任务', declaredFiles: '[]' }])
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, exec)
    // 回退 trace 钩子 → session.updateMany 无 decisionTrace 调用 → 必红
    expect(mockSessionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 's1' }),
      data: expect.objectContaining({ decisionTrace: expect.any(String) }),
    }))
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry).toMatchObject({
      decisionPoint: 'handleOrchestratorDecision',
      inputState: { phase: 'execution', phaseStep: '', state: 'exec' },
      llmProposal: { action: 'execute', reason: 'r' },
      corrections: [],
      validation: { passed: true, validator: 'applyTransition' },
      actualTransition: { from: 'exec', to: 'exec', action: 'execute', applied: true, escalated: false },
      ts: expect.any(String),
    })
  })

  it('P3 回归守卫: escalate 也写 trace（escalated=true, applied=false）', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'align_qa', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignPm)
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'awaiting_user_input', content: 'escalate' }))
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry.actualTransition).toMatchObject({ from: 'align_pm', to: 'align_pm', action: 'align_qa', applied: false, escalated: true })
    expect(entry.validation).toMatchObject({ passed: false, validator: 'applyTransition' })
  })

  it('P3 回归守卫: Object.prototype 成员名 action（toString）→ escalate 而非静默通过', async () => {
    // 攻击者审查抓出：旧代码 TRANSITIONS[state]?.[action] 属性链查找被 toString 继承属性命中 → 通过校验 → switch 无 case → 消息静默吞掉
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'toString', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'awaiting_user_input', content: 'escalate' }))
    expect(mockExecuteSingleAgent).not.toHaveBeenCalled()
    expect(mockDelegateToAgent).not.toHaveBeenCalled()
    expect(mockTransitionToExecution).not.toHaveBeenCalled()
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry.actualTransition).toMatchObject({ action: 'toString', escalated: true })
  })

  it('P3 回归守卫: 规范化纠正记进 corrections（被否决的备选）', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'done', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, alignPm)
    // align_pm + done → 规则1 纠正为 align_decompose
    expect(mockHandleArchitectPlan).toHaveBeenCalled()
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry.llmProposal).toMatchObject({ action: 'done', reason: 'r' })
    expect(entry.corrections).toEqual([{ from: 'done', to: 'align_decompose', reason: expect.stringContaining('规范化纠正') }])
    expect(entry.actualTransition).toMatchObject({ from: 'align_pm', to: 'align_arch', action: 'align_decompose', applied: true })
  })

  it('P3 回归守卫: idle→execute 闸门拦截记 corrections（execute 被否决）', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({ decision: { action: 'execute', message: '', reason: 'r' }, sessionId: 'orch-ses' })
    mockTaskFindMany.mockResolvedValueOnce([{ description: '实现登录', declaredFiles: '["src/login.ts"]' }])
    mockIsCodeTask.mockReturnValueOnce(true)
    await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
    expect(mockHandleArchitectPlan).toHaveBeenCalled()
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry.llmProposal).toMatchObject({ action: 'execute' })
    expect(entry.corrections).toEqual([{ from: 'execute', to: 'align_decompose', reason: '确定性闸门：需先对齐拆解' }])
  })
})

describe('parseDeclaredFiles (P2 安全解析,审查整改)', () => {
  it('畸形 JSON（字符串/数字/非数组）→ 降级为 []，不击穿决策点', () => {
    expect(parseDeclaredFiles('"src/login.ts"')).toEqual([]) // LLM 输出字符串而非数组
    expect(parseDeclaredFiles('123')).toEqual([])
    expect(parseDeclaredFiles('not json')).toEqual([])
    expect(parseDeclaredFiles('')).toEqual([])
    expect(parseDeclaredFiles(null)).toEqual([])
  })

  it('数组内非字符串元素被过滤,合法字符串保留', () => {
    expect(parseDeclaredFiles('["a.ts", 42, null, "b.ts"]')).toEqual(['a.ts', 'b.ts'])
  })

  it('合法数组原样返回', () => {
    expect(parseDeclaredFiles('["src/a.ts", "src/b.ts"]')).toEqual(['src/a.ts', 'src/b.ts'])
  })
})

describe('handleOrchestratorChat', () => {
  it('calls executeSingleAgent and saves result', async () => {
    mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '/dir' })
    await handleOrchestratorChat('hello', 's1', sendEvent, [{ name: 'PM', expertise: 'product', platform: 'claude-code' }])
    expect(mockExecuteSingleAgent).toHaveBeenCalled()
    expect(mockMessageCreate).toHaveBeenCalledWith({
      data: { role: 'orchestrator', rawContent: 'agent reply', sessionId: 's1' },
    })
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'done', content: 'agent reply' }))
  })

  it('uses isolated scratch dir (never process.cwd()) when projectDir is empty', async () => {
    mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '' })
    await handleOrchestratorChat('hello', 's1', sendEvent)
    const config = mockExecuteSingleAgent.mock.calls[0][0]
    expect(config.workDir).not.toBe(process.cwd())
    expect(config.workDir).toContain('agenthub-scratch')
  })
})

// ── ISSUE-028：决策失败显性回退（打日志 + 告知用户 + 记回退 trace，治理观测不允许静默旁路）──
describe('ISSUE-028 决策失败显性回退', () => {
  const idle = { phase: 'idle', phaseStep: '' }
  it('非超时错误 → console.error 透传原始错误 + 用户收到回退提示 + 回退 trace 落库 + 照常直连', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // parseJSON 失败的错误消息含原始输出前 200 字符——console.error 必须把它带出来（诊断层级要求）
      mockGetOrchestratorDecision.mockRejectedValueOnce(new Error('Failed to parse JSON from: {"action":"delegate","tar'))
      mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '/dir' })
      await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
      // ① console.error 含原始错误文本（前缀参数 + 正文参数）
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('[decision-fallback]'),
        expect.stringContaining('Failed to parse JSON from'),
      )
      // ② 用户被告知回退（不再静默）
      expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({
        type: 'text',
        content: expect.stringContaining('决策解析失败'),
      }))
      // ③ 回退 trace：与正常 self 决策同构（applied:true），decisionPoint=decision-fallback 可检索
      const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
      expect(traceCall).toBeDefined()
      const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
      expect(entry).toMatchObject({
        decisionPoint: 'decision-fallback',
        inputState: { phase: 'idle', phaseStep: '', state: 'idle' },
        llmProposal: { action: 'self', target: null, targets: null },
        corrections: [],
        validation: { passed: false, validator: 'decision-fallback' },
        actualTransition: { from: 'idle', to: 'idle', action: 'self', applied: true, escalated: false },
      })
      expect(entry.llmProposal.reason).toContain('决策解析失败回退')
      // ④ 回退后照常直连（原行为保留，旧用例 line:208 语义不回归）
      expect(mockExecuteSingleAgent).toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('TimeoutError → 维持原行为：错误事件 + 不记 trace + 不直连', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mockGetOrchestratorDecision.mockRejectedValueOnce(new TimeoutError(120000, 'getOrchestratorDecision'))
      await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
      expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', content: expect.stringContaining('决策超时') }))
      expect(mockSessionUpdateMany).not.toHaveBeenCalled()
      expect(mockExecuteSingleAgent).not.toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('回退 trace 写库失败（appendDecisionTrace 返回 null 契约）→ 直连仍继续不击穿', async () => {
    // 覆盖的是 updateMany 抛错路径（4 条 null 路径之一）；乐观锁重试超限路径对调用方等价（同返回 null）
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mockGetOrchestratorDecision.mockRejectedValueOnce(new Error('parse fail'))
      mockSessionUpdateMany.mockRejectedValue(new Error('db down'))
      mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '/dir' })
      await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
      expect(mockExecuteSingleAgent).toHaveBeenCalled()
      expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'done' }))
    } finally {
      errSpy.mockRestore()
    }
  })

  it('错误文本截断进 trace（200 上限）且不泄漏给用户事件（console 拿全文）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 300+ 字符错误，尾部标记用于判定"全文 vs 截断"
      const leakTail = 'A'.repeat(250) + 'LEAKMARKER'
      mockGetOrchestratorDecision.mockRejectedValueOnce(new Error(`Failed to parse JSON from: ${leakTail}`))
      mockSessionFindUnique.mockResolvedValueOnce({ projectDir: '/dir' })
      await handleOrchestratorDecision('hello', 's1', agents, sendEvent, idle)
      // console 拿全文（JSON.stringify 转义后标记仍在）
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('[decision-fallback]'),
        expect.stringContaining('LEAKMARKER'),
      )
      const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
      const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
      // trace reason：前缀(10 字符) + 截断 200 → ≤210，尾部标记（250 字符外）被截掉
      expect(entry.llmProposal.reason).toContain('决策解析失败回退')
      expect(entry.llmProposal.reason.length).toBeLessThanOrEqual(210)
      expect(entry.llmProposal.reason).not.toContain('LEAKMARKER')
      // 用户事件不泄漏原始错误文本（安全属性：错误只进 console 与 trace）
      const leaked = sendEvent.mock.calls.some(
        c => typeof c[0].content === 'string' && c[0].content.includes('LEAKMARKER'),
      )
      expect(leaked).toBe(false)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('execution 阶段有 pending 任务且用户明确发「继续执行」时，前置直通 execute 且不调用 LLM 决策', async () => {
    mockTaskCount.mockResolvedValueOnce(2)

    await handleOrchestratorDecision('继续执行', 's1', agents, sendEvent, { phase: 'execution', phaseStep: '' })

    expect(mockGetOrchestratorDecision).not.toHaveBeenCalled()
    expect(mockTransitionToExecution).toHaveBeenCalledTimes(1)
    expect(mockDelegateToAgent).not.toHaveBeenCalled()
  })
})

describe('Phase 2.10 P0: deterministic explicit execution intent (pre-LLM direct route)', () => {
  it('「确认需求，拆解方案」 in align_pm routes directly to align_decompose with 0 LLM calls', async () => {
    await handleOrchestratorDecision(
      '确认需求，请由架构师拆解架构方案与可执行任务计划',
      's1',
      agents,
      sendEvent,
      { phase: 'alignment', phaseStep: 'pm_confirm' },
    )

    expect(mockGetOrchestratorDecision).not.toHaveBeenCalled()
    expect(mockHandleArchitectPlan).toHaveBeenCalledTimes(1)
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry.decisionPoint).toBe('explicit-intent-direct')
    expect(entry.actualTransition).toMatchObject({ from: 'align_pm', to: 'align_arch', action: 'align_decompose', applied: true })
  })

  it('「确认执行」 in align_arch with pending tasks bypasses LLM router directly to execute', async () => {
    mockTaskCount.mockResolvedValueOnce(2)

    await handleOrchestratorDecision('确认执行', 's1', agents, sendEvent, { phase: 'alignment', phaseStep: 'architect_plan' })

    expect(mockGetOrchestratorDecision).not.toHaveBeenCalled()
    expect(mockTransitionToExecution).toHaveBeenCalledTimes(1)
    expect(mockExecuteSingleAgent).not.toHaveBeenCalled()
    const traceCall = mockSessionUpdateMany.mock.calls.find(c => c[0].data?.decisionTrace)
    const entry = JSON.parse(traceCall![0].data.decisionTrace)[0]
    expect(entry.decisionPoint).toBe('explicit-intent-direct')
    expect(entry.actualTransition).toMatchObject({ from: 'align_arch', to: 'exec', action: 'execute', applied: true })
  })

  it('「继续执行」 in exec with pending tasks bypasses LLM router directly to execute', async () => {
    mockTaskCount.mockResolvedValueOnce(1)

    await handleOrchestratorDecision('继续执行', 's1', agents, sendEvent, { phase: 'execution', phaseStep: '' })

    expect(mockGetOrchestratorDecision).not.toHaveBeenCalled()
    expect(mockTransitionToExecution).toHaveBeenCalledTimes(1)
    expect(mockExecuteSingleAgent).not.toHaveBeenCalled()
  })

  it('does not bypass LLM router for non-explicit chat messages even when pending tasks exist', async () => {
    mockGetOrchestratorDecision.mockResolvedValueOnce({
      decision: { action: 'self', message: '你好', reason: 'greeting' },
    })

    await handleOrchestratorDecision('帮我看看这个接口', 's1', agents, sendEvent, { phase: 'execution', phaseStep: '' })

    expect(mockGetOrchestratorDecision).toHaveBeenCalledTimes(1)
    expect(mockExecuteSingleAgent).toHaveBeenCalledTimes(1)
    expect(mockTransitionToExecution).not.toHaveBeenCalled()
  })

  it('action=self with substantive natural reply answers directly without a second cold-start CLI call', async () => {
    mockMessageCreate.mockResolvedValueOnce({ id: 'msg-self-direct' })
    mockGetOrchestratorDecision.mockResolvedValueOnce({
      decision: {
        action: 'self',
        message: '你好！我是协调者，直接发需求就能安排架构师与工程师开始协作。',
        reason: '普通问候可直接回复',
      },
      sessionId: 'orch-ses',
    })

    await handleOrchestratorDecision('你好，介绍一下你自己', 's1', agents, sendEvent, { phase: 'idle', phaseStep: '' })

    expect(mockExecuteSingleAgent).not.toHaveBeenCalled()
    expect(mockMessageCreate).toHaveBeenCalledWith({
      data: {
        role: 'orchestrator',
        rawContent: '你好！我是协调者，直接发需求就能安排架构师与工程师开始协作。',
        sessionId: 's1',
      },
    })
    expect(sendEvent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'orchestrator',
      type: 'done',
      content: '你好！我是协调者，直接发需求就能安排架构师与工程师开始协作。',
      messageId: 'msg-self-direct',
    }))
  })

  it('canDirectReplySelf falls back to full CLI chat for workspace probes, placeholders, or attachments', () => {
    expect(canDirectReplySelf('你好', '你好！有什么开发任务可以帮到你？')).toBe(true)
    expect(canDirectReplySelf('帮我查看一下 src/app/page.tsx 的代码', '好的，我帮你看一下这个文件。')).toBe(false)
    expect(canDirectReplySelf('帮我排查一下日志报错', '我来帮你查一下错误日志。')).toBe(false)
    expect(canDirectReplySelf('你好', 'hi')).toBe(false)
    expect(canDirectReplySelf('你好', '启动对齐流程，交由处理')).toBe(false)
    expect(canDirectReplySelf('你好', '你好！有什么可以帮到你？', true)).toBe(false)
  })
})
