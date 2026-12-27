import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'
import { isSensitivePath } from './sensitive-paths'

const SHADOW_GIT_REL = '.agenthub/shadow-git'

/** 不在内容证据里展开的目录型敏感前缀：避免 hash 整个 node_modules/.next/.git */
const IGNORED_EVIDENCE_SKIP_PREFIXES = [
  'node_modules/',
  '.next/',
  '.git/',
  '.agenthub/',
]

/** Git 输出统一成正斜杠相对路径（证据 Map 的 key 与比较口径） */
function normalizeGitPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

// ── 内部函数 ──

function getShadowDir(projectRoot: string, sessionId: string): string {
  return path.join(projectRoot, SHADOW_GIT_REL, sessionId)
}

/**
 * Build git --git-dir / --work-tree args for shadow git commands.
 * 路径作为独立参数传递（execFileSync 无 shell），天然兼容空格、中文与
 * shell 元字符（含双引号的注入串只会成为 git 的字面量参数），
 * 不存在模板串拼接的命令注入面。
 */
function gitArgs(shadowDir: string, workDir: string, ...rest: string[]): string[] {
  return ['-c', 'core.quotepath=false', '--git-dir', shadowDir, '--work-tree', workDir, ...rest]
}

/** 同步执行 git（无 shell、清洗宿主 env、Windows 隐藏窗口），非零退出抛错由调用方处理。 */
function gitSync(args: string[], timeoutMs: number, ignoreOutput = false): string {
  const env = buildSanitizedChildEnv()
  if (ignoreOutput) {
    execFileSync('git', args, { stdio: 'ignore', timeout: timeoutMs, windowsHide: true, env })
    return ''
  }
  return execFileSync('git', args, { encoding: 'utf-8', timeout: timeoutMs, windowsHide: true, env })
}

function hasValidShadowHead(shadowDir: string): boolean {
  const headPath = path.join(shadowDir, 'HEAD')
  if (!fs.existsSync(headPath)) return false
  let headContent: string
  try {
    headContent = fs.readFileSync(headPath, 'utf-8').trim()
  } catch {
    // Pure mock environments stub existsSync without a real file on disk.
    return true
  }
  if (!headContent) return false
  if (/^[0-9a-f]{40,64}$/i.test(headContent)) return true
  const refMatch = /^ref:\s+(.+)$/i.exec(headContent)
  if (!refMatch) return false
  const refRel = refMatch[1].trim()
  if (fs.existsSync(path.join(shadowDir, ...refRel.split('/')))) return true
  const packedPath = path.join(shadowDir, 'packed-refs')
  if (fs.existsSync(packedPath)) {
    try {
      if (fs.readFileSync(packedPath, 'utf-8').includes(refRel)) return true
    } catch { /* fall through */ }
  }
  return false
}

/**
 * 确保影子 git 仓库已初始化。
 * 幂等:第二次调用直接返回；若上次 init 后初始 commit 失败（HEAD 指向尚不存在的 ref），重新补齐提交而非永久中毒。
 */
function ensureShadowInit(shadowDir: string, workDir: string): void {
  ensureAgenthubGitignore(workDir)

  if (hasValidShadowHead(shadowDir)) return

  fs.mkdirSync(shadowDir, { recursive: true })
  if (!fs.existsSync(path.join(shadowDir, 'HEAD'))) {
    gitSync(['init', '--bare', shadowDir], 10_000, true)
  }

  // 排除影子 git 自身目录,避免 ls-files --others 误报。
  // info/exclude 是每个仓库的本地 ignore,不影响 workDir 自身的 .gitignore。
  const excludeFile = path.join(shadowDir, 'info', 'exclude')
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true })
  fs.writeFileSync(excludeFile, '.agenthub/\n', { encoding: 'utf-8' })

  const emptyHooksDir = path.join(shadowDir, 'empty-hooks')
  fs.mkdirSync(emptyHooksDir, { recursive: true })

  gitSync(gitArgs(shadowDir, workDir, 'add', '-A'), 30_000, true)
  gitSync(
    [
      '-c', 'user.name=AgentHub',
      '-c', 'user.email=agenthub@local',
      '-c', 'commit.gpgsign=false',
      '-c', `core.hooksPath=${emptyHooksDir}`,
      ...gitArgs(shadowDir, workDir, 'commit', '-m', 'shadow init', '--allow-empty'),
    ],
    10_000,
    true,
  )
}

/**
 * ❌-3 修复:在 projectRoot/.agenthub/ 下写一个自排除 .gitignore。
 * 如果 projectRoot 是 git 仓库,用户 git status 不会显示 .agenthub/。
 * 内容 '*\n' 排除该目录下所有内容(整个 shadow-git 目录树)。
 *
 * 幂等:已存在内容相同则不写;已存在内容不同则覆盖(防外部脏写)。
 * 失败时静默忽略(写入 .gitignore 是 nice-to-have,不阻塞主流程)。
 */
function ensureAgenthubGitignore(workDir: string): void {
  try {
    const agenthubDir = path.join(workDir, '.agenthub')
    const gitignorePath = path.join(agenthubDir, '.gitignore')
    const expectedContent = '*\n'

    if (fs.existsSync(gitignorePath)) {
      const existing = fs.readFileSync(gitignorePath, 'utf-8')
      if (existing === expectedContent) return
    }

    fs.mkdirSync(agenthubDir, { recursive: true })
    fs.writeFileSync(gitignorePath, expectedContent, { encoding: 'utf-8' })
  } catch {
    // 写 .gitignore 失败不影响 shadow git 主功能
  }
}

// ── 公开 API ──

export class ShadowGitUnavailableError extends Error {
  constructor(public readonly reason: string) {
    super(`影子 git 不可用：${reason}`)
    this.name = 'ShadowGitUnavailableError'
  }
}

/** 路径 → 内容指纹（sha256；删除/不存在为 null）。 */
export type GitEvidence = Map<string, string | null>

export type ShadowGitSnapshotResult =
  | { ok: true; files: Set<string>; evidence: GitEvidence }
  | { ok: false; reason: string }

export type ShadowGitChangedResult =
  | { ok: true; files: string[] }
  | { ok: false; reason: string }

/**
 * 读取单文件内容指纹。
 *
 * - 不存在 → null（删除也是变化，由 before/after 对比表达）；
 * - 非普通文件 → null；
 * - 权限/IO 错误 → 抛出，外层转为 unavailable，不能降级成“无变化”。
 */
function hashFileEvidence(projectRoot: string, relPath: string): string | null {
  const fullPath = path.resolve(projectRoot, relPath)
  let stat: fs.Stats
  try {
    stat = fs.statSync(fullPath)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  if (!stat.isFile()) return null
  return createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex')
}

/**
 * 获取 workDir 当前"脏文件"集合 + 内容证据（三态详细版）。
 *
 * 审计路径必须用本函数：失败返回 `{ok:false, reason}`，绝不把 git 失败
 * 伪装成"空 diff"（后者会被误判为任务没有改动，从而放行假成功）。
 *
 * `files` 保持旧语义（tracked dirty + untracked），供旧调用方兼容；
 * `evidence` 额外覆盖被 .gitignore 忽略的敏感文件（至少 .env*），
 * 并记录每个路径的内容 hash，供批次开始/结束做内容级差异。
 */
export function getGitSnapshotDetailed(projectRoot: string, sessionId: string): ShadowGitSnapshotResult {
  try {
    const shadowDir = getShadowDir(projectRoot, sessionId)
    ensureShadowInit(shadowDir, projectRoot)

    const modified = gitSync(gitArgs(shadowDir, projectRoot, 'diff', '--name-only', 'HEAD'), 10_000)
      .trim().split('\n').filter(Boolean).map(normalizeGitPath)

    const untracked = gitSync(gitArgs(shadowDir, projectRoot, 'ls-files', '--others', '--exclude-standard'), 10_000)
      .trim().split('\n').filter(Boolean).map(normalizeGitPath)

    // .env 等被忽略文件不会出现在 diff/untracked；单独枚举 ignored 中的敏感文件。
    // 目录型敏感前缀不展开，避免 hash 整个 node_modules/.next/.git。
    const ignoredSensitiveDirs = gitSync(
      // --directory 把整个被忽略目录折叠成一项（如 node_modules/），避免枚举数万文件；
      // .env 仍是文件项，可被下面的敏感过滤保留。
      gitArgs(shadowDir, projectRoot, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory'),
      10_000,
    )
      .trim().split('\n').filter(Boolean)
      .map(normalizeGitPath)
      .filter(p => isSensitivePath(p) && !IGNORED_EVIDENCE_SKIP_PREFIXES.some(prefix => p.startsWith(prefix)))

    // 被忽略目录（如 secrets/）会被 --directory 折叠，目录内的 .env 不会出现在上一行；
    // 用 pathspec glob 单独抓 .env*，避免全量枚举数万 ignored 文件。
    const ignoredEnvFiles = gitSync(
      gitArgs(
        shadowDir, projectRoot, 'ls-files', '--others', '--ignored', '--exclude-standard', '--',
        ':(glob)**/.env', ':(glob)**/.env.*',
      ),
      10_000,
    )
      .trim().split('\n').filter(Boolean)
      .map(normalizeGitPath)

    const files = new Set([...modified, ...untracked])
    const evidence: GitEvidence = new Map()
    for (const relPath of new Set([...files, ...ignoredSensitiveDirs, ...ignoredEnvFiles])) {
      evidence.set(relPath, hashFileEvidence(projectRoot, relPath))
    }

    return { ok: true, files, evidence }
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 兼容入口：失败时抛 ShadowGitUnavailableError，不再返回空集合。
 * 新代码/审计路径请直接用 getGitSnapshotDetailed。
 */
export function getGitSnapshot(projectRoot: string, sessionId: string): Set<string> {
  const result = getGitSnapshotDetailed(projectRoot, sessionId)
  if (!result.ok) throw new ShadowGitUnavailableError(result.reason)
  return result.files
}

/**
 * 获取自 `before` 以来的变化（三态详细版）。
 *
 * - `before` 为 Set：兼容旧路径差集语义（只看新出现的脏路径）；
 * - `before` 为 GitEvidence：内容级比较，覆盖“批次前已脏、批次中再次修改”、
 *   删除、以及被忽略 .env 的变化。审计路径必须传 evidence。
 */
export function getChangedFilesDetailed(
  projectRoot: string,
  sessionId: string,
  before: Set<string> | GitEvidence,
): ShadowGitChangedResult {
  const snapshot = getGitSnapshotDetailed(projectRoot, sessionId)
  if (!snapshot.ok) return snapshot

  if (before instanceof Map) {
    const changed: string[] = []
    for (const relPath of new Set([...before.keys(), ...snapshot.evidence.keys()])) {
      const inBefore = before.has(relPath)
      const inAfter = snapshot.evidence.has(relPath)
      // 关键：key 是否存在也要比较。before 不存在（clean 路径）→ after 以 null
      // 出现表示删除；before 有 hash → after 不存在表示回退/删除。不能把
      // “不存在”和“存在但内容为 null”都折叠成 null。
      if (inBefore !== inAfter || (inBefore && before.get(relPath) !== snapshot.evidence.get(relPath))) {
        changed.push(relPath)
      }
    }
    return { ok: true, files: changed.sort() }
  }

  return { ok: true, files: [...snapshot.files].filter(f => !before.has(f)) }
}

/**
 * @deprecated 生产审计已改用 getChangedFilesDetailed；保留给旧测试/兼容层。
 * 见 docs/design/legacy-inventory.md。
 */
export function getChangedFiles(
  projectRoot: string,
  sessionId: string,
  before: Set<string> | GitEvidence,
): string[] {
  const result = getChangedFilesDetailed(projectRoot, sessionId, before)
  if (!result.ok) throw new ShadowGitUnavailableError(result.reason)
  return result.files
}

/**
 * 清理某 session 的影子 git 元数据。幂等。
 */
export function cleanupShadowGit(projectRoot: string, sessionId: string): void {
  const shadowDir = getShadowDir(projectRoot, sessionId)
  if (fs.existsSync(shadowDir)) {
    fs.rmSync(shadowDir, { recursive: true, force: true })
  }
}

/**
 * 清扫 projectRoot 下无对应 session 的孤儿影子 git 目录（roadmap §2.3）。
 *
 * 覆盖面（诚实口径，与启动扫描 distinct projectDir 的机制一致）：只清
 * "session id 已失联（不在 validSessionIds）且该 projectDir 仍被 ≥1 个
 * 存活 session 引用"的孤儿——典型成因：DELETE 时 cleanupShadowGit 失败
 * （warn 后继续删 session）。清不了的（session 还活着但目录位置漂移，
 * PUT 改走 projectDir / projectDir 被清空后旧目录）：id 命中 validIds 被
 * 跳过，或旧 projectDir 不进 distinct 列表——需 DELETE/PUT 侧按旧
 * projectDir 主动清，见 PROGRESS 待办。
 *
 * validSessionIds 由调用方提供（全库 Session id 集合）——本模块保持纯 FS、
 * 无 DB 依赖。best-effort：单目录删除失败（占用/权限）不阻塞其余。
 */
export function cleanupOrphanShadowGits(projectRoot: string, validSessionIds: Set<string>): string[] {
  const rootDir = path.join(projectRoot, SHADOW_GIT_REL)
  if (!fs.existsSync(rootDir)) return []
  // 安全收口（对齐 list-dir.ts 的 junction 先例，这里是删除原语、危害更重）：
  // rootDir 本身若是符号链接/junction，readdirSync 会跟进目标——扫描+删除将
  // 作用于任意位置。lstat 不跟进链接，识别后整目录跳过。
  if (fs.lstatSync(rootDir).isSymbolicLink()) return []
  const removed: string[] = []
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (validSessionIds.has(entry.name)) continue
    try {
      fs.rmSync(path.join(rootDir, entry.name), { recursive: true, force: true })
      removed.push(entry.name)
    } catch {
      // 单目录失败跳过，不阻塞其余清理
    }
  }
  return removed
}
