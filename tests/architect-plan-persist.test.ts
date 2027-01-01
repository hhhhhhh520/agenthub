import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArchitectPlanOutput } from '@/lib/services/architect-plan-prompts'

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

  it('extracts architecture prose even with odd triple-backtick mentions and still writes architecture.md', async () => {
    const projectDir = join(root, 'project-odd')
    const archMd = '# 奇数反引号架构方案\n\n行内示例 ```json 片段（故意未闭合）会干扰旧的全局围栏正则。\n\n- 唯一标记：ODD_BACKTICK_ARCH_MARKER\n'
    const planJson = {
      techStack: 'Python FastAPI + SQLite (pytest)',
      requirements: [{ id: 'req-be-odd', summary: 'FastAPI 后端接口与测试', kind: 'backend' }],
      tasks: [{
        id: 1,
        requirementIds: ['req-be-odd'],
        description: '实现 FastAPI 主程序与 pytest 测试',
        assignedAgent: '后端工程师',
        dependencies: [],
        declared_files: ['app/main.py', 'tests/test_api.py'],
        output_schema: ['blocked_reason:string - 仅当前任务阻塞原因'],
        acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
      }],
    }
    const architectOutput = `${archMd}\n\`\`\`json\n${JSON.stringify(planJson)}\n\`\`\``
    const mockExecuteSingleAgent = vi.fn().mockResolvedValue({ result: architectOutput, sessionId: 'cli-arch-odd' })
    const mockSendEvent = vi.fn()
    const createdTasks: Array<Record<string, unknown>> = []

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
            create: vi.fn().mockResolvedValue({}),
          },
          session: {
            findUnique: vi.fn().mockResolvedValue({
              id: 's-arch-odd', phase: 'alignment', phaseStep: 'pm_confirm', projectDir, permissionMode: 'auto', decisionTrace: '[]',
            }),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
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
      return { ...actual, executeSingleAgent: mockExecuteSingleAgent, decomposeTasks: vi.fn() }
    })

    const { handleArchitectPlan } = await import('@/lib/services/alignment')
    const agents = [
      { id: 'be-1', name: '后端工程师', systemPrompt: 'sp', platform: 'codex', expertise: 'FastAPI', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
      { id: 'arch-1', name: '架构师', systemPrompt: 'arch', platform: 'claude-code', expertise: '架构', model: '', baseUrl: '', apiKey: '', tools: JSON.stringify(['Read', 'Glob', 'Grep']) },
    ]
    const ok = await handleArchitectPlan('实现 FastAPI 后端接口与测试', 's-arch-odd', agents, mockSendEvent)
    expect(ok).toBe(true)
    const archPath = join(root, 'workspaces', 'contracts', 's-arch-odd', 'architecture.md')
    expect(existsSync(archPath)).toBe(true)
    const saved = readFileSync(archPath, 'utf8')
    expect(saved).toContain('ODD_BACKTICK_ARCH_MARKER')
    expect(saved).not.toContain('req-be-odd')
    expect(createdTasks.filter(t => !String(t.id).startsWith('verify-'))).toHaveLength(1)
  })
})

describe('parseArchitectPlanOutput extraction scenarios', () => {
  function plan(id = 1, reqId = 'req-plan') {
    return {
      techStack: 'Python FastAPI + SQLite (pytest)',
      requirements: [{ id: reqId, summary: '后端接口与测试', kind: 'backend' }],
      tasks: [{
        id,
        requirementIds: [reqId],
        description: '实现后端接口与测试',
        assignedAgent: '后端工程师',
        dependencies: [],
        declared_files: ['app/main.py', 'tests/test_api.py'],
        acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
      }],
    }
  }

  it('handles prose containing an odd number of triple-backtick mentions before a trailing plan fence', () => {
    const p = plan(11, 'req-odd')
    const raw = [
      '# 架构方案 ODD_CASE',
      '正文提到行内围栏：```json 片段没有配对，也不在独立行。',
      '',
      '```json',
      JSON.stringify(p),
      '```',
    ].join('\n')
    const { architectureMd, rawPlan } = parseArchitectPlanOutput(raw)
    expect(architectureMd).toContain('ODD_CASE')
    expect(architectureMd).toContain('片段没有配对')
    expect(architectureMd).not.toContain('req-odd')
    expect(rawPlan.tasks).toHaveLength(1)
    expect(rawPlan.tasks[0].id).toBe(11)
    expect(rawPlan.requirements?.[0]?.id).toBe('req-odd')
  })

  it('keeps API example json blocks and removes only the trailing plan.json block', () => {
    const p = plan(12, 'req-multi')
    const raw = [
      '# 架构方案 MULTI_CASE',
      '请求示例：',
      '```json',
      '{"message": "预算3000，喜欢拍照和续航", "session_id": "optional"}',
      '```',
      '响应示例：',
      '```json',
      '{"event": "phones", "phones": []}',
      '```',
      '',
      '末尾计划：',
      '```json',
      JSON.stringify(p),
      '```',
    ].join('\n')
    const { architectureMd, rawPlan } = parseArchitectPlanOutput(raw)
    expect(architectureMd).toContain('MULTI_CASE')
    expect(architectureMd).toContain('"message": "预算3000，喜欢拍照和续航"')
    expect(architectureMd).toContain('"event": "phones"')
    expect(architectureMd).not.toContain('req-multi')
    expect(rawPlan.tasks[0].id).toBe(12)
  })

  it('recovers architecture prose around a bare JSON object (fallback) and returns empty only for pure JSON', () => {
    const p = plan(13, 'req-bare')
    const raw = `# 架构方案 BARE_CASE\n\n这里是裸 JSON 之前的说明。\n\n${JSON.stringify(p)}\n\n这里是裸 JSON 之后的说明。\n`
    const { architectureMd, rawPlan } = parseArchitectPlanOutput(raw)
    expect(architectureMd).toContain('BARE_CASE')
    expect(architectureMd).toContain('裸 JSON 之前的说明')
    expect(architectureMd).toContain('裸 JSON 之后的说明')
    expect(architectureMd).not.toContain('req-bare')
    expect(rawPlan.tasks[0].id).toBe(13)

    const pure = parseArchitectPlanOutput(JSON.stringify(p))
    expect(pure.architectureMd).toBe('')
    expect(pure.rawPlan.tasks[0].id).toBe(13)
  })

  it('preserves architecture prose after non-JSON code fences (```python / ```ts / ```bash)', () => {
    const p = plan(14, 'req-non-json-fence')
    const raw = [
      '# 架构方案 NON_JSON_FENCE',
      '```python',
      'def parse_intent(message: str) -> dict:',
      '    return {"raw": message}',
      '```',
      '',
      '## 核心接口契约（绝不能被吞掉）',
      '- POST /api/chat -> SSE: session, intent, phones, done',
      '',
      '```ts',
      'export interface PhoneCardProps { id: string }',
      '```',
      '',
      '## 依赖与部署说明 KEEP_TAIL_PROSE',
      '',
      '```json',
      JSON.stringify(p),
      '```',
    ].join('\n')
    const { architectureMd, rawPlan } = parseArchitectPlanOutput(raw)
    expect(architectureMd).toContain('NON_JSON_FENCE')
    expect(architectureMd).toContain('def parse_intent')
    expect(architectureMd).toContain('核心接口契约（绝不能被吞掉）')
    expect(architectureMd).toContain('export interface PhoneCardProps')
    expect(architectureMd).toContain('KEEP_TAIL_PROSE')
    expect(architectureMd).not.toContain('req-non-json-fence')
    expect(rawPlan.tasks[0].id).toBe(14)
  })

  it('preserves architecture prose even when an earlier ```json fence was left unclosed before the final plan.json', () => {
    const p = plan(15, 'req-unclosed-earlier')
    const raw = [
      '# 架构方案 UNCLOSED_EARLIER_JSON',
      '## 重要说明 KEEP_BEFORE_UNCLOSED',
      '```json',
      '{ "partial": true',
      '正文继续：KEEP_BETWEEN_FENCES',
      '```json',
      JSON.stringify(p),
      '```',
    ].join('\n')
    const { architectureMd, rawPlan } = parseArchitectPlanOutput(raw)
    expect(architectureMd).toContain('UNCLOSED_EARLIER_JSON')
    expect(architectureMd).toContain('KEEP_BEFORE_UNCLOSED')
    expect(architectureMd).toContain('KEEP_BETWEEN_FENCES')
    expect(architectureMd).not.toContain('req-unclosed-earlier')
    expect(rawPlan.tasks[0].id).toBe(15)
  })

  it('P1-2: records initial planning and repair attempts (with usage) into run-ledger without skewing execution task count', async () => {
    const localRoot = mkdtempSync(join(tmpdir(), 'agenthub-arch-ledger-'))
    const prevWorkspaceRoot = process.env.AGENTHUB_WORKSPACE_ROOT
    process.env.AGENTHUB_WORKSPACE_ROOT = join(localRoot, 'workspaces')
    try {
      vi.resetModules()
      const projectDir = join(localRoot, 'project-align-ledger')
      const badJson = '```json\n{"techStack":"TS","requirements":[],"tasks":[]}\n```'
      const validPlan = {
        techStack: 'Python FastAPI (pytest)',
        requirements: [{ id: 'req-1', summary: '接口实现', kind: 'backend' }],
        tasks: [{
          id: 1,
          requirementIds: ['req-1'],
          description: '实现后端接口与测试',
          assignedAgent: '后端工程师',
          dependencies: [],
          declared_files: ['app/main.py', 'tests/test_api.py'],
          acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
        }],
      }
      const goodOutput = `# 架构方案\n\n\`\`\`json\n${JSON.stringify(validPlan)}\n\`\`\``
      let callIdx = 0
      const mockExecuteSingleAgent = vi.fn().mockImplementation(async (
        _agent: unknown,
        _prompt: string,
        _ctx: string,
        onChunk: (agentId: string, chunk: { type: string; content: string; data?: Record<string, unknown> }) => void,
      ) => {
        callIdx++
        onChunk('架构师', { type: 'status', content: '', data: { usage: { inputTokens: 1000 * callIdx, outputTokens: 200 * callIdx, costUsd: 0.005 * callIdx } } })
        return callIdx === 1
          ? { result: badJson, sessionId: 'cli-arch-r1' }
          : { result: goodOutput, sessionId: 'cli-arch-r1' }
      })

      vi.doMock('@/lib/db', () => {
        const tx = {
          task: {
            create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
            findFirst: vi.fn().mockResolvedValue(null),
            findMany: vi.fn().mockResolvedValue([]),
            update: vi.fn(),
          },
        }
        return {
          prisma: {
            message: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue({}) },
            session: {
              findUnique: vi.fn().mockResolvedValue({ id: 'sess-align-ledger', projectDir, permissionMode: 'auto', phase: 'idle', phaseStep: '' }),
              updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            },
            sessionMember: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() },
            task: tx.task,
            $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
          },
        }
      })
      vi.doMock('@/lib/orchestrator', async (orig) => {
        const actual = await orig<typeof import('@/lib/orchestrator')>()
        return { ...actual, executeSingleAgent: mockExecuteSingleAgent }
      })

      const { handleArchitectPlan } = await import('@/lib/services/alignment/architect-plan')
      const { readSessionLedger, summarizeSessionLedger } = await import('@/lib/contracts/run-ledger')

      const ok = await handleArchitectPlan(
        '实现后端接口',
        'sess-align-ledger',
        [
          { id: 'a-arch', name: '架构师', expertise: '架构', systemPrompt: '', platform: 'opencode', model: 'opencode/iceman-free', tools: JSON.stringify(['Read']) } as never,
          { id: 'a-be', name: '后端工程师', expertise: '后端', systemPrompt: '', platform: 'opencode', model: 'opencode/iceman-free', tools: JSON.stringify(['Read', 'Write', 'Bash']) } as never,
        ],
        () => {},
      )
      expect(ok).toBe(true)

      const records = readSessionLedger('sess-align-ledger', join(localRoot, 'workspaces'))
      expect(records).toHaveLength(2)
      expect(records[0]).toMatchObject({ taskId: 'align-architect', stage: 'alignment', attemptNumber: 1, outcome: 'proof_failed' })
      expect(records[1]).toMatchObject({ taskId: 'align-architect', stage: 'alignment', attemptNumber: 2, outcome: 'completed' })

      const summary = summarizeSessionLedger(records)
      expect(summary.alignmentAttempts).toBe(2)
      expect(summary.totalTokens).toBe(3600)
      expect(summary.uniqueTasks).toBe(0)
      expect(summary.failedAttempts).toBe(0)
      expect(Object.keys(summary.byModel)).toEqual(['opencode/iceman-free'])
    } finally {
      if (prevWorkspaceRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
      else process.env.AGENTHUB_WORKSPACE_ROOT = prevWorkspaceRoot
      rmSync(localRoot, { recursive: true, force: true })
    }
  })
})
