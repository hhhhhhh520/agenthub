import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getSessionArchitecturePath,
  loadSessionArchitecture,
  saveSessionArchitecture,
} from '@/lib/contracts/session-artifacts'
import { composeDependencyPrefix } from '@/lib/orchestrator/dependency-budget'
import { buildAgentSystemPrompt, sanitizeLegacyPresetPrompt } from '@/lib/orchestrator/agent-identity'

describe('Phase 2.10 P0: shared architecture artifact', () => {
  let root = ''
  let projectDir = ''
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agenthub-shared-truth-'))
    projectDir = mkdtempSync(join(tmpdir(), 'agenthub-shared-project-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(projectDir, { recursive: true, force: true })
  })

  it('persists architecture.md under <workspaceRoot>/contracts/<sessionId>/ without touching projectDir', () => {
    const saved = saveSessionArchitecture('sess-1', '# 架构方案\n- POST /api/compare\n- 字段 budget_max', root)
    expect(saved.path).toBe(join(root, 'contracts', 'sess-1', 'architecture.md'))
    expect(saved.path).toBe(getSessionArchitecturePath('sess-1', root))
    expect(saved.chars).toBeGreaterThan(10)
    expect(loadSessionArchitecture('sess-1', root)).toContain('budget_max')
    // User project dir stays pristine.
    expect(readdirSync(projectDir)).toEqual([])
    // Unsafe session ids fail closed.
    expect(() => saveSessionArchitecture('../evil', 'x', root)).toThrow(/Unsafe sessionId/)
    expect(loadSessionArchitecture('missing-session', root)).toBeNull()
  })
})

describe('Phase 2.10 P0: per-dependency prompt budget (skeleton first, equal summary share)', () => {
  const longA = 'A_SUMMARY_START' + '甲'.repeat(4_000) + 'A_SUMMARY_END'
  const longB = 'B_SUMMARY_START' + '乙'.repeat(4_000) + 'B_SUMMARY_END'

  it('keeps every upstream skeleton intact and splits remaining budget evenly across summaries', () => {
    const deps = [
      { name: '后端', schemaAttr: '', skeleton: 'SKELETON_A: /api/compare -> CompareResponse', summary: longA },
      { name: '契约', schemaAttr: '', skeleton: 'SKELETON_B: SSE event: token', summary: longB },
    ]
    const res = composeDependencyPrefix(deps, 3_200)
    expect(res.truncated).toBe(true)
    expect(res.prefix.length).toBeLessThanOrEqual(3_200)
    expect(res.prefix).toContain('SKELETON_A: /api/compare -> CompareResponse')
    expect(res.prefix).toContain('SKELETON_B: SSE event: token')
    expect(res.prefix).toContain('A_SUMMARY_START')
    expect(res.prefix).toContain('B_SUMMARY_START')
    expect(res.prefix).not.toContain('A_SUMMARY_END')
    expect(res.prefix).not.toContain('B_SUMMARY_END')
    expect(res.prefix).toContain('依赖摘要已按配额截断')

    // Equal share for both summaries (not "first dependency gets everything").
    const aChunk = res.prefix.slice(res.prefix.indexOf('A_SUMMARY_START')).split('</dependency>')[0]
    const bChunk = res.prefix.slice(res.prefix.indexOf('B_SUMMARY_START')).split('</dependency>')[0]
    expect(Math.abs(aChunk.length - bChunk.length)).toBeLessThanOrEqual(4)
    expect(res.skeletonChars).toBeGreaterThan(60)
    expect(res.summaryChars).toBeGreaterThan(1_000)
  })

  it('keeps full content when under budget and still shares budget without skeletons', () => {
    const full = composeDependencyPrefix([
      { name: '上游', schemaAttr: ' output_schema="x"', skeleton: 'sk', summary: 'short' },
    ], 2_000)
    expect(full.truncated).toBe(false)
    expect(full.prefix).toContain('short')

    const noSkel = composeDependencyPrefix([
      { name: 'd1', schemaAttr: '', summary: longA },
      { name: 'd2', schemaAttr: '', summary: longB },
      { name: 'd3', schemaAttr: '', summary: 'C_SUMMARY' },
    ], 900)
    expect(noSkel.truncated).toBe(true)
    expect(noSkel.prefix.length).toBeLessThanOrEqual(900)
    expect(noSkel.prefix).toContain('A_SUMMARY_START')
    expect(noSkel.prefix).toContain('B_SUMMARY_START')
    expect(noSkel.prefix).toContain('C_SUMMARY')
    expect(noSkel.prefix).not.toContain('A_SUMMARY_END')
  })
})

describe('Phase 2.10 P0: preset role stack-neutral prompts', () => {
  it('sanitizes legacy hard-coded preset prompts at runtime for existing DB rows', () => {
    const legacyBackend = '你是一位资深后端工程师。使用 Node.js + Express + Prisma 技术栈。'
    const legacyFrontend = '你是一位资深前端工程师。使用 React + TypeScript + TailwindCSS 技术栈。'
    expect(sanitizeLegacyPresetPrompt(legacyBackend)).toBe('你是一位资深后端工程师。严格遵循项目规格与任务契约指定的技术栈。')
    expect(sanitizeLegacyPresetPrompt(legacyFrontend)).toBe('你是一位资深前端工程师。严格遵循项目规格与任务契约指定的技术栈。')
    expect(sanitizeLegacyPresetPrompt('自定义提示词')).toBe('自定义提示词')

    const built = buildAgentSystemPrompt('后端工程师', '<behavior/>', legacyBackend)
    expect(built).toContain('严格遵循项目规格与任务契约指定的技术栈')
    expect(built).not.toContain('Node.js + Express + Prisma')
  })

  it('prisma/seed.ts preset roles no longer hard-code Node/Express/Prisma or TailwindCSS', () => {
    const seed = readFileSync(join(process.cwd(), 'prisma', 'seed.ts'), 'utf8')
    expect(seed).not.toContain('使用 Node.js + Express + Prisma 技术栈')
    expect(seed).not.toContain('使用 React + TypeScript + TailwindCSS 技术栈')
    expect(seed).toContain('严格遵循项目规格与任务契约指定的技术栈')
  })
})

describe('Phase 2.10 P0: executeTaskBatch prompt wiring (architecture pointer + dependency budget + soft schema)', () => {
  let root = ''
  const originalRoot = process.env.AGENTHUB_WORKSPACE_ROOT

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agenthub-prompt-wire-'))
    process.env.AGENTHUB_WORKSPACE_ROOT = root
  })
  afterEach(() => {
    if (originalRoot === undefined) delete process.env.AGENTHUB_WORKSPACE_ROOT
    else process.env.AGENTHUB_WORKSPACE_ROOT = originalRoot
    rmSync(root, { recursive: true, force: true })
  })

  async function runBatch(input: {
    chatSessionId: string
    tasks: Array<Record<string, unknown>>
    priorResults?: Map<string, string>
    priorMeta?: Map<string, { description: string; codeSkeleton?: string; outputSchema?: string }>
  }) {
    vi.resetModules()
    const captured: Array<{ prompt: string; systemPrompt?: string; sessionId?: string }> = []
    vi.doMock('@/lib/db', () => ({
      prisma: { sessionMember: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } },
    }))
    vi.doMock('@/lib/adapter', () => ({
      createAdapter: () => ({
        connect: vi.fn().mockResolvedValue(undefined),
        send: vi.fn(async function* (req: { prompt: string; systemPrompt?: string }) {
          captured.push({ prompt: req.prompt, systemPrompt: req.systemPrompt })
          yield { type: 'text', content: 'done' }
          yield { type: 'session', content: 'cli-captured-1' }
        }),
        close: vi.fn().mockResolvedValue(undefined),
        getRegistryKey: () => 'k1',
      }),
    }))
    vi.doMock('@/lib/adapter/process-registry', () => ({
      processRegistry: { gracefulKillEntry: vi.fn() },
    }))
    vi.doMock('@/lib/mcp-config', () => ({ buildMCPConfig: () => '{}' }))
    const { executeTaskBatch } = await import('../src/lib/orchestrator')
    await executeTaskBatch(
      input.tasks as never,
      [{ id: 'a1', name: '开发', systemPrompt: '你是一位工程师', platform: 'opencode', tools: '' }],
      () => {},
      input.chatSessionId,
      join(root, 'project'),
      input.priorResults,
      input.priorMeta as never,
    )
    return captured
  }

  it('injects the persisted architecture path and blocked_reason/soft-schema guidance', async () => {
    saveSessionArchitecture('sess-arch', '# 架构方案\nPOST /api/chat SSE', root)
    const captured = await runBatch({
      chatSessionId: 'sess-arch',
      tasks: [{
        id: 't1',
        description: '实现前端聊天页',
        assignedAgent: '开发',
        dependencies: [],
        declaredFiles: ['frontend/src/App.tsx'],
        outputSchema: JSON.stringify(['implemented_files:string[] - 文件', 'blocked_reason:string - 仅当前任务真实阻塞']),
        batch: 0,
      }],
    })
    expect(captured).toHaveLength(1)
    const { prompt, systemPrompt } = captured[0]
    expect(prompt).toContain(getSessionArchitecturePath('sess-arch', root))
    expect(prompt).toContain('docs/api-contract.md')
    expect(prompt).toContain('soft 非硬门')
    expect(prompt).toContain('属于下游任务的未实现项必须留空字符串')
    expect(prompt).toContain('[收工约束]')
    expect(prompt).toContain('严禁在代码子任务内自行启动常驻 dev server、mock/stub 后端或无头浏览器截图做额外视觉验收')
    expect(systemPrompt).toContain('blocked_reason 仅填写阻断当前任务自身验收的真实缺陷')
    expect(systemPrompt).toContain('属于后续下游任务尚未实现的功能一律不要写入 blocked_reason')
  })

  it('adds the anti-oververification guard only to non-verify code tasks', async () => {
    const verifyCaptured = await runBatch({
      chatSessionId: 'sess-verify',
      tasks: [{
        id: 'verify-1',
        description: '系统验证',
        assignedAgent: '开发',
        dependencies: [],
        declaredFiles: ['frontend/src/App.tsx'],
        batch: 0,
      }],
    })
    expect(verifyCaptured[0].prompt).not.toContain('[收工约束]')
    const docsCaptured = await runBatch({
      chatSessionId: 'sess-docs',
      tasks: [{
        id: 't-doc',
        description: '写契约文档',
        assignedAgent: '开发',
        dependencies: [],
        declaredFiles: ['docs/api-contract.md'],
        batch: 0,
      }],
    })
    expect(docsCaptured[0].prompt).not.toContain('[收工约束]')
  })

  it('raises skeleton prompt budget to 12,000 chars and keeps both skeletons + both summaries fair-shared', async () => {
    const longA = 'UPSTREAM_A_START' + '甲'.repeat(6_000) + 'UPSTREAM_A_END'
    const longB = 'UPSTREAM_B_START' + '乙'.repeat(6_000) + 'UPSTREAM_B_END'
    const priorResults = new Map([['t1', longA], ['t2', longB]])
    const priorMeta = new Map([
      ['t1', { description: '后端', codeSkeleton: '### app/main.py\nclass CompareResponse:\n  recommend_reason: str' }],
      ['t2', { description: '契约', codeSkeleton: '### docs/api-contract.md\nPOST /api/chat -> event: token' }],
    ])
    const captured = await runBatch({
      chatSessionId: 'sess-budget',
      tasks: [{
        id: 't3',
        description: '实现前端对比视图',
        assignedAgent: '开发',
        dependencies: ['t1', 't2'],
        declaredFiles: ['frontend/src/App.tsx'],
        batch: 0,
      }],
      priorResults,
      priorMeta,
    })
    const prompt = captured[0].prompt
    // Raised cap: prompt can exceed the old 6,500 limit, stays within 12,000.
    expect(prompt.length).toBeGreaterThan(6_500)
    expect(prompt.length).toBeLessThanOrEqual(12_000)
    // Both skeletons fully preserved, not just the first dependency.
    expect(prompt).toContain('class CompareResponse:')
    expect(prompt).toContain('recommend_reason: str')
    expect(prompt).toContain('POST /api/chat -> event: token')
    // Both summaries get a fair share (not all to the first dependency).
    expect(prompt).toContain('UPSTREAM_A_START')
    expect(prompt).toContain('UPSTREAM_B_START')
    expect(prompt).not.toContain('UPSTREAM_A_END')
    expect(prompt).not.toContain('UPSTREAM_B_END')
    // No architecture file for this session -> no shared truth block.
    expect(prompt).not.toContain('[共享事实源]')
  })

  it('water-fills overflowing skeletons and reserves bounded upstream summaries instead of dropping summaryChars to 0', () => {
    const bigSkeleton = 'BIG_SKEL_START:' + 'S'.repeat(3_600) + ':BIG_SKEL_END'
    const smallSkeleton = 'SMALL_SKEL_EXACT_INTACT'
    const deps = [
      { name: '后端切片 1', schemaAttr: '', skeleton: bigSkeleton, summary: 'SUM_1_START: 已完成历史列表与迁移' + '甲'.repeat(600) },
      { name: '前端切片 2', schemaAttr: '', skeleton: smallSkeleton, summary: 'SUM_2_START: 已完成前端组件与单测' + '乙'.repeat(600) },
    ]
    const res = composeDependencyPrefix(deps, 2_800)
    expect(res.truncated).toBe(true)
    expect(res.prefix.length).toBeLessThanOrEqual(2_800)
    // Short skeleton stays 100% intact; unused quota water-fills into bigSkeleton.
    expect(res.prefix).toContain('SMALL_SKEL_EXACT_INTACT')
    expect(res.prefix).toContain('BIG_SKEL_START:')
    // Even though skeletons alone overflowed, both summaries still keep a bounded slice (>0).
    expect(res.summaryChars).toBeGreaterThan(200)
    expect(res.prefix).toContain('SUM_1_START: 已完成历史列表与迁移')
    expect(res.prefix).toContain('SUM_2_START: 已完成前端组件与单测')
  })

  it('compacts overlong XML dependency names across 5 deps and guarantees verify-* a non-zero dependency budget', async () => {
    const longTaskDesc = '详尽的跨层功能任务说明，含多个接口路径、数据库字段与前后联调验收细则——'.repeat(12)
    const priorResults = new Map<string, string>()
    const priorMeta = new Map<string, { description: string; codeSkeleton?: string; outputSchema?: string }>()
    const depIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const id = `dep-${i}`
      depIds.push(id)
      priorResults.set(id, `DEP_${i}_DONE: 新增接口与测试全部通过，共 ${i * 10} 条用例`)
      priorMeta.set(id, {
        description: `任务 #${i} ${longTaskDesc}`,
        codeSkeleton: `### mod_${i}.py\ndef route_${i}(): ...\n` + 'x'.repeat(800),
      })
    }

    // Direct budget test with 5 huge-named deps under tight cap: never drops to 0.
    const direct = composeDependencyPrefix(
      depIds.map(id => ({
        name: priorMeta.get(id)!.description,
        schemaAttr: '',
        skeleton: priorMeta.get(id)!.codeSkeleton,
        summary: priorResults.get(id),
      })),
      3_500,
    )
    expect(direct.prefix.length).toBeLessThanOrEqual(3_500)
    expect(direct.skeletonChars).toBeGreaterThan(500)
    expect(direct.summaryChars).toBeGreaterThan(100)
    expect(direct.prefix).toContain('DEP_1_DONE')
    expect(direct.prefix).toContain('DEP_5_DONE')

    // End-to-end verify-* task with a long 4,500-char description and NO skeletons:
    // previously MAX_PROMPT_LEN=4000 caused depBudget=0 and wiped all 5 upstream results.
    const noSkelMeta = new Map(depIds.map(id => [id, { description: `任务 #${id} ${longTaskDesc}` }]))
    const captured = await runBatch({
      chatSessionId: 'sess-verify-5deps',
      tasks: [{
        id: 'verify-brownfield-1',
        description: '[系统验证任务] ' + '请核查全部代码与浏览器双视口冒烟验收细节。'.repeat(220),
        assignedAgent: '开发',
        dependencies: depIds,
        declaredFiles: [],
        batch: 0,
      }],
      priorResults,
      priorMeta: noSkelMeta,
    })
    const verifyPrompt = captured[0].prompt
    expect(verifyPrompt).toContain('DEP_1_DONE')
    expect(verifyPrompt).toContain('DEP_5_DONE')
  })
})
