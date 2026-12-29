/**
 * Plan Compiler satisfiability checks (Phase 2.10 P0):
 * acceptance commands must be satisfiable from the task's own declared files
 * plus its dependency closure (tests declared, package.json/index.html for
 * builds, non-`.` cwd present in declared paths).
 */
import type { TaskContractCommand } from '@/lib/contracts/task-contract'

const PYTHON_TEST_EXCLUDED_RE = /(?:^|\/)(?:conftest|__init__)\.py$/i
const PYTHON_TEST_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$|(?:^|\/)(?:tests?|__tests__)\/.*\.py$/i
const JS_TEST_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:tests?|__tests__)\/.*\.[cm]?[jt]sx?$/i
const NPM_LIKE = new Set(['npm', 'pnpm', 'yarn'])
const PYTHON_BINS = new Set(['python', 'python3', 'py'])
const NPX_BINS = new Set(['npx', 'bunx'])
const FRONTEND_CWD_HINT_RE = /(?:^|\/)(?:frontend|web|client|ui|app-web)$/i
const FRONTEND_FILE_HINT_RE = /(?:^|\/)vite\.config\.[cm]?[jt]s$|\.(?:tsx|jsx|vue|svelte|html)$/i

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
  isMonorepoOrchestrator?: boolean
  /** Optional subdirectory specified via `npm --prefix <dir>` / `-C <dir>`. */
  prefixDir?: string
  label: string
}

function commandBaseName(command: string): string {
  return command.replace(/\\/g, '/').split('/').pop()?.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() || ''
}

function isPythonTestPath(normalized: string): boolean {
  if (PYTHON_TEST_EXCLUDED_RE.test(normalized)) return false
  return PYTHON_TEST_RE.test(normalized)
}

export function isTestArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return isPythonTestPath(normalized) || JS_TEST_RE.test(normalized)
}

export function isTestArtifactForEcosystem(filePath: string, ecosystem: TestEcosystem): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return ecosystem === 'python' ? isPythonTestPath(normalized) : JS_TEST_RE.test(normalized)
}

function stripNpmLeadingOptions(rawArgs: string[]): { positional: string[]; prefixDir?: string } {
  const positional: string[] = []
  let prefixDir: string | undefined
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = String(rawArgs[i])
    const lower = arg.toLowerCase()
    if (positional.length === 0 && (lower === '--prefix' || lower === '-c' || lower === '--dir')) {
      if (i + 1 < rawArgs.length) {
        prefixDir = String(rawArgs[++i])
      }
      continue
    }
    if (positional.length === 0 && lower.startsWith('--prefix=')) {
      prefixDir = arg.slice('--prefix='.length)
      continue
    }
    if (positional.length === 0 && lower.startsWith('-')) {
      continue
    }
    positional.push(lower)
  }
  return { positional, prefixDir }
}

export function classifyAcceptanceCommand(cmd: TaskContractCommand): AcceptanceCommandKind {
  const base = commandBaseName(cmd.command)
  const rawArgs = cmd.args.map(a => String(a))
  const args = rawArgs.map(a => a.toLowerCase())
  const label = [cmd.command, ...rawArgs].join(' ').trim()

  let isTest = false
  let testEcosystem: TestEcosystem | undefined
  let isBuild = false
  let isMonorepoOrchestrator = false
  let prefixDir: string | undefined

  if (base === 'pytest') {
    isTest = true
    testEcosystem = 'python'
  } else if (base === 'vitest' || base === 'jest') {
    isTest = true
    testEcosystem = 'js'
  } else if (base === 'turbo' || base === 'nx') {
    isMonorepoOrchestrator = true
    const nonFlagArgs = args.filter(a => !a.startsWith('-'))
    const targetTokens = new Set(nonFlagArgs)
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-t' || args[i] === '--target' || args[i] === '--targets') && i + 1 < args.length) {
        for (const t of args[i + 1].split(',')) targetTokens.add(t.trim())
      } else if (args[i].startsWith('--target=') || args[i].startsWith('--targets=')) {
        for (const t of args[i].split('=')[1].split(',')) targetTokens.add(t.trim())
      }
    }
    if (targetTokens.has('test') || [...targetTokens].some(t => /^test(?::|$)/.test(t))) {
      isTest = true
      testEcosystem = 'js'
    }
    if (targetTokens.has('build')) {
      isBuild = true
    }
  } else if (NPM_LIKE.has(base)) {
    const parsed = stripNpmLeadingOptions(rawArgs)
    const pos = parsed.positional
    prefixDir = parsed.prefixDir
    if (
      pos[0] === 'test'
      || pos[0] === 't'
      || (pos[0] === 'run' && !!pos[1] && /^test(?::|$)/.test(pos[1]))
      || pos.includes('vitest')
      || pos.includes('jest')
    ) {
      isTest = true
      testEcosystem = 'js'
    }
    if ((pos[0] === 'run' && pos[1] === 'build') || pos[0] === 'build') {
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
  } else if (base === 'uv' && args[0] === 'run' && args.includes('pytest')) {
    isTest = true
    testEcosystem = 'python'
  }

  const isViteBuild = isBuild && (args.includes('vite') || base === 'vite')

  return {
    isTest,
    testEcosystem,
    isBuild,
    isViteBuild,
    ...(isMonorepoOrchestrator ? { isMonorepoOrchestrator: true } : {}),
    ...(prefixDir ? { prefixDir } : {}),
    label,
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
}

export function checkTaskAcceptanceSatisfiability(input: {
  taskId: string
  commands: TaskContractCommand[]
  /** Declared files of this task plus all transitive dependencies. */
  closureDeclaredFiles: string[]
  /** Pre-existing relative file paths already present in the workspace (brownfield repos). */
  existingFiles?: readonly string[]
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
  const existingNorm = (input.existingFiles ?? []).map(normalizePath).filter(Boolean)
  const availableSet = new Set([...declaredNorm, ...existingNorm])
  const availableNorm = [...availableSet]
  const techStackMentionsVite = /(?:^|[^a-z])vite(?:[^a-z]|$)/i.test(input.techStack || '')

  for (const cmd of input.commands) {
    const rawCwd = normalizePath(cmd.cwd || '.') || '.'
    const kind = classifyAcceptanceCommand(cmd)
    const normalizedPrefixDir = kind.prefixDir ? normalizePath(kind.prefixDir) : ''
    const cwd = normalizedPrefixDir && normalizedPrefixDir !== '.'
      ? (rawCwd === '.' ? normalizedPrefixDir : `${rawCwd}/${normalizedPrefixDir}`)
      : rawCwd
    const prefix = cwd === '.' ? '' : `${cwd}/`

    if (cwd !== '.') {
      const hasCwdPath = availableNorm.some(f => f.startsWith(prefix))
      if (!hasCwdPath) {
        push(
          'UNSATISFIABLE_ACCEPTANCE_COMMAND',
          `任务 #${input.taskId} 的验收命令 [${kind.label}] 指定 cwd="${cmd.cwd || normalizedPrefixDir}"，但工作区与任务依赖闭包均不存在该目录下的任何文件`,
        )
      }
    }

    if (kind.isTest && kind.testEcosystem) {
      const candidates = availableNorm.filter(f => cwd === '.' || f.startsWith(prefix))
      const hasMatchingTest = candidates.some(f => isTestArtifactForEcosystem(f, kind.testEcosystem!))
      if (!hasMatchingTest) {
        const sample = kind.testEcosystem === 'python' ? 'tests/test_*.py' : '*.test.ts / *.spec.tsx'
        push(
          'UNSATISFIABLE_ACCEPTANCE_COMMAND',
          `任务 #${input.taskId} 的验收命令 [${kind.label}] 需要 ${kind.testEcosystem === 'python' ? 'Python' : 'JS/TS'} 测试文件（${sample}），但工作区与任务依赖闭包${cwd === '.' ? '' : `在 cwd="${cwd}" 下`}均未找到对应测试文件`,
        )
      }
    }

    if (kind.isBuild) {
      const packageJson = `${prefix}package.json`
      if (!availableSet.has(packageJson)) {
        push(
          'UNSATISFIABLE_ACCEPTANCE_COMMAND',
          `任务 #${input.taskId} 的验收命令 [${kind.label}] 需要 ${packageJson}（工作区未存在且任务依赖闭包未声明）`,
        )
      }
      // Scope Vite `index.html` requirement to actual Vite / frontend directories so
      // a full-stack TS project's `backend` `npm run build` or a monorepo root
      // orchestrator (`turbo`/`nx` / root `pnpm build` when Vite lives in a nested pkg)
      // is never forced to declare an unnecessary `index.html`.
      const hasRootViteConfig = availableNorm.some(f => /^vite\.config\.[cm]?[jt]s$/i.test(f))
      const hasNestedIndexHtml = availableNorm.some(f => f.includes('/index.html'))
      const isRootMonorepoBuild = cwd === '.' && (kind.isMonorepoOrchestrator || (!hasRootViteConfig && hasNestedIndexHtml))
      const cwdFiles = availableNorm.filter(f => cwd === '.' ? !f.includes('/') || FRONTEND_FILE_HINT_RE.test(f) : f.startsWith(prefix))
      const cwdLooksFrontendOrVite = !isRootMonorepoBuild && (
        FRONTEND_CWD_HINT_RE.test(cwd)
        || cwdFiles.some(f => FRONTEND_FILE_HINT_RE.test(f))
      )
      if (kind.isViteBuild || (techStackMentionsVite && cwdLooksFrontendOrVite)) {
        const indexHtml = `${prefix}index.html`
        if (!availableSet.has(indexHtml)) {
          push(
            'UNSATISFIABLE_ACCEPTANCE_COMMAND',
            `任务 #${input.taskId} 的 Vite 构建验收命令 [${kind.label}] 需要入口文件 ${indexHtml}（工作区未存在且任务依赖闭包未声明）`,
          )
        }
      }
    }
  }

  return errors
}
