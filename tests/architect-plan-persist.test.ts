import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('Phase 2.10 P0: handleArchitectPlan persists architecture.md shared truth', () => {
  let root = ''
  const originalRoot = process.env.AGENTHUB_WORKSPACE_ROOT

  beforeEach(() => {
    vi.resetModules()
    root = mkdtempSync(join(tmpdir(), 'agenthub-arch-persist-'))
    process.env.AGENTHUB_WORKSPACE_ROOT = join(root, 'workspaces')
  })

  afterEach(() => {
    if (originalRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
    else process.env.AGENTHUB_WORKSPACE_ROOT = originalRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('writes architectureMd into <workspaceRoot>/contracts/<sessionId>/architecture.md after plan compile succeeds', async () => {
    const projectDir = join(root, 'project')
    const archMd = '# 架构方案\n\n- 后端：Python FastAPI + SQLite\n- 接口：POST /api/compare -> fields budget_max, recommend_reason\n- 测试：pytest tests/test_api.py\n'
    const planJson = {
      techStack: 'Python FastAPI + SQLite (pytest)',
      requirements: [{ id: 'req-be', summary: 'FastAPI 后端接口与测试', kind: 'backend' }],
      tasks: [{
        id: 1,
        requirementIds: ['req-be'],
        description: '实现 FastAPI 主程序与 pytest 测试',
        assignedAgent: '后端工程师',
        dependencies: [],
        declared_files: ['app/main.py', 'tests/test_api.py'],
        output_schema: ['blocked_reason:string - 仅当前任务阻塞原因'],
        acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
      }],
    }
    const architectOutput = `${archMd}\n\`\`\`json\n${JSON.stringify(planJson)}\n\`\`\``

    const mockDecomposeTasks = vi.fn()
    const mockExecuteSingleAgent = vi.fn().mockResolvedValue({ result: architectOutput, sessionId: 'cli-arch-1' })
    const mockSendEvent = vi.fn()
    const createdTasks: Array<Record<string, unknown>> = []
    const mockMessageCreate = vi.fn().mockResolvedValue({})
    const mockSessionUpdateMany = vi.fn().mockResolvedValue({ count: 1 })

    vi.doMock('@/lib/db', () => {
      const tx = {
        task: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            createdTasks.push(data)
            return data
          }),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          update: vi.fn(),
        },
      }
      return {
        prisma: {
          message: {
            findMany: vi.fn().mockResolvedValue([{ role: 'user', rawContent: '实现 FastAPI 后端接口与测试' }]),
            create: mockMessageCreate,
          },
          session: {
            findUnique: vi.fn().mockResolvedValue({
              id: 's-arch-persist', phase: 'alignment', phaseStep: 'pm_confirm', projectDir, permissionMode: 'auto', decisionTrace: '[]',
            }),
            updateMany: mockSessionUpdateMany,
          },
          sessionMember: { findUnique: vi.fn().mockResolvedValue(null) },
          task: {
            findMany: vi.fn().mockResolvedValue([]),
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn(),
            update: vi.fn(),
            updateMany: vi.fn(),
            count: vi.fn().mockResolvedValue(0),
          },
          $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
        },
      }
    })

    vi.doMock('@/lib/orchestrator', async () => {
      const actual = await vi.importActual<typeof import('@/lib/orchestrator')>('@/lib/orchestrator')
      return {
        ...actual,
        executeSingleAgent: mockExecuteSingleAgent,
        decomposeTasks: mockDecomposeTasks,
      }
    })

    const { handleArchitectPlan } = await import('@/lib/services/alignment')
    const agents = [
      { id: 'be-1', name: '后端工程师', systemPrompt: 'sp', platform: 'codex', expertise: 'FastAPI', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
      { id: 'arch-1', name: '架构师', systemPrompt: 'arch', platform: 'claude-code', expertise: '架构', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Glob', 'Grep']) },
    ]
    const ok = await handleArchitectPlan('实现 FastAPI 后端接口与测试', 's-arch-persist', agents, mockSendEvent)

    expect(ok).toBe(true)
    expect(mockDecomposeTasks).not.toHaveBeenCalled()
    const archPath = join(root, 'workspaces', 'contracts', 's-arch-persist', 'architecture.md')
    expect(existsSync(archPath)).toBe(true)
    const saved = readFileSync(archPath, 'utf8')
    expect(saved).toContain('POST /api/compare -> fields budget_max, recommend_reason')
    expect(saved).toContain('Python FastAPI + SQLite')
    const codeTask = createdTasks.find(t => !String(t.id).startsWith('verify-'))
    const verifyTask = createdTasks.find(t => String(t.id).startsWith('verify-'))
    expect(codeTask?.declaredFiles).toBe(JSON.stringify(['app/main.py', 'tests/test_api.py']))
    expect(verifyTask).toBeTruthy()
  })
})
