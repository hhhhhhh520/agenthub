import { describe, expect, it } from 'vitest'
import {
  deriveSpecRequirements,
  formatDerivedSpecRequirementsPrompt,
} from '@/lib/contracts/spec-requirements'
import {
  buildArchitectPlanPrompt,
  buildArchitectRepairPrompt,
  compilePlan,
} from '@/lib/services/plan-compiler'

const REAL_EVAL_SPEC = `# PhonePick Assistant — 功能复刻任务

## 目标
从零实现一个中文“手机选购助手”Web 应用。

## 技术栈
- 后端：Python 3 + FastAPI + SQLite
- 前端：React + Vite + TypeScript

## 必须实现

### 1. 样例数据
内置 20–30 条手机数据。

### 2. 推荐 API
\`POST /api/chat\`
\`\`\`markdown
### 代码块内的假标题（绝不能被误提取）
\`\`\`

### 3. 手机查询与对比
- \`GET /api/phones\`
- \`POST /api/compare\`

### 4. 前端
- 中文聊天界面、手机卡片、多选对比视图

### 5. 测试
后端 pytest，前端 Vitest

## 验收命令
### 后端验收
- \`pytest -q\`

## 示例验收问句
1. 预算 3000，喜欢拍照和续航

## 交付要求
- 根目录提供 README.md
`

const AGENTS = [
  { id: 'be-1', name: '后端工程师', expertise: 'Python FastAPI', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']) },
  { id: 'fe-1', name: '前端工程师', expertise: 'React TypeScript', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']) },
]

describe('Phase 2.10 (2.1) — Spec section requirement auto-derivation', () => {
  it('derives spec-1..spec-5 from functional ### headings while skipping meta sections and code fences', () => {
    const derived = deriveSpecRequirements(REAL_EVAL_SPEC)
    expect(derived.map(r => ({ id: r.id, summary: r.summary, kind: r.kind, source: r.source }))).toEqual([
      { id: 'spec-1', summary: '样例数据', kind: 'data', source: 'h3' },
      { id: 'spec-2', summary: '推荐 API', kind: 'api', source: 'h3' },
      { id: 'spec-3', summary: '手机查询与对比', kind: 'api', source: 'h3' },
      { id: 'spec-4', summary: '前端', kind: 'frontend', source: 'h3' },
      { id: 'spec-5', summary: '测试', kind: 'test', source: 'h3' },
    ])
  })

  it('falls back to numbered ## headings when a spec has no ### functional subheadings', () => {
    const h2Spec = `# Todo Service
## 0. 目标
做一个任务管理服务
## 1. 数据模型与持久化
SQLite 表结构
## 2. REST API
CRUD 接口
## 3. 前端看板界面
React 列表与拖拽
## 4. 技术栈
Node + React
`
    const derived = deriveSpecRequirements(h2Spec)
    expect(derived.map(r => ({ id: r.id, summary: r.summary, source: r.source }))).toEqual([
      { id: 'spec-1', summary: '数据模型与持久化', source: 'numbered_h2' },
      { id: 'spec-2', summary: 'REST API', source: 'numbered_h2' },
      { id: 'spec-3', summary: '前端看板界面', source: 'numbered_h2' },
    ])
  })

  it('rejects a plan that omits any auto-derived spec requirement even when architect self-declared requirements pass', () => {
    const res = compilePlan({
      requestText: '按 EVAL_SPEC.md 实现手机选购助手',
      specText: REAL_EVAL_SPEC,
      agents: AGENTS,
      rawPlan: {
        techStack: 'Backend: Python 3 + FastAPI + SQLite; Frontend: React + Vite + TypeScript',
        requirements: [
          { id: 'req-self-be', summary: '后端', kind: 'backend' },
          { id: 'req-self-fe', summary: '前端', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-self-be', 'spec-1', 'spec-2'],
            description: '实现样例数据与推荐 API',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py', 'tests/test_api.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['req-self-fe', 'spec-4', 'spec-5'],
            description: '实现前端与测试',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['frontend/package.json', 'frontend/index.html', 'frontend/src/App.tsx', 'frontend/src/App.test.tsx'],
            acceptance_commands: [
              { cwd: 'frontend', command: 'npm', args: ['test'], timeoutMs: 60_000, required: true },
              { cwd: 'frontend', command: 'npm', args: ['run', 'build'], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })

    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.errors.some(e => e.code === 'UNCOVERED_REQUIREMENT' && e.message.includes('spec-3') && e.message.includes('手机查询与对比'))).toBe(true)
  })

  it('passes and merges derived requirements once every spec-* item is claimed by tasks', () => {
    const res = compilePlan({
      requestText: '按 EVAL_SPEC.md 实现手机选购助手',
      specText: REAL_EVAL_SPEC,
      agents: AGENTS,
      rawPlan: {
        techStack: 'Backend: Python 3 + FastAPI + SQLite; Frontend: React + Vite + TypeScript',
        requirements: [
          { id: 'req-readme', summary: 'README 说明', kind: 'docs' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['spec-1', 'spec-2', 'spec-3', 'spec-5'],
            description: '实现样例数据、推荐 API、查询对比接口及后端测试',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['app/main.py', 'tests/test_api.py'],
            acceptance_commands: [{ cwd: '.', command: 'pytest', args: ['-q'], timeoutMs: 60_000, required: true }],
          },
          {
            id: 2,
            requirementIds: ['spec-4', 'spec-5', 'req-readme'],
            description: '实现 React 前端界面、组件测试与 README',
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
    const reqIds = res.plan.requirements.map(r => r.id)
    expect(reqIds).toEqual(expect.arrayContaining(['spec-1', 'spec-2', 'spec-3', 'spec-4', 'spec-5', 'req-readme']))
  })

  it('injects derived spec-* mandatory requirement IDs into both plan and repair prompts', () => {
    const derived = deriveSpecRequirements(REAL_EVAL_SPEC)
    const snippet = formatDerivedSpecRequirementsPrompt(derived)
    expect(snippet).toContain('spec-1：样例数据')
    expect(snippet).toContain('spec-3：手机查询与对比')

    const planPrompt = buildArchitectPlanPrompt({
      requestText: '实现应用',
      specText: REAL_EVAL_SPEC,
      specPath: 'EVAL_SPEC.md',
      agents: AGENTS,
    })
    expect(planPrompt).toContain('spec-1：样例数据')
    expect(planPrompt).toContain('spec-5：测试')

    const repairPrompt = buildArchitectRepairPrompt({
      requestText: '实现应用',
      specText: REAL_EVAL_SPEC,
      specPath: 'EVAL_SPEC.md',
      architectureText: '## 架构设计',
      agents: AGENTS,
      diagnosticErrors: ['[UNCOVERED_REQUIREMENT] 规格自动派生需求「spec-3」未覆盖'],
    })
    expect(repairPrompt).toContain('spec-3：手机查询与对比')
  })

  it('skips pure read-only acceptance/verification sections (e.g. 跨包联合验收) while keeping real test sections and warning architect not to duplicate verify-*', () => {
    const monorepoRfc = `# HomeRail Run Compare
## 目标
实现跨包运行对比。
## 功能范围
### 1. 共享协议契约（homerail_protocol）
定义 schema。
### 2. Manager 服务端（homerail_manager）
新增对比接口。
### 3. CLI 对比子命令（homerail_cli）
新增 hr compare。
### 4. 单元测试
为新增功能编写单测。
### 5. 跨包联合验收（只读验证）
依次运行 4 个子包的 build/test。
### 6. 验收标准
无密钥泄露。
`
    const derived = deriveSpecRequirements(monorepoRfc)
    expect(derived.map(r => r.summary)).toEqual([
      '共享协议契约（homerail_protocol）',
      'Manager 服务端（homerail_manager）',
      'CLI 对比子命令（homerail_cli）',
      '单元测试',
    ])

    const planPrompt = buildArchitectPlanPrompt({
      requestText: '实现跨包运行对比',
      specText: monorepoRfc,
      agents: AGENTS,
    })
    expect(planPrompt).toContain('verify-*')
    expect(planPrompt).toContain('不要**单独再拆一个')
  })
})
