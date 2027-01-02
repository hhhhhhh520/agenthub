// contract v1 §1.2 a (action 3): outputSchema 流转测试
// 验证：
//   1. 架构师统一规划 prompt 包含 output_schema 与 declared_files 指令
//   2. handleArchitectPlan 解析架构师的 output_schema 字段并写入 DB
//   3. 无架构师成员时也走同一 compilePlan 编译链产出带 outputSchema 的 Task
//   4. formatArchitectPlan 在 outputSchema 存在时展示
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { buildArchitectPlanPrompt } from '@/lib/services/plan-compiler'

// ───────── 1. Prompt 直接断言 ─────────
describe('contract v1 §1.2 a: 架构师 prompt 包含 output_schema 指令', () => {
  const samplePrompt = buildArchitectPlanPrompt({
    requestText: '建一个登录页',
    agents: [{ name: '前端', expertise: '前端开发', platform: 'opencode', tools: '[]' }],
  })

  it('buildArchitectPlanPrompt 包含 output_schema 字段说明', () => {
    expect(samplePrompt).toContain('output_schema')
    expect(samplePrompt).toMatch(/"output_schema"/)
  })

  it('buildArchitectPlanPrompt 强化 declared_files 校验语义（不再是软提示）', () => {
    expect(samplePrompt).toContain('declared_files')
    expect(samplePrompt).toMatch(/校验|硬校验|边界/)
  })
})

// ───────── 2. handleArchitectPlan 解析 + 持久化 outputSchema ─────────
const mocks = vi.hoisted(() => ({
  mockTaskFindMany: vi.fn(),
  mockTaskCreate: vi.fn(),
  mockTaskFindFirst: vi.fn(),
  mockTaskUpdate: vi.fn(),
  mockTransaction: vi.fn(),
  mockSessionUpdate: vi.fn(),
  mockSessionUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
  mockSessionFindUnique: vi.fn(),
  mockMessageFindMany: vi.fn().mockResolvedValue([]),
  mockMessageCreate: vi.fn(),
  mockSessionMemberFindUnique: vi.fn(),
  mockExecuteSingleAgent: vi.fn(),
  mockGetOrchestratorAgent: vi.fn().mockResolvedValue({ id: 'orch-1', platform: 'claude-code', model: '', baseUrl: '', apiKey: '' }),
  mockParseJSON: vi.fn(),
  mockFormatArchitectPlan: vi.fn().mockReturnValue('plan summary'),
  mockSendEvent: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  prisma: {
    task: { findMany: mocks.mockTaskFindMany, create: mocks.mockTaskCreate, findFirst: mocks.mockTaskFindFirst, update: mocks.mockTaskUpdate },
    $transaction: mocks.mockTransaction,
    session: { update: mocks.mockSessionUpdate, updateMany: mocks.mockSessionUpdateMany, findUnique: mocks.mockSessionFindUnique },
    message: { findMany: mocks.mockMessageFindMany, create: mocks.mockMessageCreate },
    sessionMember: { findUnique: mocks.mockSessionMemberFindUnique },
  },
}))

vi.mock('@/lib/orchestrator', async () => {
  const actual = await vi.importActual<typeof import('@/lib/orchestrator')>('@/lib/orchestrator')
  return {
    ...actual,
    executeSingleAgent: mocks.mockExecuteSingleAgent,
    getOrchestratorAgent: mocks.mockGetOrchestratorAgent,
    parseJSON: mocks.mockParseJSON,
    formatArchitectPlan: mocks.mockFormatArchitectPlan,
  }
})

import { handleArchitectPlan } from '@/lib/services/alignment'

mocks.mockTransaction.mockImplementation(async (fn: (tx: any) => Promise<any>) => fn({
  task: {
    create: mocks.mockTaskCreate,
    findFirst: mocks.mockTaskFindFirst,
    update: mocks.mockTaskUpdate,
    findMany: mocks.mockTaskFindMany,
  },
}))

describe('contract v1 §1.2 a: handleArchitectPlan 持久化 outputSchema', () => {
  const archAgent = {
    id: 'arch1', name: '架构师', systemPrompt: '', platform: 'claude-code',
    expertise: '架构设计', model: '', baseUrl: '', apiKey: '', tools: '[]',
  }
  const feAgent = {
    id: 'fe1', name: '前端', systemPrompt: '', platform: 'opencode',
    expertise: '前端开发', model: '', baseUrl: '', apiKey: '', tools: '[]',
  }
  const beAgent = {
    id: 'be1', name: '后端', systemPrompt: '', platform: 'codex',
    expertise: '后端开发', model: '', baseUrl: '', apiKey: '', tools: '[]',
  }
  const teamAgents = [archAgent, feAgent, beAgent]

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.mockMessageFindMany.mockResolvedValue([{ role: 'user', rawContent: '建一个登录页' }])
    mocks.mockSessionFindUnique.mockResolvedValue({ phase: 'idle', phaseStep: '', projectDir: '', permissionMode: 'default' })
    mocks.mockSessionMemberFindUnique.mockResolvedValue(null)
    mocks.mockSessionUpdate.mockResolvedValue({})
    mocks.mockMessageCreate.mockResolvedValue({})
    mocks.mockTaskCreate.mockResolvedValue({})
    mocks.mockTaskFindFirst.mockResolvedValue(null)
  })

  // ISSUE-008: 代码任务会触发系统自动追加 verify 任务(verify- 前缀),与架构师拆解的任务无关。
  // 本组测试只关心架构师任务的 outputSchema,过滤掉 verify 任务的 create 调用。
  function archCreateCalls() {
    return mocks.mockTaskCreate.mock.calls.filter(([arg]) => !String(arg.data.id).startsWith('verify-'))
  }

  it('架构师输出的 output_schema 被持久化到 Task.outputSchema（JSON 字符串）', async () => {
    mocks.mockExecuteSingleAgent.mockResolvedValue({ result: 'mock-arch-output' })
    mocks.mockParseJSON.mockReturnValue({
      tasks: [
        {
          id: 1,
          description: '写登录组件',
          assignedAgent: '前端',
          dependencies: [],
          declared_files: ['src/login.tsx', 'src/login.test.tsx'],
          output_schema: ['component_path:string - 组件路径', 'exports:string[] - 导出名'],
          acceptance_commands: ['npm test'],
        },
      ],
    })

    await handleArchitectPlan('msg', 's1', teamAgents, mocks.mockSendEvent as any)

    expect(archCreateCalls()).toHaveLength(1)
    const createCall = archCreateCalls()[0][0]
    expect(createCall.data.outputSchema).toBeDefined()
    expect(createCall.data.outputSchema).not.toBeNull()
    // 应该是 JSON 字符串
    const parsedSchema = JSON.parse(createCall.data.outputSchema)
    expect(parsedSchema).toEqual([
      'component_path:string - 组件路径',
      'exports:string[] - 导出名',
    ])
  })

  it('架构师没输出 output_schema 时，DB 写入 null（不抛错，向后兼容）', async () => {
    mocks.mockExecuteSingleAgent.mockResolvedValue({ result: 'mock-arch-output' })
    mocks.mockParseJSON.mockReturnValue({
      tasks: [
        {
          id: 1,
          description: '写登录组件',
          assignedAgent: '前端',
          dependencies: [],
          declared_files: ['src/login.tsx', 'src/login.test.tsx'],
          acceptance_commands: ['npm test'],
          // 没有 output_schema
        },
      ],
    })

    await handleArchitectPlan('msg', 's1', teamAgents, mocks.mockSendEvent as any)

    expect(archCreateCalls()).toHaveLength(1)
    const createCall = archCreateCalls()[0][0]
    expect(createCall.data.outputSchema).toBeNull()
  })

  it('多 task 各自的 outputSchema 独立持久化', async () => {
    mocks.mockExecuteSingleAgent.mockResolvedValue({ result: 'mock-arch-output' })
    mocks.mockParseJSON.mockReturnValue({
      tasks: [
        { id: 1, description: 't1', assignedAgent: '前端', dependencies: [], declared_files: ['a.ts', 'a.test.ts'], output_schema: ['x:string - x 含义'], acceptance_commands: ['npm test'] },
        { id: 2, description: 't2', assignedAgent: '后端', dependencies: [1], declared_files: ['b.ts', 'b.test.ts'], output_schema: ['y:number - y 含义'], acceptance_commands: ['npm test'] },
      ],
    })

    await handleArchitectPlan('msg', 's1', teamAgents, mocks.mockSendEvent as any)

    expect(archCreateCalls()).toHaveLength(2)
    const schemas = archCreateCalls().map((c: any) => JSON.parse(c[0].data.outputSchema))
    expect(schemas).toContainEqual(['x:string - x 含义'])
    expect(schemas).toContainEqual(['y:number - y 含义'])
  })

  it('ISSUE-011 F4: 主路径的 archPrompt 注入技术栈一致性约束', async () => {
    mocks.mockExecuteSingleAgent.mockResolvedValue({ result: 'mock-arch-output' })
    mocks.mockParseJSON.mockReturnValue({
      tasks: [
        {
          id: 1,
          description: '写登录组件',
          assignedAgent: '前端',
          dependencies: [],
          declared_files: ['src/login.tsx', 'src/login.test.tsx'],
          acceptance_commands: ['npm test'],
        },
      ],
    })

    await handleArchitectPlan('建一个登录页', 's1', teamAgents, mocks.mockSendEvent as any)

    expect(mocks.mockExecuteSingleAgent).toHaveBeenCalledTimes(1)
    const archPrompt = mocks.mockExecuteSingleAgent.mock.calls[0][1] as string
    expect(archPrompt).toContain('技术栈一致性约束')
    expect(archPrompt).toContain('declared_files 的文件后缀一致')
    expect(archPrompt).toContain('不得写成其他技术栈（如 Python）')
  })

  it('无架构师成员时复用 Orchestrator 配置走同一 compilePlan 链并持久化 outputSchema', async () => {
    mocks.mockGetOrchestratorAgent.mockResolvedValue({ id: 'orch-1', platform: 'opencode', model: 'm1', baseUrl: '', apiKey: '' })
    mocks.mockExecuteSingleAgent.mockResolvedValue({ result: 'mock-arch-output' })
    mocks.mockParseJSON.mockReturnValue({
      tasks: [
        {
          id: 1,
          description: '写登录组件',
          assignedAgent: '前端',
          dependencies: [],
          declared_files: ['src/login.tsx', 'src/login.test.tsx'],
          output_schema: ['key:string - some meaning'],
          acceptance_commands: ['npm test'],
        },
      ],
    })

    const ok = await handleArchitectPlan('建一个登录页', 's1', [feAgent, beAgent], mocks.mockSendEvent as any)

    expect(ok).toBe(true)
    expect(mocks.mockGetOrchestratorAgent).toHaveBeenCalledTimes(1)
    expect(mocks.mockSessionMemberFindUnique).not.toHaveBeenCalled()
    expect(archCreateCalls()).toHaveLength(1)
    expect(JSON.parse(archCreateCalls()[0][0].data.outputSchema)).toEqual(['key:string - some meaning'])
  })
})

// ───────── 3. formatArchitectPlan 渲染 outputSchema ─────────
describe('contract v1 §1.2 a: formatArchitectPlan 展示 outputSchema', () => {
  it('outputSchema 存在时展示在任务行', async () => {
    const { formatArchitectPlan } = await vi.importActual<typeof import('@/lib/orchestrator')>('@/lib/orchestrator')
    const out = formatArchitectPlan(
      [{
        id: 't1', description: '写登录', assignedAgent: '前端',
        dependencies: [], declaredFiles: ['a.ts'],
        outputSchema: JSON.stringify(['x:string - x 含义']),
        batch: 0,
      }],
      [{ name: '前端', expertise: 'UI' }],
    )
    expect(out).toContain('产出字段')
    expect(out).toContain('x:string')
  })

  it('outputSchema 缺失时不展示"产出字段"行', async () => {
    const { formatArchitectPlan } = await vi.importActual<typeof import('@/lib/orchestrator')>('@/lib/orchestrator')
    const out = formatArchitectPlan(
      [{
        id: 't1', description: '写登录', assignedAgent: '前端',
        dependencies: [], declaredFiles: ['a.ts'],
        batch: 0,
      }],
      [{ name: '前端', expertise: 'UI' }],
    )
    expect(out).not.toContain('产出字段')
  })
})
