import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compilePlan } from '@/lib/services/plan-compiler'
import {
  buildArchitectPlanPrompt,
  buildArchitectRepairPrompt,
  MAX_SPEC_PROMPT_CHARS,
} from '@/lib/services/architect-plan-prompts'
import {
  detectLargeSourceFiles,
  listExistingProjectFiles,
  readProjectSpecIfPresent,
} from '@/lib/services/project-spec'
import {
  isPathInAllowedScopes,
  normalizeScopePattern,
  scopeContainsPath,
  scopesOverlap,
} from '@/lib/contracts/file-scopes'

const AGENTS = [
  { id: 'be', name: '后端工程师', expertise: 'FastAPI、Python', platform: 'codex', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
  { id: 'fe', name: '前端工程师', expertise: 'React、TypeScript', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
  { id: 'qa', name: '测试工程师', expertise: '集成测试', platform: 'claude-code', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

function backendTask(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    requirementIds: ['req-be'],
    description: '实现 FastAPI 后端接口与测试',
    assignedAgent: '后端工程师',
    dependencies: [],
    declared_files: ['app/main.py', 'tests/test_api.py'],
    acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
    ...overrides,
  }
}

describe('Phase 2.10 P0: plan acceptance-command satisfiability', () => {
  it('rejects pytest without any declared test file in task or dependency closure', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI 后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' }],
        tasks: [backendTask({ declared_files: ['app/main.py'] })],
      },
    })
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.errors.some(e =>
      e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND'
      && e.message.includes('pytest')
      && e.message.includes('测试文件'),
    )).toBe(true)
  })

  it('accepts pytest when a dependency in the closure declares a matching Python test file', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI 后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' }],
        tasks: [
          backendTask({ id: 1, declared_files: ['tests/test_api.py'] }),
          backendTask({ id: 2, dependencies: [1], declared_files: ['app/main.py'] }),
        ],
      },
    })
    expect(res.ok, JSON.stringify(!res.ok ? res.errors : [])).toBe(true)
  })

  it('rejects npm test / vitest without a JS/TS test file (Python test does not satisfy it)', () => {
    const basePlan = (declared: string[], deps: number[] = []) => ({
      techStack: deps.length > 0 ? 'Backend: Python FastAPI; Frontend: React + TypeScript + Vite' : 'React + TypeScript + Vite',
      requirements: [{ id: 'req-fe', summary: 'React 前端页面', kind: 'frontend' }],
      tasks: [
        ...(deps.length > 0 ? [backendTask({ id: 1, requirementIds: ['req-be'], dependencies: [] })] : []),
        {
          id: 2,
          requirementIds: ['req-fe'],
          description: '实现 React 前端页面',
          assignedAgent: '前端工程师',
          dependencies: deps,
          declared_files: declared,
          acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
        },
      ],
    })
    const bad = compilePlan({
      requestText: '实现 React 前端页面',
      agents: AGENTS,
      rawPlan: basePlan(['frontend/package.json', 'frontend/src/App.tsx'], [1]),
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('JS/TS 测试文件'))).toBe(true)
    }

    const good = compilePlan({
      requestText: '实现 React 前端页面',
      agents: AGENTS,
      rawPlan: basePlan(['frontend/package.json', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx'], [1]),
    })
    expect(good.ok, JSON.stringify(!good.ok ? good.errors : [])).toBe(true)
  })

  it('rejects npm run build / vite build without package.json or Vite index.html', () => {
    const plan = (declared: string[]) => ({
      techStack: 'React + Vite + TypeScript',
      requirements: [{ id: 'req-fe', summary: 'React 前端页面', kind: 'frontend' }],
      tasks: [{
        id: 1,
        requirementIds: ['req-fe'],
        description: '实现 React 前端并构建',
        assignedAgent: '前端工程师',
        dependencies: [],
        declared_files: declared,
        acceptance_commands: [
          { cwd: 'frontend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
        ],
      }],
    })
    const noPkg = compilePlan({
      requestText: '实现 React 前端页面',
      agents: AGENTS,
      rawPlan: plan(['frontend/index.html', 'frontend/src/App.tsx']),
    })
    expect(noPkg.ok).toBe(false)
    if (!noPkg.ok) {
      expect(noPkg.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('frontend/package.json'))).toBe(true)
    }

    const noIndex = compilePlan({
      requestText: '实现 React 前端页面',
      agents: AGENTS,
      rawPlan: plan(['frontend/package.json', 'frontend/src/App.tsx']),
    })
    expect(noIndex.ok).toBe(false)
    if (!noIndex.ok) {
      expect(noIndex.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('frontend/index.html'))).toBe(true)
    }

    const okRes = compilePlan({
      requestText: '实现 React 前端页面',
      agents: AGENTS,
      rawPlan: plan(['frontend/package.json', 'frontend/index.html', 'frontend/src/App.tsx']),
    })
    expect(okRes.ok, JSON.stringify(!okRes.ok ? okRes.errors : [])).toBe(true)
  })

  it('rejects a non-"." cwd directory not present in the declared closure', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI 后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' }],
        tasks: [backendTask({
          declared_files: ['app/main.py', 'tests/test_api.py'],
          acceptance_commands: [{ cwd: 'backend', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
        })],
      },
    })
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('cwd="backend"'))).toBe(true)
  })

  it('defaults schemaMode to soft (format warnings do not fail tasks) while honoring explicit hard', () => {
    const make = (extra: Record<string, unknown>) => compilePlan({
      requestText: '实现 FastAPI 后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' }],
        tasks: [backendTask({
          output_schema: ['implemented_files:string[] - 文件', 'blocked_reason:string - 阻塞原因'],
          ...extra,
        })],
      },
    })
    const soft = make({})
    expect(soft.ok).toBe(true)
    if (soft.ok) {
      expect(soft.plan.tasks[0].contract.acceptance.schemaMode).toBe('soft')
    }
    const hard = make({ schema_mode: 'hard' })
    expect(hard.ok).toBe(true)
    if (hard.ok) {
      expect(hard.plan.tasks[0].contract.acceptance.schemaMode).toBe('hard')
    }
  })
})

describe('Phase 2.10 P0: allowedScopes contract validation', () => {
  const scopedPlan = (beScopes: string[], feScopes: string[], feDependsOnBe = false) => ({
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
        description: '定义共享 API 契约（字段与 SSE 事件）',
        assignedAgent: '后端工程师',
        dependencies: [],
        declared_files: ['docs/api-contract.md'],
      },
      {
        id: 2,
        requirementIds: ['req-be'],
        description: '实现 FastAPI 接口',
        assignedAgent: '后端工程师',
        dependencies: [1],
        declared_files: ['app/main.py', 'tests/test_api.py'],
        allowed_scopes: beScopes,
        acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
      },
      {
        id: 3,
        requirementIds: ['req-fe'],
        description: '实现 React 前端',
        assignedAgent: '前端工程师',
        dependencies: feDependsOnBe ? [1, 2] : [1],
        declared_files: ['frontend/package.json', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx'],
        allowed_scopes: feScopes,
        acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
      },
    ],
  })

  it('accepts disjoint scopes on parallel tasks and stores normalized scopes in the contract', () => {
    const res = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: scopedPlan(['tests/**'], ['./frontend/src/']),
    })
    expect(res.ok, JSON.stringify(!res.ok ? res.errors : [])).toBe(true)
    if (!res.ok) return
    const be = res.plan.tasks.find(t => t.scheduled.assignedAgent === '后端工程师' && t.scheduled.declaredFiles.includes('app/main.py'))
    const fe = res.plan.tasks.find(t => t.scheduled.assignedAgent === '前端工程师')
    expect(be?.contract.capabilities.allowedScopes).toEqual(['tests/**'])
    expect(fe?.contract.capabilities.allowedScopes).toEqual(['frontend/src/**'])
  })

  it('rejects overlapping allowedScopes between parallel tasks unless ordered by dependency', () => {
    const overlap = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: scopedPlan(['shared/**'], ['shared/ui/**']),
    })
    expect(overlap.ok).toBe(false)
    if (!overlap.ok) {
      expect(overlap.errors.some(e => e.code === 'OVERLAPPING_ALLOWED_SCOPES')).toBe(true)
    }

    const ordered = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: scopedPlan(['shared/**'], ['shared/ui/**'], true),
    })
    expect(ordered.ok, JSON.stringify(!ordered.ok ? ordered.errors : [])).toBe(true)
  })

  it('rejects cross-overlap between a parallel task allowedScope and another task declaredFiles', () => {
    // Backend's allowedScopes ['tests/**'] covers frontend's declared test file.
    const scopeCoversFile = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: (() => {
        const plan = scopedPlan(['tests/**'], [])
        const fe = plan.tasks[2] as typeof plan.tasks[number] & { declared_files: string[] }
        fe.declared_files = [...fe.declared_files, 'tests/test_frontend.spec.ts']
        return plan
      })(),
    })
    expect(scopeCoversFile.ok).toBe(false)
    if (!scopeCoversFile.ok) {
      const err = scopeCoversFile.errors.find(e => e.code === 'OVERLAPPING_ALLOWED_SCOPES')
      expect(err?.message).toContain('tests/test_frontend.spec.ts')
    }

    // Frontend's allowedScopes ['app/**'] covers backend's declared app/main.py.
    const scopeCoversUpstream = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: scopedPlan([], ['app/**']),
    })
    expect(scopeCoversUpstream.ok).toBe(false)
    if (!scopeCoversUpstream.ok) {
      const err = scopeCoversUpstream.errors.find(e => e.code === 'OVERLAPPING_ALLOWED_SCOPES')
      expect(err?.message).toContain('app/main.py')
    }

    // Serialized dependency order makes the same cross-overlap legitimate.
    const serialized = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: scopedPlan([], ['app/**'], true),
    })
    expect(serialized.ok, JSON.stringify(!serialized.ok ? serialized.errors : [])).toBe(true)
  })

  it('rejects unsafe or wildcard-middle scope patterns', () => {
    const invalid = compilePlan({
      requestText: '实现 FastAPI + React 应用',
      agents: AGENTS,
      rawPlan: scopedPlan(['../secret/**'], ['frontend/*.tsx']),
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.errors.filter(e => e.code === 'INVALID_ALLOWED_SCOPE')).toHaveLength(2)
    }
    expect(normalizeScopePattern('tests/**')).toBe('tests/**')
    expect(normalizeScopePattern('tests/')).toBe('tests/**')
    expect(normalizeScopePattern('tests/**/sub')).toBeNull()
    expect(normalizeScopePattern('/abs/**')).toBeNull()
    expect(normalizeScopePattern('../x/**')).toBeNull()
  })

  it('matches files within normalized scopes and detects overlap', () => {
    expect(scopeContainsPath('tests/**', 'tests/test_api.py')).toBe(true)
    expect(scopeContainsPath('tests/**', 'tests/nested/helper.ts')).toBe(true)
    expect(scopeContainsPath('tests/**', 'tests_extra/a.py')).toBe(false)
    expect(isPathInAllowedScopes('frontend\\src\\Component.tsx', ['frontend/src/**'])).toBe(true)
    expect(isPathInAllowedScopes('frontend/src/.env', ['frontend/src/**'])).toBe(true)
    expect(scopesOverlap('tests/**', 'tests/unit/**')).toBe(true)
    expect(scopesOverlap('tests/**', 'frontend/src/**')).toBe(false)
  })
})

describe('Phase 2.10 P0: spec prompt limit lifted to 32k with explicit file pointer', () => {
  let tempDir = ''
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    tempDir = ''
  })

  it('keeps spec content beyond the old 8k/12k limits and tells the architect to Read the spec file when clipped', () => {
    const markerAfter12k = 'SPEC_MARKER_AFTER_12K'
    const longSpec = 'A'.repeat(15_000) + markerAfter12k + 'B'.repeat(5_000)
    expect(longSpec.length).toBeGreaterThan(12_000)
    expect(longSpec.length).toBeLessThan(MAX_SPEC_PROMPT_CHARS)

    const prompt = buildArchitectPlanPrompt({
      requestText: '按 EVAL_SPEC.md 实现应用',
      specText: longSpec,
      specPath: 'EVAL_SPEC.md',
      agents: AGENTS,
    })
    expect(prompt).toContain(markerAfter12k)
    expect(prompt).not.toContain('规格文件超过')
    expect(prompt).toContain('UNSATISFIABLE_ACCEPTANCE_COMMAND')
    expect(prompt).toContain('allowed_scopes')
    expect(prompt).toContain('blocked_reason 仅在')
    expect(prompt).toContain('垂直切片')

    const tooLongSpec = 'C'.repeat(MAX_SPEC_PROMPT_CHARS) + 'SPEC_MARKER_AFTER_32K'
    const clippedPrompt = buildArchitectPlanPrompt({
      requestText: '按 EVAL_SPEC.md 实现应用',
      specText: tooLongSpec,
      specPath: 'docs/EVAL_SPEC.md',
      agents: AGENTS,
    })
    expect(clippedPrompt).not.toContain('SPEC_MARKER_AFTER_32K')
    expect(clippedPrompt).toContain('规格文件超过 32000 字符已截断')
    expect(clippedPrompt).toContain('docs/EVAL_SPEC.md')
    expect(clippedPrompt).toContain('Read 工具')
  })

  it('repair prompt keeps spec and previous architecture beyond the old 5k/8k limits', () => {
    const specMarker = 'REPAIR_SPEC_MARKER_AFTER_8K'
    const archMarker = 'REPAIR_ARCH_MARKER_AFTER_8K'
    const prompt = buildArchitectRepairPrompt({
      requestText: '按规格实现应用',
      specText: `${'S'.repeat(10_000)}${specMarker}`,
      specPath: 'EVAL_SPEC.md',
      architectureText: `${'R'.repeat(10_000)}${archMarker}`,
      agents: AGENTS,
      diagnosticErrors: ['[UNSATISFIABLE_ACCEPTANCE_COMMAND] pytest missing test file'],
    })
    expect(prompt).toContain(specMarker)
    expect(prompt).toContain(archMarker)
    expect(prompt).toContain('UNSATISFIABLE_ACCEPTANCE_COMMAND')
  })

  it('readProjectSpecIfPresent returns the full spec text without the old 12k slice', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-spec-reader-'))
    const body = `${'X'.repeat(20_000)}TAIL_MARKER_BEYOND_12K`
    writeFileSync(join(tempDir, 'EVAL_SPEC.md'), body, 'utf8')
    const spec = readProjectSpecIfPresent(tempDir)
    expect(spec?.relativePath).toBe('EVAL_SPEC.md')
    expect(spec?.text.length).toBe(body.length)
    expect(spec?.text).toContain('TAIL_MARKER_BEYOND_12K')
    expect(readProjectSpecIfPresent(join(tempDir, 'missing'))).toBeUndefined()
  })

  it('readProjectSpecIfPresent loads user-named .md spec files with priority and blocks path traversal (P2-2)', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-spec-named-'))
    writeFileSync(join(tempDir, 'SPEC.md'), '# Generic spec\n', 'utf8')
    writeFileSync(join(tempDir, 'FEATURE_RFC.md'), '# Feature RFC\n### 1. SLA 指标\n', 'utf8')

    // Explicitly named FEATURE_RFC.md takes priority over generic SPEC.md
    const named = readProjectSpecIfPresent(tempDir, '请严格按 FEATURE_RFC.md 的要求完成改造')
    expect(named?.relativePath).toBe('FEATURE_RFC.md')
    expect(named?.text).toContain('SLA 指标')

    // Path traversal attempts are rejected and fall back safely to SPEC.md
    const traversal = readProjectSpecIfPresent(tempDir, '请读取 ../secret.md')
    expect(traversal?.relativePath).toBe('SPEC.md')
  })

  it('allows up to 16 declared files per task and rejects >16 with TASK_TOO_LARGE', () => {
    const files16 = [...Array.from({ length: 15 }, (_, i) => `app/mod_${i}.py`), 'tests/test_api.py']
    const ok = compilePlan({
      requestText: '实现 FastAPI 后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' }],
        tasks: [backendTask({ declared_files: files16 })],
      },
    })
    expect(ok.ok, JSON.stringify(!ok.ok ? ok.errors : [])).toBe(true)

    const files17 = [...Array.from({ length: 16 }, (_, i) => `app/mod_${i}.py`), 'tests/test_api.py']
    const tooBig = compilePlan({
      requestText: '实现 FastAPI 后端接口',
      agents: AGENTS,
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口', kind: 'backend' }],
        tasks: [backendTask({ declared_files: files17 })],
      },
    })
    expect(tooBig.ok).toBe(false)
    if (!tooBig.ok) {
      expect(tooBig.errors.some(e => e.code === 'TASK_TOO_LARGE' && e.message.includes('17'))).toBe(true)
    }
    const prompt = buildArchitectPlanPrompt({ requestText: '实现前后端应用', agents: AGENTS })
    expect(prompt).toContain('TASK_TOO_LARGE')
    expect(prompt).toContain('业务功能任务建议 ≤6 个源文件')
    expect(prompt).toContain('存量仓库严禁把无需修改的既有文件写入 declared_files')
  })
})

describe('Brownfield existing-file awareness in plan satisfiability', () => {
  let tempDir = ''
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    tempDir = ''
  })

  it('satisfies Vite npm run build and npm test from existingFiles without forcing untouched frontend/index.html or frontend/package.json into declared_files', () => {
    const res = compilePlan({
      requestText: '在现有 React + Vite 前端新增面试历史列表组件',
      agents: AGENTS,
      existingFiles: [
        'frontend/package.json',
        'frontend/index.html',
        'frontend/vite.config.js',
        'frontend/tests/port-consistency.test.mjs',
      ],
      rawPlan: {
        techStack: 'React + Vite + TypeScript',
        requirements: [{ id: 'req-fe', summary: '新增面试历史列表组件', kind: 'frontend' }],
        tasks: [{
          id: 1,
          requirementIds: ['req-fe'],
          description: '新增 InterviewHistoryList 组件与测试',
          assignedAgent: '前端工程师',
          dependencies: [],
          declared_files: ['frontend/src/components/InterviewHistoryList.tsx'],
          acceptance_commands: [
            { cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true },
            { cwd: 'frontend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
          ],
        }],
      },
    })
    expect(res.ok, JSON.stringify(!res.ok ? res.errors : [])).toBe(true)
  })

  it('still rejects Vite build when existingFiles has package.json + vite.config.js but lacks index.html', () => {
    const res = compilePlan({
      requestText: '在现有 React + Vite 前端新增组件',
      agents: AGENTS,
      existingFiles: [
        'frontend/package.json',
        'frontend/vite.config.js',
      ],
      rawPlan: {
        techStack: 'React + Vite + TypeScript',
        requirements: [{ id: 'req-fe', summary: '前端组件', kind: 'frontend' }],
        tasks: [{
          id: 1,
          requirementIds: ['req-fe'],
          description: '修改 App.tsx',
          assignedAgent: '前端工程师',
          dependencies: [],
          declared_files: ['frontend/src/App.tsx'],
          acceptance_commands: [
            { cwd: 'frontend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
          ],
        }],
      },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('frontend/index.html'))).toBe(true)
    }
  })

  it('matches test ecosystem strictly for existingFiles (existing Python tests satisfy pytest but not npm test)', () => {
    const pyOk = compilePlan({
      requestText: '扩展现有 FastAPI 面试接口',
      agents: AGENTS,
      existingFiles: ['backend/app/main.py', 'backend/tests/test_legacy.py'],
      rawPlan: {
        techStack: 'Python FastAPI',
        requirements: [{ id: 'req-be', summary: 'FastAPI 接口扩展', kind: 'backend' }],
        tasks: [backendTask({
          declared_files: ['backend/app/services/interview.py'],
          acceptance_commands: [{ cwd: 'backend', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
        })],
      },
    })
    expect(pyOk.ok, JSON.stringify(!pyOk.ok ? pyOk.errors : [])).toBe(true)

    const mismatch = compilePlan({
      requestText: '扩展现有前端并跑 npm test',
      agents: AGENTS,
      existingFiles: ['frontend/package.json', 'frontend/tests/test_python_only.py'],
      rawPlan: {
        techStack: 'React + TypeScript + Vite',
        requirements: [{ id: 'req-fe', summary: '前端改动', kind: 'frontend' }],
        tasks: [{
          id: 1,
          requirementIds: ['req-fe'],
          description: '修改前端组件',
          assignedAgent: '前端工程师',
          dependencies: [],
          declared_files: ['frontend/src/App.tsx'],
          acceptance_commands: [{ cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true }],
        }],
      },
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) {
      expect(mismatch.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('JS/TS 测试文件'))).toBe(true)
    }
  })

  it('listExistingProjectFiles scans brownfield workspace BFS-first and skips node_modules/.git/__pycache__', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-existing-files-'))
    mkdirSync(join(tempDir, 'frontend', 'src'), { recursive: true })
    mkdirSync(join(tempDir, 'frontend', 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(tempDir, 'backend', '__pycache__'), { recursive: true })
    mkdirSync(join(tempDir, '.git'), { recursive: true })
    writeFileSync(join(tempDir, 'README.md'), 'hi\n')
    writeFileSync(join(tempDir, 'frontend', 'package.json'), '{}\n')
    writeFileSync(join(tempDir, 'frontend', 'index.html'), '<html></html>\n')
    writeFileSync(join(tempDir, 'frontend', 'src', 'App.tsx'), 'export {}\n')
    writeFileSync(join(tempDir, 'frontend', 'node_modules', 'pkg', 'index.js'), 'skip\n')
    writeFileSync(join(tempDir, 'backend', '__pycache__', 'mod.pyc'), 'skip\n')
    writeFileSync(join(tempDir, '.git', 'HEAD'), 'ref: refs/heads/master\n')

    const found = listExistingProjectFiles(tempDir)
    expect(found).toContain('README.md')
    expect(found).toContain('frontend/package.json')
    expect(found).toContain('frontend/index.html')
    expect(found).toContain('frontend/src/App.tsx')
    expect(found.some(f => f.includes('node_modules') || f.includes('__pycache__') || f.startsWith('.git'))).toBe(false)
    expect(listExistingProjectFiles(join(tempDir, 'nonexistent'))).toEqual([])
  })

  it('detectLargeSourceFiles flags >=600-line source files and injects modularization hint into architect prompt', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenthub-large-files-'))
    mkdirSync(join(tempDir, 'backend', 'app', 'services'), { recursive: true })
    mkdirSync(join(tempDir, 'docs'), { recursive: true })
    const bigPy = Array.from({ length: 650 }, (_, i) => `def helper_${i}(): return "padding_payload_${i}"`).join('\n')
    const smallPy = 'def tiny(): return 1\n'
    const bigMd = Array.from({ length: 700 }, (_, i) => `- doc line ${i} with enough padding text`).join('\n')
    writeFileSync(join(tempDir, 'backend', 'app', 'services', 'interview.py'), bigPy, 'utf8')
    writeFileSync(join(tempDir, 'backend', 'app', 'services', 'small.py'), smallPy, 'utf8')
    writeFileSync(join(tempDir, 'docs', 'notes.md'), bigMd, 'utf8')

    const existing = listExistingProjectFiles(tempDir)
    const large = detectLargeSourceFiles(tempDir, existing)
    expect(large).toEqual([{ path: 'backend/app/services/interview.py', lines: 650 }])

    const promptWithLarge = buildArchitectPlanPrompt({
      requestText: '扩展面试历史与断点续面',
      largeExistingFiles: large,
      agents: AGENTS,
    })
    expect(promptWithLarge).toContain('工作区已有较大源码文件（≥600 行')
    expect(promptWithLarge).toContain('backend/app/services/interview.py (650 行)')
    expect(promptWithLarge).toContain('原大文件仅保留薄入口/胶水接线')

    const promptClean = buildArchitectPlanPrompt({
      requestText: '全新绿地项目',
      largeExistingFiles: [],
      agents: AGENTS,
    })
    expect(promptClean).not.toContain('工作区已有较大源码文件（≥600 行')
  })
})
