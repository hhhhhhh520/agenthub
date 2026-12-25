/**
 * Plan Compiler satisfiability checks (Phase 2.10 P0):
 * acceptance commands must be satisfiable from the task's own declared files
 * plus its dependency closure (tests declared, package.json/index.html for
 * builds, non-`.` cwd present in declared paths).
 */
import type { TaskContractCommand } from '@/lib/contracts/task-contract'

const PYTHON_TEST_RE = /(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?:tests?|__tests__)\/.*\.py$/i
const JS_TEST_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:tests?|__tests__)\/.*\.[cm]?[jt]sx?$/i
const NPM_LIKE = new Set(['npm', 'pnpm', 'yarn'])
const PYTHON_BINS = new Set(['python', 'python3', 'py'])
const NPX_BINS = new Set(['npx', 'bunx'])

export interface SatisfiabilityError {
  code: 'UNSATISFIABLE_ACCEPTANCE_COMMAND'
  taskId?: string
  message: string
}

export type TestEcosystem = 'python' | 'js'

export interface AcceptanceCommandKind {
  isTest: boolean
  testEcosystem?: TestEcosystem
  isBuild: boolean
  isViteBuild: boolean
  label: string
}

function commandBaseName(command: string): string {
  return command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
}

export function isTestArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return PYTHON_TEST_RE.test(normalized) || JS_TEST_RE.test(normalized)
}

export function isTestArtifactForEcosystem(filePath: string, ecosystem: TestEcosystem): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return ecosystem === 'python' ? PYTHON_TEST_RE.test(normalized) : JS_TEST_RE.test(normalized)
}

export function classifyAcceptanceCommand(cmd: TaskContractCommand): AcceptanceCommandKind {
  const base = commandBaseName(cmd.command)
  const args = cmd.args.map(a => String(a).toLowerCase())
  const label = [cmd.command, ...cmd.args].join(' ').trim()

  let isTest = false
  let testEcosystem: TestEcosystem | undefined
  let isBuild = false

  if (base === 'pytest') {
    isTest = true
    testEcosystem = 'python'
  } else if (base === 'vitest' || base === 'jest') {
    isTest = true
    testEcosystem = 'js'
  } else if (NPM_LIKE.has(base)) {
    if (
      args[0] === 'test'
      || (args[0] === 'run' && !!args[1] && /^test(?::|$)/.test(args[1]))
      || args.includes('vitest')
      || args.includes('jest')
    ) {
      isTest = true
      testEcosystem = 'js'
    }
    if ((args[0] === 'run' && args[1] === 'build') || args[0] === 'build') {
      isBuild = true
    }
  } else if (NPX_BINS.has(base)) {
    if (args.includes('vitest') || args.includes('jest')) {
      isTest = true
      testEcosystem = 'js'
    } else if (args.includes('pytest')) {
      isTest = true
      testEcosystem = 'python'
    }
    if (args.includes('vite') && args.includes('build')) isBuild = true
  } else if (base === 'vite' && args[0] === 'build') {
    isBuild = true
  } else if (PYTHON_BINS.has(base) && args.includes('-m') && args.includes('pytest')) {
    isTest = true
    testEcosystem = 'python'
  }

  const isViteBuild = isBuild && (args.includes('vite') || base === 'vite')

  return { isTest, testEcosystem, isBuild, isViteBuild, label }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
}

export function checkTaskAcceptanceSatisfiability(input: {
  taskId: string
  commands: TaskContractCommand[]
  /** Declared files of this task plus all transitive dependencies. */
  closureDeclaredFiles: string[]
  techStack?: string
}): SatisfiabilityError[] {
  if (input.commands.length === 0) return []

  const errors: SatisfiabilityError[] = []
  const pushed = new Set<string>()
  const push = (code: SatisfiabilityError['code'], message: string) => {
    const key = `${code}:${message}`
    if (pushed.has(key)) return
    pushed.add(key)
    errors.push({ code, taskId: input.taskId, message })
  }

  const declaredNorm = input.closureDeclaredFiles.map(normalizePath).filter(Boolean)
  const declaredSet = new Set(declaredNorm)
  const techStackMentionsVite = /(?:^|[^a-z])vite(?:[^a-z]|$)/i.test(input.techStack || '')

  for (const cmd of input.commands) {
    const cwd = normalizePath(cmd.cwd || '.') || '.'
    const kind = classifyAcceptanceCommand(cmd)
    const prefix = cwd === '.' ? '' : `${cwd}/`

    if (cwd !== '.') {
      const hasCwdPath = declaredNorm.some(f => f.startsWith(prefix))
      if (!hasCwdPath) {
        push(
          'UNSATISFIABLE_ACCEPTANCE_COMMAND',
          `任务 #${input.taskId} 的验收命令 [${kind.label}] 指定 cwd="${cmd.cwd}"，但任务及其依赖闭包未声明该目录下任何文件`,
        )
      }
    }

    if (kind.isTest && kind.testEcosystem) {
      const candidates = declaredNorm.filter(f => cwd === '.' || f.startsWith(prefix))
      const hasMatchingTest = candidates.some(f => isTestArtifactForEcosystem(f, kind.testEcosystem!))
      if (!hasMatchingTest) {
        const sample = kind.testEcosystem === 'python' ? 'tests/test_*.py' : '*.test.ts / *.spec.tsx'
        push(
          'UNSATISFIABLE_ACCEPTANCE_COMMAND',
          `任务 #${input.taskId} 的验收命令 [${kind.label}] 需要 ${kind.testEcosystem === 'python' ? 'Python' : 'JS/TS'} 测试文件（${sample}），但任务及其依赖闭包${cwd === '.' ? '' : `在 cwd="${cmd.cwd}" 下`}未声明任何对应测试文件`,
        )
      }
    }

    if (kind.isBuild) {
      const packageJson = `${prefix}package.json`
      if (!declaredSet.has(packageJson)) {
        push(
          'UNSATISFIABLE_ACCEPTANCE_COMMAND',
          `任务 #${input.taskId} 的验收命令 [${kind.label}] 需要先声明 ${packageJson}`,
        )
      }
      if (kind.isViteBuild || techStackMentionsVite) {
        const indexHtml = `${prefix}index.html`
        if (!declaredSet.has(indexHtml)) {
          push(
            'UNSATISFIABLE_ACCEPTANCE_COMMAND',
            `任务 #${input.taskId} 的 Vite 构建验收命令 [${kind.label}] 需要声明入口文件 ${indexHtml}`,
          )
        }
      }
    }
  }

  return errors
}
