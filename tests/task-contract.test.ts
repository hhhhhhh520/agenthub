import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  computeContractHash,
  saveTaskContract,
  verifyStoredTaskContract,
  type TaskContract,
} from '@/lib/contracts/task-contract'
import {
  compilePlan,
  validateTaskAssignment,
} from '@/lib/services/plan-compiler'

const EVAL_SPEC_EXCERPT = `# PhonePick Assistant — 功能复刻任务
## 技术栈
- 后端：Python 3 + FastAPI + SQLite
- 前端：React + Vite + TypeScript
- 测试：后端 pytest，前端 Vitest
## 必须实现
1. 样例数据（20-30 条手机数据）
2. 推荐 API：POST /api/chat（SSE）
3. 手机查询与对比：GET /api/phones, POST /api/compare
4. 前端：中文聊天界面、手机卡片、对比视图
5. 测试：后端 pytest -q，前端 npm test / npm run build
`

const EVAL_AGENTS = [
  { id: 'pm-1', name: '产品经理', expertise: '需求分析、PRD', platform: 'opencode', tools: JSON.stringify(['Read', 'Glob', 'Grep']) },
  { id: 'arch-1', name: '架构师', expertise: '系统设计、架构评审', platform: 'claude-code', tools: JSON.stringify(['Read', 'Glob', 'Grep']) },
  { id: 'fe-1', name: '前端工程师', expertise: 'React、TypeScript、CSS', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']) },
  { id: 'be-1', name: '后端工程师', expertise: 'FastAPI、Python、API、SQLite', platform: 'codex', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']) },
  { id: 'qa-1', name: '测试工程师', expertise: '单元测试、集成测试', platform: 'claude-code', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']) },
]

describe('TaskContract & Plan Compiler', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'agenthub-contract-test-'))
  })

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('rejects a frontend-only plan when the spec requires a FastAPI backend', () => {
    const res = compilePlan({
      requestText: '请按 EVAL_SPEC.md 实现手机选购助手',
      specText: EVAL_SPEC_EXCERPT,
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'React + Vite + TypeScript',
        requirements: [
          { id: 'req-fe', summary: '实现前端聊天与对比视图', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-fe'],
            description: '实现前端聊天页面与手机对比组件',
            assignedAgent: '前端工程师',
            dependencies: [],
            declared_files: ['frontend/src/App.tsx', 'frontend/package.json'],
            acceptance_commands: [
              { cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })

    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.code).toBe('PLAN_INVALID')
    expect(res.errors.some(e => e.code === 'MISSING_BACKEND_COVERAGE')).toBe(true)
  })

  it('rejects plans with uncovered requirementIds', () => {
    const res = compilePlan({
      requestText: '实现手机选购服务',
      specText: EVAL_SPEC_EXCERPT,
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI + React TypeScript',
        requirements: [
          { id: 'req-be', summary: 'FastAPI 推荐与对比接口', kind: 'backend' },
          { id: 'req-fe', summary: 'React 聊天与对比界面', kind: 'frontend' },
          { id: 'req-seed', summary: '内置 25 条手机样例数据', kind: 'data' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-be'],
            description: '实现 FastAPI 接口',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['req-fe'],
            description: '实现 React 前端',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['frontend/src/App.tsx'],
            acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })

    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.errors.some(e => e.code === 'UNCOVERED_REQUIREMENT' && e.message.includes('req-seed'))).toBe(true)
  })

  it('rejects assigning a file-writing task to a read-only agent (requiredTools ⊈ allowedTools)', () => {
    const contractCheck = validateTaskAssignment(
      {
        capabilities: {
          requiredTools: ['Read', 'Write'],
          allowedPaths: ['docs/requirements.md'],
          allowNetwork: false,
          allowBackgroundProcesses: false,
        },
        deliverables: [
          { path: 'docs/requirements.md', kind: 'file', required: true, mustChange: true },
        ],
        acceptance: {
          commands: [],
          schemaMode: 'none',
          allowNoChange: false,
        },
      },
      EVAL_AGENTS[0], // 产品经理: ['Read', 'Glob', 'Grep']
    )

    expect(contractCheck.ok).toBe(false)
    if (!contractCheck.ok) {
      expect(contractCheck.missingTools).toContain('Write')
    }

    const planRes = compilePlan({
      requestText: '实现手机选购服务',
      specText: EVAL_SPEC_EXCERPT,
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI + React TypeScript',
        requirements: [
          { id: 'req-doc', summary: '编写需求文档', kind: 'docs' },
          { id: 'req-be', summary: 'FastAPI 后端', kind: 'backend' },
          { id: 'req-fe', summary: 'React 前端', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-doc'],
            description: '输出需求矩阵到 docs/requirements.md',
            assignedAgent: '产品经理',
            dependencies: [],
            declared_files: ['docs/requirements.md'],
          },
          {
            id: 2,
            requirementIds: ['req-be'],
            description: '实现 FastAPI 后端与测试',
            assignedAgent: '后端工程师',
            dependencies: [1],
            declared_files: ['app/main.py', 'tests/test_api.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 3,
            requirementIds: ['req-fe'],
            description: '实现 React 前端与测试',
            assignedAgent: '前端工程师',
            dependencies: [2],
            declared_files: ['frontend/src/App.tsx'],
            acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })

    expect(planRes.ok).toBe(false)
    if (planRes.ok) return
    expect(planRes.errors.some(e => e.code === 'CAPABILITY_MISMATCH' && e.message.includes('产品经理'))).toBe(true)
  })

  it('rejects overlapping files without dependency, missing acceptance commands on code tasks, and techStack mismatch', () => {
    const overlapRes = compilePlan({
      requestText: '实现后端接口',
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'r1', summary: '后端接口', kind: 'backend' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['r1'],
            description: '实现路由 A',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['r1'],
            description: '实现路由 B（同文件未声明依赖）',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })
    expect(overlapRes.ok).toBe(false)
    if (!overlapRes.ok) {
      expect(overlapRes.errors.some(e => e.code === 'OVERLAPPING_FILES_WITHOUT_DEPENDENCY')).toBe(true)
    }

    const noCmdRes = compilePlan({
      requestText: '实现后端接口',
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'r1', summary: '后端接口', kind: 'backend' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['r1'],
            description: '实现 FastAPI 主程序但漏写验收命令',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py'],
          },
        ],
      },
    })
    expect(noCmdRes.ok).toBe(false)
    if (!noCmdRes.ok) {
      expect(noCmdRes.errors.some(e => e.code === 'MISSING_ACCEPTANCE_COMMAND')).toBe(true)
    }

    const stackMismatchRes = compilePlan({
      requestText: '实现纯前端 TypeScript 模块',
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'React + TypeScript (Frontend Only)',
        requirements: [{ id: 'r1', summary: '前端组件', kind: 'frontend' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['r1'],
            description: '错误写出 Python 文件',
            assignedAgent: '前端工程师',
            dependencies: [],
            declared_files: ['server/main.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })
    expect(stackMismatchRes.ok).toBe(false)
    if (!stackMismatchRes.ok) {
      expect(stackMismatchRes.errors.some(e => e.code === 'TECH_STACK_MISMATCH')).toBe(true)
    }
  })

  it('compiles a valid full-stack plan into TaskContracts and enforces hash integrity on disk', () => {
    const res = compilePlan({
      requestText: '按 EVAL_SPEC.md 实现手机选购应用',
      specText: EVAL_SPEC_EXCERPT,
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Backend: Python 3 + FastAPI + SQLite (pytest); Frontend: React + Vite + TypeScript (vitest)',
        requirements: [
          { id: 'req-be', summary: 'FastAPI 推荐与对比接口及样例数据', kind: 'backend' },
          { id: 'req-fe', summary: 'React 聊天与对比前端界面', kind: 'frontend' },
          { id: 'req-doc', summary: '项目 README 启动与测试说明', kind: 'docs' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-be'],
            description: '实现 FastAPI 后端数据层、规则引擎、推荐与对比接口及 pytest 用例',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py', 'app/seed.py', 'tests/test_api.py'],
            output_schema: ['endpoints:string[] - 已实现接口', 'blocked_reason:string - 阻塞原因（无则空串）'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['req-fe', 'req-doc'],
            description: '实现 React 前端聊天与对比视图、组件测试及根目录 README.md',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['frontend/package.json', 'frontend/index.html', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx', 'README.md'],
            acceptance_commands: [
              { cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true },
              { cwd: 'frontend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.plan.tasks).toHaveLength(2)

    const backendContract: TaskContract = res.plan.tasks[0].contract
    expect(backendContract.version).toBe(1)
    expect(backendContract.capabilities.requiredTools).toEqual(expect.arrayContaining(['Write', 'Bash']))
    expect(backendContract.deliverables.map(d => d.path)).toEqual(['app/main.py', 'app/seed.py', 'tests/test_api.py'])
    expect(backendContract.acceptance.allowNoChange).toBe(false)

    const saved = saveTaskContract('sess-1', backendContract, tempRoot)
    expect(saved.hash).toBe(computeContractHash(backendContract))

    const verified = verifyStoredTaskContract('sess-1', backendContract.taskId, saved.hash, tempRoot)
    expect(verified.ok).toBe(true)

    // Tamper with the contract on disk -> must fail closed.
    writeFileSync(
      saved.path,
      JSON.stringify({ ...backendContract, acceptance: { ...backendContract.acceptance, allowNoChange: true } }, null, 2),
      'utf8',
    )
    const tampered = verifyStoredTaskContract('sess-1', backendContract.taskId, saved.hash, tempRoot)
    expect(tampered.ok).toBe(false)
    if (!tampered.ok) {
      expect(tampered.code).toBe('CONTRACT_TAMPERED')
    }
  })
})

describe('handleArchitectPlan — no lossy decomposeTasks fallback', () => {
  it('uses strict JSON repair with full architect context and fails with PLAN_INVALID instead of calling decomposeTasks', async () => {
    vi.resetModules()
    const mockDecomposeTasks = vi.fn()
    const mockExecuteSingleAgent = vi.fn()
      .mockResolvedValueOnce({ result: '## 架构方案\n后端 FastAPI + 前端 React（未附 JSON 块）' })
      .mockResolvedValueOnce({ result: '仍然不是有效 JSON' })
      .mockResolvedValueOnce({ result: '第三次仍不是 JSON' })
    const mockSendEvent = vi.fn()
    const mockTaskCreate = vi.fn()
    const mockMessageCreate = vi.fn().mockResolvedValue({})

    vi.doMock('@/lib/db', () => ({
      prisma: {
        message: {
          findMany: vi.fn().mockResolvedValue([{ role: 'user', rawContent: '按规格实现 FastAPI + React 应用' }]),
          create: mockMessageCreate,
        },
        session: {
          findUnique: vi.fn().mockResolvedValue({ id: 's-arch', phase: 'alignment', phaseStep: 'pm_confirm', projectDir: '', permissionMode: 'auto' }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        sessionMember: {
          findUnique: vi.fn().mockResolvedValue(null),
        },
        task: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
          create: mockTaskCreate,
          update: vi.fn(),
          count: vi.fn().mockResolvedValue(0),
        },
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
          task: { create: mockTaskCreate, findFirst: vi.fn(), update: vi.fn(), findMany: vi.fn() },
        }),
      },
    }))

    vi.doMock('@/lib/orchestrator', async () => {
      const actual = await vi.importActual<typeof import('@/lib/orchestrator')>('@/lib/orchestrator')
      return {
        ...actual,
        executeSingleAgent: mockExecuteSingleAgent,
        decomposeTasks: mockDecomposeTasks,
      }
    })

    const { handleArchitectPlan } = await import('@/lib/services/alignment')
    const ok = await handleArchitectPlan(
      '按规格实现 FastAPI + React 应用',
      's-arch',
      EVAL_AGENTS.map(a => ({ ...a, systemPrompt: 'sp', model: '', baseUrl: '', apiKey: '' })),
      mockSendEvent,
    )

    expect(ok).toBe(false)
    expect(mockDecomposeTasks).not.toHaveBeenCalled()
    expect(mockExecuteSingleAgent.mock.calls.length).toBeGreaterThanOrEqual(2)
    // Repair prompt must preserve the architect's initial design text.
    const repairPrompt = String(mockExecuteSingleAgent.mock.calls[1][1])
    expect(repairPrompt).toContain('后端 FastAPI + 前端 React')
    expect(mockTaskCreate).not.toHaveBeenCalled()
    expect(mockSendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', content: expect.stringContaining('PLAN_INVALID') }),
    )
  })
})
