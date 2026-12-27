import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 架构守卫 — 高内聚与低耦合静态门禁：
 * 1. 全仓 `src/` 文件级零循环依赖（Tarjan SCC，含 type import 与 re-export）；
 * 2. L0 契约层（`src/lib/contracts/*`）零上层依赖、零 Prisma / 子进程副作用；
 * 3. 核心分层单向依赖（adapter / u14 / orchestrator 不得反向 import 上层，前端不得直引服务端 DB / services / execution）；
 * 4. 防上帝文件复胖熔断（单文件行数硬上限 800 行，新增独立职责须拆独立窄接口模块）。
 */

const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url))
const MAX_FILE_LINES = 800

function walkSrc(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'generated') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkSrc(full))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      out.push(full)
    }
  }
  return out
}

const ALL_FILES = walkSrc(SRC_ROOT)
const REL_FILES = ALL_FILES.map(f => relative(SRC_ROOT, f).replace(/\\/g, '/'))
const FILE_SET = new Set(REL_FILES)

function resolveInternalImport(fromRel: string, specifier: string): string | null {
  let target: string | null = null
  if (specifier.startsWith('@/')) {
    target = specifier.slice(2)
  } else if (specifier.startsWith('.')) {
    target = posix.normalize(posix.join(dirname(fromRel), specifier))
  } else {
    return null
  }

  const candidates = [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    `${target}/index.ts`,
    `${target}/index.tsx`,
  ]
  for (const cand of candidates) {
    if (FILE_SET.has(cand)) return cand
  }
  return null
}

function buildGraph(): {
  edges: Map<string, string[]>
  rawImports: Map<string, string[]>
  linesByFile: Map<string, number>
} {
  const edges = new Map<string, string[]>()
  const rawImports = new Map<string, string[]>()
  const linesByFile = new Map<string, number>()

  const importRe = /(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  for (const fullPath of ALL_FILES) {
    const relPath = relative(SRC_ROOT, fullPath).replace(/\\/g, '/')
    const text = readFileSync(fullPath, 'utf8')
    linesByFile.set(relPath, text.split(/\r?\n/).length)

    const resolvedDeps = new Set<string>()
    const specs: string[] = []
    for (const match of text.matchAll(importRe)) {
      const spec = match[1] || match[2]
      if (!spec) continue
      specs.push(spec)
      const resolved = resolveInternalImport(relPath, spec)
      if (resolved && resolved !== relPath) {
        resolvedDeps.add(resolved)
      }
    }
    edges.set(relPath, [...resolvedDeps])
    rawImports.set(relPath, specs)
  }

  return { edges, rawImports, linesByFile }
}

const GRAPH = buildGraph()

describe('架构守卫 — 高内聚与低耦合静态边界', () => {
  it('src/ 全仓文件级零循环依赖（SCC = 0）', () => {
    let index = 0
    const stack: string[] = []
    const onStack = new Set<string>()
    const indices = new Map<string, number>()
    const lowlink = new Map<string, number>()
    const cycles: string[][] = []

    function strongConnect(v: string) {
      indices.set(v, index)
      lowlink.set(v, index)
      index++
      stack.push(v)
      onStack.add(v)

      for (const w of GRAPH.edges.get(v) ?? []) {
        if (!indices.has(w)) {
          strongConnect(w)
          lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
        }
      }

      if (lowlink.get(v) === indices.get(v)) {
        const component: string[] = []
        while (true) {
          const w = stack.pop()!
          onStack.delete(w)
          component.push(w)
          if (w === v) break
        }
        if (component.length > 1) {
          cycles.push(component.reverse())
        }
      }
    }

    for (const file of FILE_SET) {
      if (!indices.has(file)) strongConnect(file)
    }

    expect(
      cycles.map(c => c.join(' <-> ')),
      '禁止文件级循环依赖；请将共享类型或纯规则下沉到 src/lib/contracts/',
    ).toEqual([])
  })

  it('L0 契约层（src/lib/contracts/*）不得反向依赖上层或引入 Prisma / child_process', () => {
    const upwardViolations: string[] = []
    const sideEffectViolations: string[] = []

    for (const [from, targets] of GRAPH.edges.entries()) {
      if (!from.startsWith('lib/contracts/')) continue
      for (const to of targets) {
        if (!to.startsWith('lib/contracts/')) {
          upwardViolations.push(`${from} -> ${to}`)
        }
      }
      for (const rawSpec of GRAPH.rawImports.get(from) ?? []) {
        if (rawSpec === '@/lib/db' || rawSpec === 'child_process' || rawSpec === 'node:child_process') {
          sideEffectViolations.push(`${from} imports ${rawSpec}`)
        }
      }
    }

    expect(upwardViolations, 'src/lib/contracts/ 只能同层互引，不得依赖上层目录').toEqual([])
    expect(sideEffectViolations, 'src/lib/contracts/ 不得直接引入数据库或子进程副作用').toEqual([])
  })

  it('核心分层保持单向依赖，禁止下层反向 import 上层及前端跨界引服务端', () => {
    const violations: string[] = []

    for (const [from, targets] of GRAPH.edges.entries()) {
      for (const to of targets) {
        if (
          from.startsWith('lib/adapter/')
          && (
            to.startsWith('lib/orchestrator/')
            || to.startsWith('lib/u14/')
            || to.startsWith('lib/execution/')
            || to.startsWith('lib/services/')
            || to.startsWith('components/')
            || to.startsWith('app/')
          )
        ) {
          violations.push(`[adapter upward] ${from} -> ${to}`)
        }

        if (
          from.startsWith('lib/u14/')
          && (
            to.startsWith('lib/execution/')
            || to.startsWith('lib/services/')
            || to.startsWith('components/')
            || to.startsWith('app/')
          )
        ) {
          violations.push(`[u14 upward] ${from} -> ${to}`)
        }

        if (
          from.startsWith('lib/orchestrator/')
          && (
            to.startsWith('lib/u14/')
            || to.startsWith('lib/execution/')
            || to.startsWith('lib/services/')
            || to.startsWith('components/')
            || to.startsWith('app/')
          )
        ) {
          violations.push(`[orchestrator upward] ${from} -> ${to}`)
        }

        if (
          (from.startsWith('components/') || from.startsWith('lib/hooks/'))
          && (
            to === 'lib/db.ts'
            || to.startsWith('lib/services/')
            || to.startsWith('lib/execution/')
          )
        ) {
          violations.push(`[client->server leak] ${from} -> ${to}`)
        }
      }
    }

    expect(violations, '检测到违反单向分层规范的反向/跨界依赖').toEqual([])
  })

  it(`防上帝文件复胖：src/ 下单文件不得超过 ${MAX_FILE_LINES} 行`, () => {
    const oversized: string[] = []
    for (const [file, lines] of GRAPH.linesByFile.entries()) {
      if (lines > MAX_FILE_LINES) {
        oversized.push(`${file} (${lines} lines)`)
      }
    }
    expect(
      oversized,
      `单文件超过 ${MAX_FILE_LINES} 行；新增独立职责应拆分为窄接口独立模块，勿往大文件继续堆叠`,
    ).toEqual([])
  })
})
