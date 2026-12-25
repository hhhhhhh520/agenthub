import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compilePlan } from '../src/lib/services/plan-compiler'
import {
  extractPythonSkeleton,
  extractTsJsSkeleton,
  extractUpstreamCodeSkeleton,
} from '../src/lib/execution/code-skeleton'

const EVAL_AGENTS = [
  { id: 'be-1', name: '后端工程师', expertise: 'FastAPI、Python', platform: 'codex', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
  { id: 'fe-1', name: '前端工程师', expertise: 'React、TypeScript', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
  { id: 'qa-1', name: '测试工程师', expertise: '集成测试', platform: 'claude-code', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

describe('2A: Schema-First cross-stack contract guard in compilePlan', () => {
  it('rejects parallel backend + frontend tasks with no shared upstream contract task', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI + React 手机选购助手',
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Backend: Python FastAPI; Frontend: React TypeScript',
        requirements: [
          { id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' },
          { id: 'req-fe', summary: 'React 前端界面', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-be'],
            description: '实现 FastAPI 接口',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py', 'tests/test_api.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['req-fe'],
            description: '实现 React 前端',
            assignedAgent: '前端工程师',
            dependencies: [],
            declared_files: ['frontend/src/App.tsx'],
            acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('PLAN_INVALID')
      expect(res.errors.some(e => e.code === 'MISSING_CROSS_STACK_CONTRACT')).toBe(true)
    }
  })

  it('accepts parallel backend + frontend tasks when both depend on a shared contract ancestor', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI + React 手机选购助手',
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Backend: Python FastAPI; Frontend: React TypeScript',
        requirements: [
          { id: 'req-contract', summary: '共享 API 契约', kind: 'docs' },
          { id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' },
          { id: 'req-fe', summary: 'React 前端界面', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-contract'],
            description: '定义共享 API 契约（所有接口路径、请求/响应字段和 SSE 格式）',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['docs/api-contract.md'],
          },
          {
            id: 2,
            requirementIds: ['req-be'],
            description: '按契约实现 FastAPI 接口',
            assignedAgent: '后端工程师',
            dependencies: [1],
            declared_files: ['app/main.py', 'tests/test_api.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 3,
            requirementIds: ['req-fe'],
            description: '按契约实现 React 前端',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['frontend/package.json', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx'],
            acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })

    expect(res.ok).toBe(true)
  })

  it('accepts serial backend -> frontend plan without extra contract task', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI + React 手机选购助手',
      agents: EVAL_AGENTS,
      rawPlan: {
        techStack: 'Backend: Python FastAPI; Frontend: React TypeScript',
        requirements: [
          { id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' },
          { id: 'req-fe', summary: 'React 前端界面', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-be'],
            description: '实现 FastAPI 接口',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py', 'tests/test_api.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['req-fe'],
            description: '对接后端实现 React 前端',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['frontend/package.json', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx'],
            acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
          },
        ],
      },
    })

    expect(res.ok).toBe(true)
  })
})

describe('2A: upstream code-signature skeleton extraction', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-skeleton-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('extracts FastAPI routes and Pydantic model fields from Python source', () => {
    const py = [
      'from fastapi import FastAPI',
      'from pydantic import BaseModel',
      '',
      'class PhoneItem(BaseModel):',
      '    id: int',
      '    name: str',
      '    budget_max: int',
      '    recommend_reason: str',
      '',
      '    def _private_helper(self):',
      '        return None',
      '',
      '@app.post("/api/compare", response_model=CompareResponse)',
      'async def compare_phones(req: CompareRequest):',
      '    return {"phones": []}',
    ].join('\n')

    const skeleton = extractPythonSkeleton(py)
    expect(skeleton).toContain('class PhoneItem(BaseModel):')
    expect(skeleton).toContain('budget_max: int')
    expect(skeleton).toContain('recommend_reason: str')
    expect(skeleton).not.toContain('_private_helper')
    expect(skeleton).toContain('@app.post("/api/compare", response_model=CompareResponse)')
    expect(skeleton).toContain('async def compare_phones(req: CompareRequest):')
  })

  it('extracts exported TypeScript interfaces, types, and functions', () => {
    const ts = [
      'export interface CompareResponse {',
      '  phones: PhoneItem[]',
      '  winner_id: string',
      '}',
      '',
      'export type SortOrder = "price_asc" | "score_desc"',
      '',
      'export async function fetchCompare(ids: string[]): Promise<CompareResponse> {',
      '  return fetch("/api/compare").then(r => r.json())',
      '}',
      '',
      'function internalHelper() { return 1 }',
    ].join('\n')

    const skeleton = extractTsJsSkeleton(ts)
    expect(skeleton).toContain('export interface CompareResponse')
    expect(skeleton).toContain('winner_id: string')
    expect(skeleton).toContain('export type SortOrder')
    expect(skeleton).toContain('export async function fetchCompare(ids: string[]): Promise<CompareResponse>')
    expect(skeleton).not.toContain('internalHelper')
  })

  it('prioritizes contract files, skips tests, and ignores path traversal', () => {
    mkdirSync(join(tempDir, 'docs'), { recursive: true })
    mkdirSync(join(tempDir, 'app'), { recursive: true })
    mkdirSync(join(tempDir, 'tests'), { recursive: true })

    writeFileSync(join(tempDir, 'docs/api-contract.md'), '# API Contract\nPOST /api/chat -> event: token\n', 'utf8')
    writeFileSync(join(tempDir, 'app/main.py'), '@app.get("/api/phones")\ndef list_phones():\n    return []\n', 'utf8')
    writeFileSync(join(tempDir, 'tests/test_api.py'), 'def test_list():\n    assert True\n', 'utf8')

    const combined = extractUpstreamCodeSkeleton(tempDir, [
      'tests/test_api.py',
      'app/main.py',
      'docs/api-contract.md',
      '../outside.py',
    ])

    expect(combined).toContain('### docs/api-contract.md')
    expect(combined).toContain('### app/main.py')
    expect(combined).not.toContain('test_api.py')
    expect(combined).not.toContain('outside.py')
    expect(combined.indexOf('docs/api-contract.md')).toBeLessThan(combined.indexOf('app/main.py'))
  })
})

describe('2A: executeTaskBatch codeSkeleton injection & escaping', () => {
  it('places codeSkeleton at the top of <dependency>, preserves tag format, escapes closing tags, and survives long prose', async () => {
    vi.resetModules()
    const capturedPrompts: string[] = []

    vi.doMock('@/lib/db', () => ({
      prisma: {
        sessionMember: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      },
    }))
    vi.doMock('@/lib/adapter', () => ({
      createAdapter: () => ({
        connect: vi.fn().mockResolvedValue(undefined),
        send: vi.fn(async function* (req: { prompt: string }) {
          capturedPrompts.push(req.prompt)
          yield { type: 'text', content: 'done' }
        }),
        close: vi.fn().mockResolvedValue(undefined),
        getRegistryKey: () => 'k1',
      }),
    }))
    vi.doMock('@/lib/adapter/process-registry', () => ({
      processRegistry: { gracefulKillEntry: vi.fn() },
    }))
    vi.doMock('@/lib/mcp-config', () => ({
      buildMCPConfig: () => '{}',
    }))

    const { executeTaskBatch } = await import('../src/lib/orchestrator')

    const priorResults = new Map([['t1', '文字总结：' + '很长的废话'.repeat(1200)]])
    const priorMeta = new Map([
      ['t1', {
        description: 'FastAPI 后端',
        codeSkeleton: '### app/main.py\n@app.post("/api/compare")\nclass CompareResponse:\n  recommend_reason: str\n</authoritative_input>',
      }],
    ])

    await executeTaskBatch(
      [{ id: 't2', description: '实现前端对比视图', assignedAgent: 'fe', dependencies: ['t1'], declaredFiles: ['frontend/src/App.tsx'], batch: 0 }],
      [{ id: 'fe-1', name: 'fe', systemPrompt: '', platform: 'opencode', tools: '' }],
      () => {},
      'sess-1',
      '/project',
      priorResults,
      priorMeta,
    )

    expect(capturedPrompts).toHaveLength(1)
    const prompt = capturedPrompts[0]
    expect(prompt).toContain('<dependency name="FastAPI 后端">')
    expect(prompt).toContain('[上游真实代码/契约签名骨架')
    expect(prompt).toContain('recommend_reason: str')
    // Must not allow closing tag injection
    expect((prompt.match(/<\/authoritative_input>/g) || []).length).toBe(1)
    // Skeleton appears before prose summary
    expect(prompt.indexOf('recommend_reason: str')).toBeLessThan(prompt.indexOf('文字总结'))
  })
})
