import { spawn, type ChildProcess } from 'child_process'
import { mkdirSync, existsSync, writeFileSync, unlinkSync, rmSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import type { StreamChunk } from './types'
import { assertSpawnSafe } from './arg-safety'
import { isSessionCancelled, SessionCancelledError } from '@/lib/cancellation'

interface ProcessEntry {
  process: ChildProcess
  sessionId: string | null
  stdin: NodeJS.WritableStream
  lastActive: number
  alive: boolean
  state: 'idle' | 'working'
  mcpConfigFile: string | null
  mcpConfig: string | null  // Original mcpConfig JSON string for process rebuild
  // OpenCode 生成的会话级资源：进程退出/会话取消时清理，避免权限文件跨会话残留。
  managedAgentFile: string | null
  managedConfigDir: string | null
  // exit 发生在 send 仍持锁时，managed 资源先保留给内部 retry / 本次 send 收尾；
  // send 正常完成后由 killEntryIfCurrent 补做最终删除。
  managedCleanupPending: boolean

  workDir: string
  permissionMode: string
  pendingPermissions: Map<string, PendingPermission>
  // readRound 的 Promise.race 等待集合：进程级生命周期，跨 send 调用复用（持久 CLI 进程）。
  // 不能和 pendingPermissions Map 合并 —— 那个按 requestId 查回调，这个按 promise 实例 race。
  permissionWaiters: Set<Promise<{ behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown> }>>
  // entry 互斥锁:保护 stdin.write + readRound 这段临界区。同 effectiveKey 多 send 必须 FIFO 串行。
  // 释放采用 lock handoff(baton passing):release 时直接把锁交给队首 waiter,期间 busy 不翻 false,
  // 保证 FIFO 严格性 —— 新来的 acquireLock 在队列非空期间永远看到 busy=true 而排队。
  busy: boolean
  busyWaiters: Array<() => void>
  // 幂等清理标志:cleanupEntry 第一行守卫,多次调用安全。
  // 三处调用方(killEntryIfCurrent、gracefulKillEntry Phase 2、gracefulShutdown Phase 2)
  // 都可能在不同时机调到同一 entry 的清理,标志保证非进程资源(映射、Set、临时文件)只清一次。
  cleanedUp: boolean
  format: 'claude' | 'ndjson'  // stdout 协议格式
  stderrBuffer: string         // 累积 stderr 输出，用于错误诊断
  /** @deprecated 生产从未设为 true；仅测试覆盖 no-stdin 分支。删除需同步配置指纹。 */
  promptAsArg: boolean
  ownerSessionId: string | null // chat session 归属（delete/stop 按此取消进程）
  cancelled: boolean            // 已被会话取消：禁止重试/重建，只允许终止
  // P2-08: 父进程已退出但 taskkill /T 未确认进程树退出。entry 必须保留到后续
  // 确认成功；父进程 exit 或重复取消都不能把它当作“已确认退出”。
  terminationUnconfirmed: boolean
  // P2-08 Round 6: 同一 entry 的终止确认共享在途 Promise。第一次 taskkill 尚未
  // 回执时，第二次 stop/DELETE 必须等同一结果，不能走死父分支提前报成功。
  terminationInFlight?: Promise<boolean>
  // 权限缓存：同会话内已批准/拒绝的操作自动放行/拒绝，避免重复审批
  // key: "toolName:JSON.stringify(toolInput)", value: true=allow, false=deny
  // 上限 100 条，超过时删除最早的条目
  permissionCache?: Map<string, boolean>
  // ── External ACP entries ──────────────────────────────────────────────
  // ACP adapters own their process protocol (JSON-RPC) and read stdout
  // themselves. The registry only tracks ownership, stop, permission routing
  // and idle cleanup so stop/delete do not need a second process list.
  external?: boolean
  cancelHandler?: () => void | Promise<void>
  cancelHandlerInvoked?: boolean
  permissionHandler?: (requestId: string, result: PendingPermissionResult) => boolean
  externalPermissionIds?: Set<string>
}

interface PendingPermissionResult {
  behavior: 'allow' | 'deny'
  updatedInput?: Record<string, unknown>
  message?: string
}

interface ExternalEntryHandlers {
  cancel?: () => void | Promise<void>
  permission?: (requestId: string, result: PendingPermissionResult) => boolean
}

interface PendingPermission {
  requestId: string
  toolName: string
  toolInput: Record<string, unknown>
  resolve: (response: { behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; message?: string }) => void
}

interface SpawnConfig {
  workDir: string
  sessionId?: string | null
  permissionMode?: string
  mcpConfig?: string
  apiKey?: string
  baseUrl?: string
  model?: string
  // chat session 归属（delete/stop 按此取消进程；与 CLI sessionId 区分）
  chatSessionId?: string
  // 支持 OpenCode 等其他 CLI
  command?: string              // 默认 'claude'，OpenCode 用 'opencode'
  args?: string[]               // 完整 CLI 参数，覆盖默认的 claude 参数
  format?: 'claude' | 'ndjson'  // stdout 协议格式，默认 'claude'
  env?: Record<string, string>  // 额外环境变量，合并到 spawn env
  // ISSUE-027：继承 env 清洗（claude 路径专用）——CLI v2.1.270 -p 模式无视 env 的
  // ANTHROPIC_BASE_URL，继承的 provider/会话 env 只剩双头鉴权混乱风险，剥除后按受管配置重建
  envScrub?: { prefixes: string[]; exact: string[] }
  // 工具可用性（Claude: --tools；OpenCode: agent frontmatter tools/permission）
  allowedTools?: string[]       // 可用工具列表（非审批白名单）
  disallowedTools?: string[]    // 显式禁用工具（Claude: --disallowedTools）
  // Claude v2.1.270：--restricted 会忽略 CLAUDE_CONFIG_DIR 的 provider 配置，
  // 必须用 --settings 显式投递受管 settings.json；其他平台忽略此字段。
  settingsPath?: string
  // OpenCode 模式：prompt 已作为 CLI 位置参数，不要写 stdin
  promptAsArg?: boolean
  // 禁用 shell 模式（用于 OpenCode 等需要传递多行 prompt 的场景）
  shell?: boolean
  // OpenCode 会话级生成资源（进程退出/取消时由 cleanupEntry 清理）
  managedAgentFile?: string
  managedConfigDir?: string
}

export type { SpawnConfig }

const MAX_PROCESSES = 10
const IDLE_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes
const MAX_SEND_RETRIES = 3
// 3 minutes — LLM thinking 阶段无 stdout，外层 15min 兜底。
// 隐含契约：等待用户审批权限弹窗的时间也计入无数据时长，即用户最多有 3min 考虑时间
export const NO_DATA_TIMEOUT_MS = 3 * 60 * 1000
const BASE_RETRY_DELAY_MS = 1000 // 1s base for exponential backoff
const LOCK_WAIT_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes — 等锁超时，和"用户能接受等多久"对齐
const MAX_DIE_WHILE_WAITING = 5       // EntryDiedWhileWaitingError 连续触发上限，防止底层 bug 死循环

// Error classes for lock wait failures
class EntryBusyTimeoutError extends Error {
  constructor(key: string, waitedMs: number) {
    super(`Entry busy for key=${key} after waiting ${waitedMs}ms`)
    this.name = 'EntryBusyTimeoutError'
  }
}
class EntryDiedWhileWaitingError extends Error {
  constructor(key: string) {
    super(`Entry died while waiting for lock: key=${key}`)
    this.name = 'EntryDiedWhileWaitingError'
  }
}

// Error classification: permanent errors should not be retried
// ISSUE-027 增补（评审 #4 取舍，此注释随代码生效）：后 5 项把 09-27 实测的认证/模型授权
// 死相文本纳入快速失败——auth/授权错误绝大多数是配置错误，重试 3×3min 只是陪跑；
// 代价：上游瞬时 401 抖动（网关闪断）从「重试后成功」变成「立即死」。若线上出现
// 瞬时 401 误杀，收紧为仅 'api key format is incorrect' + 'unpurchased' 两个高置信签名。
const PERMANENT_ERROR_PATTERNS = [
  'api_key_invalid',
  'invalid_api_key',
  'authentication_error',
  'authentication error',
  'permission_denied',
  'permission denied',
  'model_not_found',
  'model not found',
  'invalid_prompt',
  // ── ISSUE-027 增补（09-27/09-28 实测死相文本，逐条见 tests/claude-code-env.test.ts）──
  'failed to authenticate',
  'api key format is incorrect',
  'invalid api-key',
  'unpurchased',
  'issue with the selected model',
]

export function isPermanentError(error: string): boolean {
  const lower = error.toLowerCase()
  return PERMANENT_ERROR_PATTERNS.some(p => lower.includes(p.toLowerCase()))
}

/**
 * spawn env 组合（ISSUE-027 抽出为纯函数）：
 * 继承 env（可选 envScrub 清洗）→ providerEnv（config 派生）→ config.env → 固定编码项。
 * ⚠️ providerEnv 的 ANTHROPIC_API_KEY/BASE_URL 对 claude -p 路由**无效**（CLI v2.1.270 无视 env
 * BASE_URL；2026-10-20 探针进一步确认 provider 需 --settings 显式投递，CLAUDE_CONFIG_DIR 负责
 * transcript/插件隔离，见 docs/design/permission-cli-probe-2026-10-20.md）——保留它只为
 * opencode 旧路径与 x-api-key 冗余头，不得再把它当 claude 路径的有效通道。
 */
export function composeSpawnEnv(
  inheritedEnv: Record<string, string | undefined>,
  config: Pick<SpawnConfig, 'envScrub' | 'env'>,
  providerEnv: Record<string, string>,
): Record<string, string | undefined> {
  const scrub = config.envScrub
  const inherited = scrub
    ? Object.fromEntries(
        Object.entries(inheritedEnv).filter(([k]) => {
          // Windows env 查找大小写不敏感——小写变体（anthropic_auth_token）同样要剥除（攻击者审查 🟢）
          const upper = k.toUpperCase()
          return !scrub.exact.some(e => e.toUpperCase() === upper) && !scrub.prefixes.some(p => upper.startsWith(p.toUpperCase()))
        }),
      )
    : inheritedEnv
  return {
    ...inherited,
    ...providerEnv,
    ...(config.env || {}),
    PYTHONIOENCODING: 'utf-8',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
  }
}

export function getRetryDelay(attempt: number): number {
  return Math.min(BASE_RETRY_DELAY_MS * Math.pow(2, attempt), 16000)
}

/** --resume 落空形态（受管配置目录随配置迁移 / CLI 会话过期）→ 丢 sessionId 以全新会话重试 */
export function isSessionNotFoundError(error: string): boolean {
  const lower = error.toLowerCase()
  return lower.includes('no conversation found') || lower.includes('session not found')
}

function buildToolsHash(tools?: string[]): string {
  if (!tools || tools.length === 0) return ''
  const sorted = [...tools].sort().join(',')
  let hash = 0
  for (let i = 0; i < sorted.length; i++) {
    hash = ((hash << 5) - hash + sorted.charCodeAt(i)) | 0
  }
  return ':' + Math.abs(hash).toString(36)
}

/**
 * 配置指纹:把所有影响 spawn 行为的字段折成一个 hash,进 effectiveKey。
 * 配置变化(换 apiKey/model/baseUrl 等)→ 自动起新进程,旧 entry 被新 effectiveKey 跳过,
 * 解决 review #13:apiKey/model 改了 10 分钟内不生效。
 *
 * 进指纹的字段:permissionMode / mcpConfig / apiKey / baseUrl / model / command / args /
 *               format / promptAsArg / disallowedTools
 * 不进指纹:workDir(已在 key 里)、sessionId(运行时动态)、allowedTools(单独 buildToolsHash 处理)、
 *           env(开放容器,用户可能传 TIMESTAMP 之类动态值,进指纹会破坏进程复用)
 *
 * 安全说明:apiKey 进 hash,但 hash 是单向的(SHA-256 截断 16 字符)、只存内存 Map 键、
 * 不持久化、不日志输出。无密钥泄露风险。
 * 同一 apiKey 多次会话产生同一 hash,在单用户本地工具的威胁模型下无问题;
 * 若未来转多用户/多租户,此字段需重新评估。
 */
function buildConfigHash(config?: SpawnConfig): string {
  if (!config) return ''

  // model 字段先 strip 括号后缀(如 [1m]),否则 claude-sonnet-4-6 和 claude-sonnet-4-6[1m]
  // 会产生不同 hash 但 spawn 出来的进程行为相同。
  const normalizedModel = (config.model || '').replace(/\[.*?\]/g, '')

  // disallowedTools 排序后 join,顺序变化不应触发新 entry
  const sortedDisallowed = config.disallowedTools ? [...config.disallowedTools].sort().join(',') : ''
  // 不进指纹的字段：env/envScrub（ISSUE-027）——env.CLAUDE_CONFIG_DIR 与 envScrub 均由
  // hash 白名单内字段（apiKey/baseUrl/model）纯派生，派生结果随指纹字段同步变化，无错配窗口

  const fingerprint = JSON.stringify({
    permissionMode: config.permissionMode ?? '',
    mcpConfig: config.mcpConfig ?? '',
    apiKey: config.apiKey ?? '',
    baseUrl: config.baseUrl ?? '',
    model: normalizedModel,
    command: config.command ?? '',
    args: config.args ?? [],
    format: config.format ?? '',
    promptAsArg: config.promptAsArg ?? false,
    disallowedTools: sortedDisallowed,
    settingsPath: config.settingsPath ?? '',
  })

  // 空对象的 hash 也是固定值,所以"全 undefined"的 config 仍会产生一个 hash
  // 检查:如果所有字段都是默认值,fingerprint 是 {"permissionMode":"","mcpConfig":"",...}
  // 用一个常量比较来判断是否"无指纹相关字段",避免给每个无配置 entry 都加一个相同的尾巴
  const EMPTY_FINGERPRINT = JSON.stringify({
    permissionMode: '', mcpConfig: '', apiKey: '', baseUrl: '', model: '',
    command: '', args: [], format: '', promptAsArg: false, disallowedTools: '', settingsPath: '',
  })
  if (fingerprint === EMPTY_FINGERPRINT) return ''

  return ':' + createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)
}

// Global registry to survive Next.js module reloads
// In dev mode, Next.js reloads modules on every request, which would
// clear the registry and lose process references. Using globalThis ensures
// the registry persists across module reloads.
declare global {
  var __processRegistry: Map<string, ProcessEntry> | undefined
  var __processRegistryCleanupTimer: ReturnType<typeof setInterval> | undefined
  var __processRegistryShutdownRegistered: boolean | undefined
}

class ProcessRegistry {
  private registry: Map<string, ProcessEntry>
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private requestIdToKey = new Map<string, string>()

  constructor() {
    // Use global registry if it exists, otherwise create new one
    if (!globalThis.__processRegistry) {
      globalThis.__processRegistry = new Map<string, ProcessEntry>()
    }
    this.registry = globalThis.__processRegistry

    // Only set up cleanup timer and signal handlers once
    if (!globalThis.__processRegistryCleanupTimer) {
      this.cleanupTimer = setInterval(() => this.cleanupIdle(), 60_000)
      globalThis.__processRegistryCleanupTimer = this.cleanupTimer
    }

    // Register graceful shutdown handlers (once across all module reloads)
    if (!globalThis.__processRegistryShutdownRegistered) {
      globalThis.__processRegistryShutdownRegistered = true
      const shutdown = () => { this.gracefulShutdown() }
      process.on('SIGTERM', shutdown)
      process.on('SIGINT', shutdown)
      process.on('beforeExit', shutdown)
    }
  }

  private toEffectiveKey(key: string, config?: SpawnConfig): string {
    const toolsHash = buildToolsHash(config?.allowedTools)
    const configHash = buildConfigHash(config)
    const suffix = toolsHash + configHash
    return suffix ? `${key}${suffix}` : key
  }

  getOrCreate(key: string, config: SpawnConfig): ProcessEntry {
    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      throw new SessionCancelledError(config.chatSessionId)
    }
    const effectiveKey = this.toEffectiveKey(key, config)

    const existing = this.registry.get(effectiveKey)
    // CONTRACT: alive + exitCode === null 双重检查必须保留。
    // 它防御 "exit 事件已触发但 handler 还没跑" 的窗口期：
    //   - alive 在 exit handler 内被设为 false
    //   - exitCode 由 Node 同步置位（早于 handler 派发）
    // 任何后续重构不得删除其中任何一项。
    if (existing && existing.alive && existing.process.exitCode === null) {
      existing.lastActive = Date.now()
      return existing
    }

    if (existing) {
      // 马上要用同一 config 重建进程：保留 managed 配置，避免新进程无配置启动。
      this.killEntryIfCurrent(effectiveKey, existing, { preserveManaged: true })
    }
    return this.spawnProcess(effectiveKey, config)
  }

  private spawnProcess(key: string, config: SpawnConfig): ProcessEntry {
    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      throw new SessionCancelledError(config.chatSessionId)
    }
    const command = config.command || 'claude'
    let args: string[]
    let mcpConfigFile: string | null = null

    if (config.args) {
      // OpenCode 等自定义 CLI：使用完整参数（工具/权限已由 adapter 写入 agent frontmatter；
      // OPENCODE_CONFIG / OPENCODE_PERMISSION 在 v2.0.27 实测不生效，已移除）
      args = config.args
    } else {
      // Claude Code CLI：--bare 只暴露 Bash/Edit/Read 且忽略 --tools（2026-10-20 v2.1.270 实测），
      // 已移除。用 CLAUDE_CONFIG_DIR 隔离子进程配置/transcript + --settings 显式投递 provider 配置，
      // 用 --tools 精确控制“可用工具”，与审批模式解耦。
      args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio']

      if (config.settingsPath) {
        args.push('--settings', config.settingsPath)
      }
      // 只加载受管配置目录的 user 层，忽略 workDir 的 project/local 设置与 hooks/plugins
      args.push('--setting-sources', 'user')

      if (config.mcpConfig) {
        mcpConfigFile = join(tmpdir(), `agenthub-mcp-${Date.now()}.json`)
        try {
          writeFileSync(mcpConfigFile, config.mcpConfig, { encoding: 'utf-8', mode: 0o600 })
        } catch (err) {
          try { unlinkSync(mcpConfigFile) } catch { /* best-effort */ }
          throw err
        }
        args.push('--mcp-config', mcpConfigFile)
      }

      // CLI 始终用 default 以拿到 control_request；auto 审批由 ProcessRegistry 的
      // entry.permissionMode === 'auto' 分支统一 allow（CLI 的 auto 模式在 -p/stdio 下
      // 实测不发 control_request，会报 permission stream closed）。
      args.push('--permission-mode', 'default')

      if (config.sessionId) {
        args.push('--resume', config.sessionId)
      }

      if (config.model) {
        // Strip bracket suffixes like [1m] that some providers add but APIs don't recognize
        const cleanModel = config.model.replace(/\[.*?\]/g, '')
        if (cleanModel !== config.model) {
          console.log(`[ProcessRegistry] Model name cleaned: "${config.model}" → "${cleanModel}"`)
        }
        args.push('--model', cleanModel)
      }

      // 可用性维度：--tools 精确列出 agent.tools；空列表 = 不限制（default 暴露全部内置工具）
      args.push('--tools', config.allowedTools && config.allowedTools.length > 0
        ? config.allowedTools.join(',')
        : 'default')

      // 审批维度：仅 auto 模式把可用工具加入 --allowedTools（减少 control_request 往返）；
      // default 模式不传，CLI 对每次工具调用发 control_request 由前端确认。
      if (config.permissionMode === 'auto' && config.allowedTools && config.allowedTools.length > 0) {
        args.push('--allowedTools', config.allowedTools.join(','))
      }
      if (config.disallowedTools && config.disallowedTools.length > 0) {
        args.push('--disallowedTools', config.disallowedTools.join(','))
      }
    }

    assertSpawnSafe(command, args)

    // Per-agent provider env vars (multica pattern: custom_env injection)
    const providerEnv: Record<string, string> = {}
    if (config.apiKey) providerEnv.ANTHROPIC_API_KEY = config.apiKey
    if (config.baseUrl) {
      providerEnv.ANTHROPIC_BASE_URL = config.baseUrl
    }
    // 不设 ANTHROPIC_BASE_URL 时保留系统环境变量（用户 CLI 配置）
    if (Object.keys(providerEnv).length > 0) {
      console.log(`[ProcessRegistry ${key}] inject provider env:`, Object.keys(providerEnv))
    }

    const workDir = config.workDir
    if (!existsSync(workDir)) {
      mkdirSync(workDir, { recursive: true })
    }

    let proc: ChildProcess
    try {
      proc = spawn(command, args, {
        cwd: workDir,
        // NODE_ENV 由本服务进程继承恒存在；compose 返回宽化 Record 只是静态上不含必填键
        env: composeSpawnEnv(process.env, config, providerEnv) as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: config.shell !== false,  // 默认 true，OpenCode 可设为 false
      })
    } catch (err) {
      // spawn 抛错时 entry 还没建立，mcpConfigFile 没有 cleanupEntry 接管。
      if (mcpConfigFile) {
        try { unlinkSync(mcpConfigFile) } catch { /* best-effort */ }
      }
      throw err
    }

    const entry: ProcessEntry = {
      process: proc,
      sessionId: config.sessionId || null,
      stdin: proc.stdin!,
      lastActive: Date.now(),
      alive: true,
      state: 'idle',
      mcpConfigFile,
      mcpConfig: config.mcpConfig || null,
      managedAgentFile: config.managedAgentFile || null,
      managedConfigDir: config.managedConfigDir || null,
      managedCleanupPending: false,
      workDir,
      permissionMode: config.permissionMode || 'default',
      pendingPermissions: new Map(),
      permissionWaiters: new Set(),
      busy: false,
      busyWaiters: [],
      cleanedUp: false,
      format: config.format || 'claude',
      stderrBuffer: '',
      promptAsArg: config.promptAsArg || false,
      ownerSessionId: config.chatSessionId || null,
      cancelled: false,
      terminationUnconfirmed: false,
    }

    proc.on('exit', () => {
      // 进程自然 exit 也要清理(否则 waiter 卡到 LOCK_WAIT_TIMEOUT_MS,permission Map 残留)
      // cleanupEntry 幂等,即便 killEntryIfCurrent 先调过也安全。
      // send 正在工作时退出可能是内部 retry 的前奏：保留 managed 配置，
      // 等新进程复用；最终 kill/永久失败时再清理，避免 retry 无配置启动。
      // idle 自然退出（例如空闲进程自行结束）则可以直接清理。
      const preserveManaged = !entry.cancelled && (entry.state === 'working' || entry.busy)
      this.cleanupEntry(entry, preserveManaged)
      // 取消中的 entry 由 terminateEntry 决定何时删除：父进程 exit 不等于进程树
      // 已确认退出，提前删 registry 会让第二次 stop/DELETE 丢失 unconfirmed 状态。
      if (this.registry.get(key) === entry && !entry.cancelled) {
        this.registry.delete(key)
      }
    })

    if (proc.stderr) {
      proc.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString()
        // 只保留最近 4KB，防止长时间运行进程的 stderr 无限增长
        entry.stderrBuffer = (entry.stderrBuffer + text).slice(-4096)
        console.error(`[ProcessRegistry ${key}] stderr:`, text)
      })
    }

    // 诊断：记录进程生命周期
    console.log(`[ProcessRegistry ${key}] Process spawned, pid=${proc.pid}`)
    proc.on('exit', (code, signal) => {
      console.log(`[ProcessRegistry ${key}] Process exited, code=${code}, signal=${signal}, stderr=${entry.stderrBuffer.slice(-500)}`)
    })
    proc.on('error', (err) => {
      console.error(`[ProcessRegistry ${key}] Process error:`, err.message)
    })

    this.registry.set(key, entry)

    // 关闭 spawn 与 cancelByOwnerSession 的竞态窗口：如果 spawn 期间会话被取消，
    // 立即自行终止，绝不把新进程留成“取消后仍存活”的孤儿。
    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      void this.terminateEntry(key, entry, { graceMs: 1_000, forceMs: 2_000 })
      throw new SessionCancelledError(config.chatSessionId)
    }

    return entry
  }

  /**
   * Register a process whose protocol is owned by an adapter (ACP JSON-RPC).
   * The registry does not read/write its stdin; it only tracks ownership,
   * cancellation and permission routing so stop/delete share one lifecycle.
   *
   * Returns the effective key (config hash included); the adapter must use it
   * for getRegistryKey()/gracefulKillEntry().
   */
  registerExternal(
    key: string,
    child: ChildProcess,
    config: SpawnConfig,
    handlers: ExternalEntryHandlers = {},
  ): string {
    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      throw new SessionCancelledError(config.chatSessionId)
    }
    const { effectiveKey, entry } = this.insertExternalEntry(key, child, config, handlers)

    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      void this.terminateEntry(effectiveKey, entry, { graceMs: 1_000, forceMs: 2_000 })
      throw new SessionCancelledError(config.chatSessionId)
    }
    return effectiveKey
  }

  /**
   * Terminate a spawned child whose registration failed (cancel/spawn race).
   *
   * It is adopted into the registry so termination uses the same taskkill /T
   * exit-code confirmation as Stop. When the kill cannot be confirmed the
   * entry is retained as unconfirmed: a later Stop must retry instead of
   * reporting zero processes. Returns true only on confirmed tree exit.
   */
  async terminateUnregistered(
    key: string,
    child: ChildProcess,
    config: SpawnConfig,
    handlers: ExternalEntryHandlers = {},
  ): Promise<boolean> {
    const effectiveKey = this.toEffectiveKey(key, config)
    const existing = this.registry.get(effectiveKey)
    if (existing && existing.process !== child) {
      throw new Error(`External process key already registered: ${effectiveKey}`)
    }
    const entry = existing || this.insertExternalEntry(key, child, config, handlers).entry
    return this.terminateEntry(effectiveKey, entry, { graceMs: 1_000, forceMs: 2_000 })
  }

  /** Insert an adapter-owned entry; cancellation checks live in the callers. */
  private insertExternalEntry(
    key: string,
    child: ChildProcess,
    config: SpawnConfig,
    handlers: ExternalEntryHandlers,
  ): { effectiveKey: string; entry: ProcessEntry } {
    const effectiveKey = this.toEffectiveKey(key, config)
    if (this.registry.has(effectiveKey)) {
      throw new Error(`External process key already registered: ${effectiveKey}`)
    }
    const entry: ProcessEntry = {
      process: child,
      sessionId: config.sessionId || null,
      stdin: child.stdin!,
      lastActive: Date.now(),
      alive: true,
      state: 'idle',
      mcpConfigFile: null,
      mcpConfig: config.mcpConfig || null,
      managedAgentFile: null,
      managedConfigDir: null,
      managedCleanupPending: false,
      workDir: config.workDir,
      permissionMode: config.permissionMode || 'default',
      pendingPermissions: new Map(),
      permissionWaiters: new Set(),
      busy: false,
      busyWaiters: [],
      cleanedUp: false,
      format: 'ndjson',
      stderrBuffer: '',
      promptAsArg: false,
      ownerSessionId: config.chatSessionId || null,
      cancelled: false,
      terminationUnconfirmed: false,
      external: true,
      cancelHandler: handlers.cancel,
      permissionHandler: handlers.permission,
      externalPermissionIds: new Set(),
    }
    this.registry.set(effectiveKey, entry)

    child.once('exit', () => {
      entry.alive = false
      this.cleanupEntry(entry)
      if (this.registry.get(effectiveKey) === entry && !entry.cancelled) {
        this.registry.delete(effectiveKey)
      }
    })

    return { effectiveKey, entry }
  }

  /** Remove an external entry after the adapter closed it (idempotent). */
  unregisterExternal(key: string, child: ChildProcess): boolean {
    const entry = this.registry.get(key)
    if (!entry || entry.process !== child) return false
    // An unconfirmed stop must remain discoverable: a later stop/delete has to
    // retry the process-tree confirmation instead of reporting "no process".
    if (entry.terminationUnconfirmed || entry.terminationInFlight) return false
    this.cleanupEntry(entry)
    this.registry.delete(key)
    return true
  }

  /** True while an entry still needs a second termination confirmation. */
  isTerminationUnconfirmed(key: string): boolean {
    const entry = this.registry.get(key)
    return !!entry && (entry.terminationUnconfirmed || !!entry.terminationInFlight)
  }

  /** Keep an external ACP process out of the idle sweep while it is working. */
  touchExternal(key: string): void {
    const entry = this.registry.get(key)
    if (entry?.external && entry.alive) entry.lastActive = Date.now()
  }

  registerExternalPermissionRequest(requestId: string, key: string): void {
    const entry = this.registry.get(key)
    if (!entry?.external) return
    entry.externalPermissionIds?.add(requestId)
    this.requestIdToKey.set(requestId, key)
  }

  clearExternalPermissionRequest(requestId: string): void {
    this.requestIdToKey.delete(requestId)
    for (const entry of this.registry.values()) {
      entry.externalPermissionIds?.delete(requestId)
    }
  }

  /**
   * Acquire entry lock. FIFO baton-passing：被 release 唤醒的 waiter 醒来时 busy 已经是 true(handoff),
   * 不再翻锁。新调用方在队列非空期间会看到 busy=true 自动排队,FIFO 严格。
   *
   * 抛错情况:
   *   - entry.alive === false 已经死了 → EntryDiedWhileWaitingError(让 send 走 retry 顶部重查 registry)
   *   - 等锁超过 LOCK_WAIT_TIMEOUT_MS → EntryBusyTimeoutError(不可恢复)
   */
  private acquireLock(entry: ProcessEntry, key: string): Promise<void> {
    // 快路径 1:entry 已死,不授予死 entry 锁
    if (!entry.alive) {
      return Promise.reject(new EntryDiedWhileWaitingError(key))
    }
    // 快路径 2:无人持锁,直接拿
    if (!entry.busy) {
      entry.busy = true
      return Promise.resolve()
    }
    // 慢路径:排队
    return new Promise<void>((resolve, reject) => {
      let resolved = false
      let timer: NodeJS.Timeout | null = null

      const waiter = () => {
        if (resolved) return
        resolved = true
        if (timer) clearTimeout(timer)
        if (!entry.alive) {
          // killEntryIfCurrent 唤醒后 entry 已死,不接锁,让上层重查 registry
          reject(new EntryDiedWhileWaitingError(key))
          return
        }
        // handoff 保证 busy 已经是 true,这里只 resolve
        resolve()
      }

      entry.busyWaiters.push(waiter)

      timer = setTimeout(() => {
        if (resolved) return
        resolved = true
        // 从队列摘自己,避免 release 调到已超时的 waiter
        const idx = entry.busyWaiters.indexOf(waiter)
        if (idx >= 0) entry.busyWaiters.splice(idx, 1)
        reject(new EntryBusyTimeoutError(key, LOCK_WAIT_TIMEOUT_MS))
      }, LOCK_WAIT_TIMEOUT_MS)
    })
  }

  /**
   * Lock handoff: 如果有等待者,锁直接交给队首,entry.busy 不翻 false。
   * 这保证了 FIFO 严格性 —— 任何在队列非空期间到来的 acquireLock 都会看到 busy=true 而排队,
   * 不会和被唤醒的队首 race 抢锁。只有当队列空时 busy 才真的翻 false。
   */
  private releaseLock(entry: ProcessEntry): void {
    const next = entry.busyWaiters.shift()
    if (next) {
      // 不翻 false,handoff 给队首 waiter
      next()
    } else {
      entry.busy = false
    }
  }

  /**
   * 清理 entry 的非进程资源:映射、Set、临时文件,并唤醒所有锁等待者。
   * 幂等:多次调用安全(cleanedUp 标志守卫)。
   *
   * 职责边界:不杀进程。三处调用方(killEntryIfCurrent / gracefulKillEntry Phase 2 / gracefulShutdown Phase 2)
   * 的"杀进程姿势"不同(SIGTERM 立即 vs 5s 优雅 vs 全量 SIGKILL),由调用方自己负责。
   * cleanupEntry 只统一处理:alive 标志、映射清理、permission Map、waiter 唤醒、临时文件。
   *
   * 注意:唤醒 waiters 时,waiter 检查 alive=false 后会 reject EntryDiedWhileWaitingError。
   * 在 gracefulShutdown 进程退出场景下,这些 rejection 可能不会被 catch(acquirer 自身也快被进程退出干掉),
   * 这是预期行为不是 bug。
   */
  private cleanupEntry(entry: ProcessEntry, preserveManaged = false): void {
    if (entry.cleanedUp) {
      // exit handler 先以 preserveManaged 完成进程级清理；send 正常结束后的
      // 第二次 cleanup 必须仍能补删当时保留的 managed 资源。
      if (!preserveManaged && entry.managedCleanupPending) {
        entry.managedCleanupPending = false
        this.cleanupManagedPath(entry, entry.managedAgentFile, false)
        this.cleanupManagedPath(entry, entry.managedConfigDir, true)
      }
      return
    }
    entry.cleanedUp = true

    entry.alive = false

    // 清 permission 映射 + 反向索引(防 respondPermission 找到已死 entry)
    for (const [requestId] of entry.pendingPermissions) {
      this.requestIdToKey.delete(requestId)
    }
    entry.pendingPermissions.clear()
    for (const requestId of entry.externalPermissionIds || []) {
      this.requestIdToKey.delete(requestId)
    }
    entry.externalPermissionIds?.clear()

    // 唤醒所有锁等待者 —— 必须先 splice 出来再调用,防止 waiter 内部再修改 busyWaiters。
    const waiters = entry.busyWaiters.splice(0)
    for (const w of waiters) {
      try { w() } catch {}
    }

    // 清理临时配置文件
    if (entry.mcpConfigFile) {
      try { unlinkSync(entry.mcpConfigFile) } catch {}
    }

    // 清理 OpenCode 会话级 agent md / XDG 目录。共享路径仍有存活 entry 时保留，
    // 由最后一个持有者退出时再删；防止 cleanup 竞态误删另一会话正在用的配置。
    // 内部 retry 会立即用同一 config 重建进程，必须 preserveManaged 跳过清理。
    if (!preserveManaged) {
      this.cleanupManagedPath(entry, entry.managedAgentFile, false)
      this.cleanupManagedPath(entry, entry.managedConfigDir, true)
      entry.managedCleanupPending = false
    } else {
      entry.managedCleanupPending = Boolean(entry.managedAgentFile || entry.managedConfigDir)
    }
  }

  private finalizeManagedCleanup(entry: ProcessEntry): void {
    if (!entry.managedCleanupPending) return
    entry.managedCleanupPending = false
    this.cleanupManagedPath(entry, entry.managedAgentFile, false)
    this.cleanupManagedPath(entry, entry.managedConfigDir, true)
  }

  private cleanupManagedPath(entry: ProcessEntry, path: string | null, recursive: boolean): void {
    if (!path) return
    const inUse = [...this.registry.values()].some(e =>
      e !== entry && e.alive && !e.cleanedUp &&
      (recursive ? e.managedConfigDir === path : e.managedAgentFile === path)
    )
    if (inUse) return
    try {
      if (recursive) rmSync(path, { recursive: true, force: true })
      else unlinkSync(path)
    } catch {}
  }

  /** sweep 用：当前存活进程仍持有的 OpenCode XDG 目录（会话级目录不能被当孤儿删）。 */
  getActiveManagedConfigDirs(): string[] {
    return [...this.registry.values()]
      // pending 表示进程已 exit、send 尚未收尾；配置仍可能被 retry 重用，不能当孤儿删。
      .filter(e => (e.alive && !e.cleanedUp) || e.managedCleanupPending)
      .map(e => e.managedConfigDir!)
      .filter((p): p is string => Boolean(p))
  }

  async *send(key: string, fullPrompt: string, config?: SpawnConfig, imageAttachments?: Array<{ mimeType: string; data: string }>): AsyncIterable<StreamChunk> {
    let attempt = 0
    let lastError: string | null = null
    let latestSessionId = config?.sessionId || null
    let dieWhileWaitingCount = 0  // EntryDiedWhileWaitingError 连续触发次数,触顶就 abort 防底层 bug 死循环
    let dropResume = false       // ISSUE-027：--resume 落空后丢一次 sessionId 以全新会话重试
    // P1-03 F4: send 是 managed 资源的最终 owner；registry entry 可能已被 exit
    // handler 删除，终态仍要能用原引用补做 finalizeManagedCleanup。
    let lastEntry: ProcessEntry | null = null

    const effectiveKey = this.toEffectiveKey(key, config)

    while (attempt <= MAX_SEND_RETRIES) {
      if (config?.chatSessionId && isSessionCancelled(config.chatSessionId)) {
        if (lastEntry) this.finalizeManagedCleanup(lastEntry)
        throw new SessionCancelledError(config.chatSessionId)
      }
      let entry = this.registry.get(effectiveKey)
      if (entry?.cancelled) {
        throw new SessionCancelledError(entry.ownerSessionId || effectiveKey)
      }

      // If process is dead, rebuild it
      if (!entry || !entry.alive || entry.process.exitCode !== null) {
        if (attempt > 0 && !config) {
          throw new Error(`Process died and no config available to rebuild for key: ${effectiveKey}`)
        }
        const resumeSessionId = dropResume ? null : (entry?.sessionId || latestSessionId)
        if (config && resumeSessionId) {
          config = { ...config, sessionId: resumeSessionId }
        } else if (config && dropResume) {
          config = { ...config, sessionId: null }
          dropResume = false // 即将以 fresh 启动（spawn 在下一行）；后续 retry 恢复正常 resume 语义
        }
        if (entry) this.killEntryIfCurrent(effectiveKey, entry, { preserveManaged: true })
        if (!config) throw new Error(`Process entry not found for key: ${effectiveKey}`)
        if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
          throw new SessionCancelledError(config.chatSessionId)
        }
        entry = this.spawnProcess(effectiveKey, config)
        entry.stderrBuffer = ''
      }
      lastEntry = entry

      // 锁姿势:每次 retry iteration 独立 acquire/release。
      // 不跨 retry —— retry 之间的 exponential backoff 不应持锁,语义上违反"保护共享资源"。
      let lockAcquired = false
      try {
        await this.acquireLock(entry, effectiveKey)
        // CONTRACT: 必须紧跟 acquireLock,中间禁止插入会 throw 的同步代码,否则 finally 漏 release
        lockAcquired = true

        // Yield retry status if this is a retry attempt
        if (attempt > 0) {
          yield { type: 'status', content: 'process crashed, retrying...', data: { retry: attempt } }
        }

        // 根据协议格式分发
        if (entry.format === 'ndjson') {
          yield* this.readNdjsonRound(effectiveKey, entry, fullPrompt)
        } else {
          yield* this.readRound(effectiveKey, entry, fullPrompt, imageAttachments)
        }

        // exit 可能先于 stdout.close：exit handler 为 retry 保留了 managed 资源并删除了
        // registry entry，成功收尾时用当前 entry 引用补做最终删除。
        this.finalizeManagedCleanup(entry)
        // 一次性进程清理（ndjson 格式，进程已自然退出）
        if (entry.format === 'ndjson') {
          this.killEntryIfCurrent(effectiveKey, entry)
        }

        return  // Success — exit retry loop

      } catch (err) {
        // 取消不是瞬时错误：立即退出重试循环，绝不重建/重试
        if (err instanceof SessionCancelledError) {
          this.finalizeManagedCleanup(entry)
          throw err
        }

        // entry 在锁等待期间死了 —— 不消耗 retry budget,回顶部重查 registry
        if (err instanceof EntryDiedWhileWaitingError) {
          dieWhileWaitingCount++
          if (dieWhileWaitingCount >= MAX_DIE_WHILE_WAITING) {
            const errMsg = `Entry repeatedly died while waiting for lock (${dieWhileWaitingCount} times), aborting`
            yield { type: 'error', content: errMsg }
            throw new Error(errMsg)
          }
          continue  // 注意:finally 会先跑,但 lockAcquired=false 所以不释放
        }

        // 前面的 send 占着锁不还 —— retry 也没用
        if (err instanceof EntryBusyTimeoutError) {
          yield { type: 'error', content: err.message }
          throw err
        }

        if (entry.sessionId) {
          latestSessionId = entry.sessionId
        }
        lastError = err instanceof Error ? err.message : String(err)
        attempt++

        // ISSUE-027 降级：--resume 落空（受管配置目录随 key/model 轮换迁移、CLI 会话过期）——
        // 丢 sessionId 重试 fresh，而不是把配置类错误硬报给用户。此形态不属 permanent：
        // fresh 会话可以成功。
        if (isSessionNotFoundError(lastError)) {
          latestSessionId = null
          dropResume = true
        }

        // Permanent error: don't retry — throw immediately with actual error
        if (isPermanentError(lastError)) {
          console.error(`[ProcessRegistry ${effectiveKey}] Permanent error: ${lastError}. Not retrying.`)
          // 一次性进程清理
          const currentEntry = this.registry.get(effectiveKey)
          if (currentEntry?.format === 'ndjson') {
            this.killEntryIfCurrent(effectiveKey, currentEntry)
          }
          // exit handler 可能已删除 registry entry；用本轮 entry 引用完成最终清理。
          this.finalizeManagedCleanup(entry)
          yield { type: 'error', content: lastError }
          throw new Error(lastError)
        }

        if (attempt <= MAX_SEND_RETRIES) {
          // Kill old process and prepare for retry with exponential backoff
          const currentEntry = this.registry.get(effectiveKey)
          if (currentEntry) this.killEntryIfCurrent(effectiveKey, currentEntry, { preserveManaged: true })
          const delay = getRetryDelay(attempt - 1)
          console.warn(`[ProcessRegistry ${effectiveKey}] Attempt ${attempt}/${MAX_SEND_RETRIES} failed: ${lastError}. Retrying in ${delay}ms...`)
          yield { type: 'status', content: `retrying in ${delay}ms...`, data: { retry: attempt } }
          await new Promise(resolve => setTimeout(resolve, delay))
          if (config?.chatSessionId && isSessionCancelled(config.chatSessionId)) {
            this.finalizeManagedCleanup(entry)
            throw new SessionCancelledError(config.chatSessionId)
          }
        }
      } finally {
        // 关键:同步 throw 路径(readRound 抛错、stdin.write 抛错)也要释放锁。
        // lockAcquired 标志避免"acquireLock 自己抛错时误释放从未持有的锁"。
        // killEntryIfCurrent 路径已经把 entry 从 registry 移除,但其他 send 持有的 entry 引用
        // 仍可能在 busyWaiters 里 —— 必须 release 才能 handoff 给队首。
        if (lockAcquired) {
          this.releaseLock(entry)
        }
      }
    }

    // 一次性进程失败后也清理
    const finalEntry = this.registry.get(effectiveKey)
    if (finalEntry?.format === 'ndjson') {
      this.killEntryIfCurrent(effectiveKey, finalEntry)
    }
    // registry 里可能已经没有 entry；最后一轮引用仍持有 managedCleanupPending。
    if (lastEntry) this.finalizeManagedCleanup(lastEntry)

    // All attempts exhausted — yield error for frontend notification, then throw
    const errMsg = `Process failed after ${MAX_SEND_RETRIES + 1} attempts: ${lastError}`
    yield { type: 'error', content: errMsg }
    throw new Error(errMsg)
  }

  private async *readRound(key: string, entry: ProcessEntry, fullPrompt: string, imageAttachments?: Array<{ mimeType: string; data: string }>): AsyncIterable<StreamChunk> {
    if (!entry.alive || entry.process.exitCode !== null) {
      throw new Error(`Process not alive for key: ${key}`)
    }

    entry.lastActive = Date.now()
    entry.state = 'working'

    // Build content array with optional image blocks
    const content: Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }> = []
    if (imageAttachments && imageAttachments.length > 0) {
      for (const img of imageAttachments) {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: img.mimeType, data: img.data },
        })
      }
    }
    content.push({ type: 'text', text: fullPrompt })

    const jsonPayload = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content,
      }
    })
    const buffer = Buffer.from(jsonPayload + '\n', 'utf-8')
    entry.stdin.write(buffer)

    const stdout = entry.process.stdout
    if (!stdout) {
      throw new Error(`Process stdout not available for key: ${key}`)
    }

    const chunkQueue: StreamChunk[] = []
    let roundComplete = false
    let resolveRound: (() => void) | null = null
    const roundPromise = new Promise<void>((resolve) => {
      resolveRound = resolve
    })
    // permissionWaiters 跨 send 复用 entry，进入新一轮 readRound 时应当为空。
    // 非空说明上一轮有漏删（理论不应发生）—— 警告并兜底清理，避免污染本轮 race。
    if (entry.permissionWaiters.size > 0) {
      console.warn(`[ProcessRegistry ${key}] WARN: readRound entered with ${entry.permissionWaiters.size} stale permissionWaiters, clearing`)
      entry.permissionWaiters.clear()
    }
    let bufferStr = ''
    let lastChunkTime = Date.now()
    const decoder = new TextDecoder()

    const onData = (raw: Buffer) => {
      entry.lastActive = Date.now()
      lastChunkTime = Date.now()
      bufferStr += decoder.decode(raw, { stream: true })
      const lines = bufferStr.split('\n')
      bufferStr = lines.pop() || ''

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const event = JSON.parse(line)

          if (event.session_id && !entry.sessionId) {
            entry.sessionId = event.session_id
            chunkQueue.push({ type: 'session', content: event.session_id })
          }

          if (event.type === 'control_request' && event.request?.subtype === 'can_use_tool') {
            const requestId = event.request_id
            const request = event.request

            // auto 模式下自动批准
            if (entry.permissionMode === 'auto') {
              const cliResponse = {
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: requestId,
                  response: { behavior: 'allow', updatedInput: request.input }
                }
              }
              const buffer = Buffer.from(JSON.stringify(cliResponse) + '\n', 'utf-8')
              entry.stdin.write(buffer)
              continue
            }

            // 检查权限缓存（同会话内已批准/拒绝的操作自动放行/拒绝）
            const permKey = `${request.tool_name}:${JSON.stringify(request.input)}`
            if (entry.permissionCache?.has(permKey)) {
              const wasApproved = entry.permissionCache.get(permKey)!
              const cliResponse = {
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: requestId,
                  response: wasApproved
                    ? { behavior: 'allow', updatedInput: request.input }
                    : { behavior: 'deny', message: 'Previously denied by user.' }
                }
              }
              const buffer = Buffer.from(JSON.stringify(cliResponse) + '\n', 'utf-8')
              entry.stdin.write(buffer)
              continue
            }

            chunkQueue.push({
              type: 'permission_request',
              content: `${request.tool_name}: ${JSON.stringify(request.input)}`,
              data: {
                requestId,
                toolName: request.tool_name,
                toolInput: request.input,
              }
            })
            this.requestIdToKey.set(requestId, key)
            const permissionPromise = new Promise<{ behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown> }>((resolve) => {
              const wrappedResolve = (response: { behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown> }) => {
                resolve(response)
                // 防御未来同步 short-circuit resolve 路径；当前所有调用路径都是异步的（respondPermission /
                // respondPermissionByRequestId / control_cancel_request），守卫不拦真实回归。
                // permissionPromise 此刻仍是 undefined 的话 delete(undefined) 会让真正的 promise 残留在 Set 里。
                if (permissionPromise) {
                  entry.permissionWaiters.delete(permissionPromise)
                }
              }
              const pending: PendingPermission = {
                requestId,
                toolName: request.tool_name,
                toolInput: request.input,
                resolve: wrappedResolve,
              }
              entry.pendingPermissions.set(requestId, pending)
            })
            entry.permissionWaiters.add(permissionPromise)
          }

          if (event.type === 'control_cancel_request') {
            const requestId = event.request_id
            chunkQueue.push({
              type: 'permission_cancel',
              content: requestId,
              data: { requestId },
            })
            const pending = entry.pendingPermissions.get(requestId)
            if (pending) {
              pending.resolve({ behavior: 'deny', message: 'Request cancelled by CLI' })
              entry.pendingPermissions.delete(requestId)
            }
            this.requestIdToKey.delete(requestId)
          }

          if (event.type === 'assistant' && event.message?.content) {
            for (const block of event.message.content) {
              if (block.type === 'text' && block.text) {
                chunkQueue.push({ type: 'text', content: block.text })
              }
              // thinking 事件
              if (block.type === 'thinking' && block.thinking) {
                chunkQueue.push({ type: 'thinking', content: block.thinking })
              }
              // tool_use 事件
              if (block.type === 'tool_use') {
                chunkQueue.push({
                  type: 'tool_use',
                  content: `${block.name}: ${JSON.stringify(block.input)}`,
                  data: { toolName: block.name, toolInput: block.input }
                })
              }
            }
          }

          // tool_result 事件（在 user 消息中）
          if (event.type === 'user' && event.message?.content) {
            for (const block of event.message.content) {
              if (block.type === 'tool_result') {
                const resultContent = typeof block.content === 'string'
                  ? block.content
                  : JSON.stringify(block.content)
                chunkQueue.push({
                  type: 'tool_result',
                  content: resultContent,
                  data: { toolName: block.tool_use_id }
                })
              }
            }
          }

          if (event.type === 'result') {
            roundComplete = true
            if (resolveRound) resolveRound()
          }
        } catch {
          // Non-JSON output, skip
        }
      }
    }

    stdout.on('data', onData)

    // 在 throw 之前抢救 bufferStr 中未换行的尾段，至少把 session_id 提取出来，
    // 这样 send() 的 catch 块就能把 sessionId 注入下一轮 spawn 的 config 里。
    const flushTailForSessionId = () => {
      if (!bufferStr.trim() || entry.sessionId) return
      try {
        const event = JSON.parse(bufferStr)
        if (event.session_id) {
          entry.sessionId = event.session_id
        }
      } catch {}
    }

    try {
      while (!roundComplete) {
        // Check if process is dead
        if (!entry.alive || entry.process.exitCode !== null) {
          flushTailForSessionId()
          // Flush remaining chunks before throwing
          while (chunkQueue.length > 0) yield chunkQueue.shift()!

          const exitCode = entry.process.exitCode
          if (exitCode === 0) {
            // Normal exit but no result event — unexpected but not a crash
            console.warn(`[ProcessRegistry ${key}] Process exited normally (0) without result event`)
            break
          }
          const stderr = entry.stderrBuffer.trim()
          const errMsg = stderr
            ? `Process exited with code ${exitCode}: ${stderr}`
            : `Process exited with code ${exitCode}`
          throw new Error(errMsg)
        }

        // Check no-data timeout
        if (Date.now() - lastChunkTime > NO_DATA_TIMEOUT_MS) {
          const elapsed = Math.round((Date.now() - lastChunkTime) / 1000)
          const stderr = entry.stderrBuffer.trim()
          console.error(`[ProcessRegistry ${key}] TIMEOUT: No data for ${elapsed}s, pid=${entry.process.pid}, exitCode=${entry.process.exitCode}, stderr=${stderr.slice(-300)}`)
          flushTailForSessionId()
          while (chunkQueue.length > 0) yield chunkQueue.shift()!
          throw new Error(`No data received for ${elapsed}s, process appears stalled. stderr: ${stderr.slice(-200)}`)
        }

        const waits: Promise<boolean>[] = [
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
        ]
        if (roundPromise) waits.push(roundPromise.then(() => true))
        for (const permPromise of entry.permissionWaiters) {
          waits.push(permPromise.then(() => false))
        }

        const isDone = await Promise.race(waits)

        while (chunkQueue.length > 0) {
          yield chunkQueue.shift()!
        }

        if (isDone) break
      }
    } finally {
      stdout.off('data', onData)
    }

    // Yield remaining chunks
    while (chunkQueue.length > 0) {
      yield chunkQueue.shift()!
    }

    yield { type: 'status', content: 'completed' }
    entry.state = 'idle'
  }

  private async *readNdjsonRound(key: string, entry: ProcessEntry, fullPrompt: string): AsyncIterable<StreamChunk> {
    if (!entry.alive || entry.process.exitCode !== null) {
      throw new Error(`Process not alive for key: ${key}`)
    }

    entry.lastActive = Date.now()
    entry.state = 'working'

    // stdin：直接写纯文本（不像 Claude 需要 JSON 包装）
    // 如果 promptAsArg 为 true（OpenCode 模式），prompt 已作为 CLI 位置参数，不写 stdin
    if (entry.stdin && !entry.promptAsArg) {
      entry.stdin.write(Buffer.from(fullPrompt, 'utf-8'))
      entry.stdin.end()
    }

    const stdout = entry.process.stdout
    if (!stdout) {
      throw new Error(`Process stdout not available for key: ${key}`)
    }

    const chunkQueue: StreamChunk[] = []
    let hasPermanentError = false
    let permanentErrorMsg = ''
    let streamClosed = false
    let resolveStream: (() => void) | null = null
    const streamPromise = new Promise<void>((resolve) => { resolveStream = resolve })
    let bufferStr = ''
    let lastChunkTime = Date.now()
    const decoder = new TextDecoder()

    const onData = (raw: Buffer) => {
      entry.lastActive = Date.now()
      lastChunkTime = Date.now()
      bufferStr += decoder.decode(raw, { stream: true })
      const lines = bufferStr.split('\n')
      bufferStr = lines.pop() || ''

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const event = JSON.parse(line)

          // 提取 session ID
          if (event.sessionID) {
            entry.sessionId = event.sessionID
            chunkQueue.push({ type: 'session', content: event.sessionID })
          }

          // text 事件
          if (event.type === 'text' && event.part?.text) {
            chunkQueue.push({ type: 'text', content: event.part.text })
          }
          // step_finish 事件（有内容时也输出）
          else if (event.type === 'step_finish' && event.part?.text) {
            chunkQueue.push({ type: 'text', content: event.part.text })
          }
          // tool_use 事件（含内嵌 tool_result）
          else if (event.type === 'tool_use' && event.part?.type === 'tool') {
            const toolName = event.part.tool
            const toolInput = event.part.state?.input
            const toolOutput = event.part.state?.output
            // tool_use（工具调用）
            chunkQueue.push({
              type: 'tool_use',
              content: `${toolName}: ${JSON.stringify(toolInput)}`,
              data: { toolName, toolInput }
            })
            // tool_result（工具输出，已在同一事件中）
            if (toolOutput !== undefined) {
              const outputStr = typeof toolOutput === 'string' ? toolOutput : JSON.stringify(toolOutput)
              chunkQueue.push({
                type: 'tool_result',
                content: outputStr,
                data: { toolName }
              })
            }
          }
          // error 事件
          else if (event.type === 'error') {
            const errorMsg = event.error?.data?.message || event.data?.message || event.message || 'Unknown error'
            chunkQueue.push({ type: 'error', content: errorMsg })
            if (isPermanentError(errorMsg)) {
              hasPermanentError = true
              permanentErrorMsg = errorMsg
            }
          }
        } catch {
          // Non-JSON output, skip
        }
      }
    }

    const onClose = () => {
      streamClosed = true
      if (resolveStream) resolveStream()
    }

    stdout.on('data', onData)
    stdout.on('close', onClose)

    // 对称于 readRound 的 bufferStr 抢救:在 throw 之前抢救 bufferStr 中未换行的尾段,
    // 至少把 sessionID 提取出来,这样 send() 的 catch 块就能把 sessionId 注入下一轮 spawn 的 config 里。
    // NDJSON 协议字段名是 sessionID,和 readRound 的 session_id 不同。
    const flushTailForSessionId = () => {
      if (!bufferStr.trim() || entry.sessionId) return
      try {
        const event = JSON.parse(bufferStr)
        if (event.sessionID) {
          entry.sessionId = event.sessionID
        }
      } catch {}
    }

    try {
      while (!streamClosed) {
        // Check if process died with non-zero exit code
        // Exit code 0 is success - wait for stream to close naturally
        if (!entry.alive || (entry.process.exitCode !== null && entry.process.exitCode !== 0)) {
          flushTailForSessionId()
          while (chunkQueue.length > 0) yield chunkQueue.shift()!
          const exitCode = entry.process.exitCode
          const stderr = entry.stderrBuffer.trim()
          const errMsg = stderr
            ? `Process exited with code ${exitCode}: ${stderr}`
            : `Process exited with code ${exitCode}`
          throw new Error(errMsg)
        }

        // Check no-data timeout
        if (Date.now() - lastChunkTime > NO_DATA_TIMEOUT_MS) {
          const elapsed = Math.round((Date.now() - lastChunkTime) / 1000)
          const stderr = entry.stderrBuffer.trim()
          console.error(`[ProcessRegistry ${key}] TIMEOUT (ndjson): No data for ${elapsed}s, pid=${entry.process.pid}, exitCode=${entry.process.exitCode}, stderr=${stderr.slice(-300)}`)
          flushTailForSessionId()
          while (chunkQueue.length > 0) yield chunkQueue.shift()!
          throw new Error(`No data received for ${elapsed}s, process appears stalled. stderr: ${stderr.slice(-200)}`)
        }

        const waits: Promise<boolean>[] = [
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
        ]
        if (streamPromise) waits.push(streamPromise.then(() => true))

        const isDone = await Promise.race(waits)

        while (chunkQueue.length > 0) {
          yield chunkQueue.shift()!
        }

        if (isDone) break
      }
    } finally {
      stdout.off('data', onData)
      stdout.off('close', onClose)
    }

    // Yield remaining chunks
    while (chunkQueue.length > 0) {
      yield chunkQueue.shift()!
    }

    // 两层防御：先查永久错误事件，再查 exitCode
    if (hasPermanentError) {
      throw new Error(permanentErrorMsg)
    }

    if (entry.process.exitCode !== null && entry.process.exitCode !== 0) {
      const stderr = entry.stderrBuffer.trim()
      const errMsg = stderr
        ? `Process exited with code ${entry.process.exitCode}: ${stderr}`
        : `Process exited with code ${entry.process.exitCode}`
      throw new Error(errMsg)
    }

    yield { type: 'status', content: 'completed' }
    entry.state = 'idle'
  }

  respondPermission(key: string, requestId: string, result: { behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; message?: string }): boolean {
    const entry = this.registry.get(key)
    if (!entry) return false

    const pending = entry.pendingPermissions.get(requestId)
    if (entry.permissionHandler) {
      const ok = entry.permissionHandler(requestId, result)
      if (ok) this.clearExternalPermissionRequest(requestId)
      return ok
    }
    if (!pending) return false

    // 写入权限缓存（allow 和 deny 都缓存，上限 100 条）
    // 例外：用户修改 input 后批准（updatedInput 与原始不同）是一次性决策，
    // 不缓存原始 input，否则下次原始请求会被自动放行，绕过用户的修改（审批反转）
    const inputModified = result.updatedInput !== undefined &&
      JSON.stringify(result.updatedInput) !== JSON.stringify(pending.toolInput)
    if (!inputModified) {
      if (!entry.permissionCache) {
        entry.permissionCache = new Map()
      }
      if (entry.permissionCache.size >= 100) {
        // 删除最早的条目
        const firstKey = entry.permissionCache.keys().next().value
        if (firstKey) entry.permissionCache.delete(firstKey)
      }
      const permKey = `${pending.toolName}:${JSON.stringify(pending.toolInput)}`
      entry.permissionCache.set(permKey, result.behavior === 'allow')
    }

    const cliResponse = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: result.behavior === 'allow'
          ? { behavior: 'allow', updatedInput: result.updatedInput || pending.toolInput }
          : { behavior: 'deny', message: result.message || 'User denied this tool use.' }
      }
    }
    const buffer = Buffer.from(JSON.stringify(cliResponse) + '\n', 'utf-8')
    entry.stdin.write(buffer)

    pending.resolve(result)
    entry.pendingPermissions.delete(requestId)
    return true
  }

  /**
   * 通过 requestId 响应权限请求
   * 解决 permission route 无法构造 effectiveKey 的问题
   */
  respondPermissionByRequestId(
    requestId: string,
    result: { behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; message?: string },
    expectedOwnerSessionId?: string,
  ): boolean {
    const effectiveKey = this.requestIdToKey.get(requestId)
    if (!effectiveKey) {
      console.warn(`[respondPermissionByRequestId] 未找到 requestId=${requestId} 的映射`)
      return false
    }
    const entry = this.registry.get(effectiveKey)
    if (!entry) {
      this.requestIdToKey.delete(requestId)
      return false
    }
    // P3 #6: requestId 只能由所属 chat session 响应。错误 session 不能消费
    // 映射/唤醒 pending，否则跨会话可批准或拒绝另一个会话的工具请求。
    if (expectedOwnerSessionId !== undefined && entry.ownerSessionId !== expectedOwnerSessionId) {
      console.warn(
        `[respondPermissionByRequestId] session 不匹配 requestId=${requestId} ` +
        `expected=${expectedOwnerSessionId} actual=${entry.ownerSessionId ?? 'null'}`,
      )
      return false
    }
    this.requestIdToKey.delete(requestId)
    return this.respondPermission(effectiveKey, requestId, result)
  }

  getSessionId(key: string, config?: SpawnConfig): string | null {
    const effectiveKey = this.toEffectiveKey(key, config)
    return this.registry.get(effectiveKey)?.sessionId || null
  }

  /**
   * Public compatibility API. Kills the current entry for key.
   * Internal callers that already hold an entry reference must use
   * killEntryIfCurrent(key, entry) to avoid killing a newer replacement entry.
   */
  /** 等待目标进程真实退出（exit 事件 / exitCode / alive 三重判定），带硬上限。 */
  private waitForProcessExit(entry: ProcessEntry, timeoutMs: number): Promise<boolean> {
    if (!entry.alive || entry.process.exitCode !== null) return Promise.resolve(true)

    return new Promise<boolean>((resolve) => {
      let settled = false
      const timerRef: { current?: ReturnType<typeof setTimeout> } = {}
      const done = (exited: boolean) => {
        if (settled) return
        settled = true
        if (timerRef.current) clearTimeout(timerRef.current)
        entry.process.removeListener('exit', onExit)
        resolve(exited)
      }
      const onExit = () => done(true)

      entry.process.once('exit', onExit)
      // 注册监听后再检查一次，关闭 exit 已派发但 handler 尚未执行的窗口。
      if (!entry.alive || entry.process.exitCode !== null) {
        done(true)
        return
      }
      timerRef.current = setTimeout(() => done(false), timeoutMs)
    })
  }

  /**
   * P2-08: Windows 上确认 taskkill /T 自身成功退出，作为进程树终止的 OS 级证据。
   * 仅等待直接 ChildProcess exit 不能证明后代退出；taskkill 非 0 时必须报 unconfirmed。
   * POSIX 进程组信号没有等价的子进程回执，仍以直接进程 exit + 进程组信号语义为准。
   */
  private signalProcessTreeAndConfirm(
    entry: ProcessEntry,
    force: boolean,
    timeoutMs: number,
  ): Promise<boolean> {
    const pid = entry.process.pid
    if (!pid || process.platform !== 'win32') {
      this.signalProcessTree(entry, force)
      return Promise.resolve(true)
    }

    return new Promise<boolean>((resolve) => {
      let settled = false
      const timerRef: { current?: ReturnType<typeof setTimeout> } = {}
      let child: ReturnType<typeof spawn> | undefined
      const done = (confirmed: boolean) => {
        if (settled) return
        settled = true
        if (timerRef.current) clearTimeout(timerRef.current)
        if (child) {
          child.removeListener('error', onError)
          child.removeListener('exit', onExit)
        }
        resolve(confirmed)
      }
      const onError = () => done(false)
      const onExit = (code: number | null) => done(code === 0)

      try {
        child = spawn('taskkill', ['/pid', pid.toString(), '/T', ...(force ? ['/F'] : [])], { shell: false })
      } catch {
        try { entry.process.kill(force ? 'SIGKILL' : 'SIGTERM') } catch {}
        done(false)
        return
      }
      child.once('error', onError)
      child.once('exit', onExit)
      timerRef.current = setTimeout(() => {
        try { child?.kill('SIGKILL') } catch {}
        done(false)
      }, timeoutMs)
    })
  }

  // ── External ACP cancellation ─────────────────────────────────────────
  /**
   * Ask an adapter-owned process to cancel by protocol before the registry
   * starts terminating it. Runs once per entry; failures must not block stop.
   */
  private async invokeCancelHandler(entry: ProcessEntry): Promise<void> {
    if (!entry.cancelHandler || entry.cancelHandlerInvoked) return
    entry.cancelHandlerInvoked = true
    try {
      await entry.cancelHandler()
    } catch {
      // Best effort: the registry still terminates the process tree below.
    }
  }

  /** 向进程树发信号；Windows 用 taskkill /T，POSIX 优先杀进程组。 */
  private signalProcessTree(entry: ProcessEntry, force: boolean): void {
    const pid = entry.process.pid
    if (pid) {
      if (process.platform === 'win32') {
        try {
          const child = spawn('taskkill', ['/pid', pid.toString(), '/T', ...(force ? ['/F'] : [])], { shell: false })
          child.unref?.()
        } catch {
          try { entry.process.kill(force ? 'SIGKILL' : 'SIGTERM') } catch {}
        }
      } else {
        try {
          process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
        } catch {
          try { entry.process.kill(force ? 'SIGKILL' : 'SIGTERM') } catch {}
        }
      }
      return
    }
    try { entry.process.kill(force ? 'SIGKILL' : 'SIGTERM') } catch {}
  }

  /**
   * 取消一个 entry：标记 cancelled → 优雅终止 → 等待真实退出 → 超时强制 → 再等待。
   * 返回 true 只在确认退出后；未确认时保留 registry entry（delete 不得假报成功）。
   */
  async terminateEntry(
    key: string,
    entry: ProcessEntry,
    opts?: { graceMs?: number; forceMs?: number },
  ): Promise<boolean> {
    if (entry.terminationInFlight) return entry.terminationInFlight

    const operation = this.terminateEntryInner(key, entry, opts)
    entry.terminationInFlight = operation
    try {
      return await operation
    } finally {
      if (entry.terminationInFlight === operation) {
        entry.terminationInFlight = undefined
      }
    }
  }

  private async terminateEntryInner(
    key: string,
    entry: ProcessEntry,
    opts?: { graceMs?: number; forceMs?: number },
  ): Promise<boolean> {
    const graceMs = opts?.graceMs ?? 5_000
    const forceMs = opts?.forceMs ?? 5_000
    await this.invokeCancelHandler(entry)
    entry.cancelled = true

    if (!entry.alive || entry.process.exitCode !== null) {
      // 已知未确认过：父进程已死也不能直接放行，必须重新尝试树确认。
      if (entry.terminationUnconfirmed) {
        const treeConfirmed = await this.signalProcessTreeAndConfirm(entry, true, forceMs)
        if (!treeConfirmed) {
          console.warn(`[ProcessRegistry ${key}] terminateEntry: tree still unconfirmed after parent exit`)
          return false
        }
        entry.terminationUnconfirmed = false
      }
      this.cleanupEntry(entry)
      if (this.registry.get(key) === entry) this.registry.delete(key)
      return true
    }

    const [graceExited, graceTreeConfirmed] = await Promise.all([
      this.waitForProcessExit(entry, graceMs),
      this.signalProcessTreeAndConfirm(entry, false, graceMs),
    ])
    let exited = graceExited
    let treeConfirmed = graceTreeConfirmed
    if (!exited || !treeConfirmed) {
      const [forceExited, forceTreeConfirmed] = await Promise.all([
        this.waitForProcessExit(entry, forceMs),
        this.signalProcessTreeAndConfirm(entry, true, forceMs),
      ])
      exited = forceExited
      treeConfirmed = forceTreeConfirmed
    }

    if (exited && treeConfirmed) {
      entry.terminationUnconfirmed = false
      this.cleanupEntry(entry)
      if (this.registry.get(key) === entry) this.registry.delete(key)
      return true
    }

    // 保留 entry：父进程退出只证明直接进程结束，不能证明 taskkill /T 的树已退出。
    entry.terminationUnconfirmed = true
    console.warn(
      `[ProcessRegistry ${key}] terminateEntry: unconfirmed after ${graceMs + forceMs}ms ` +
      `(parentExited=${exited}, treeConfirmed=${treeConfirmed})`,
    )
    return false
  }

  /** 按 chat session 取消所有归属进程，返回逐 entry 结果（不删 DB，只终止进程）。 */
  async cancelByOwnerSession(
    sessionId: string,
    opts?: { graceMs?: number; forceMs?: number },
  ): Promise<{ total: number; exited: number; unconfirmed: string[] }> {
    const targets = [...this.registry.entries()].filter(([, entry]) => entry.ownerSessionId === sessionId)
    const results = await Promise.all(targets.map(async ([key, entry]) => {
      const ok = await this.terminateEntry(key, entry, opts)
      return { key, ok }
    }))
    const unconfirmed = results.filter(r => !r.ok).map(r => r.key)
    return { total: targets.length, exited: results.length - unconfirmed.length, unconfirmed }
  }

  /** 按 (chat session, task worktree) 精确取消并回收任务级 ACP/CLI 进程树。 */
  async cancelByTaskWorkDir(
    sessionId: string,
    workDir: string,
    opts?: { graceMs?: number; forceMs?: number },
  ): Promise<{ total: number; exited: number; unconfirmed: string[] }> {
    const normalizeDir = (p: string) => {
      const clean = p.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '')
      return process.platform === 'win32' ? clean.toLowerCase() : clean
    }
    const targetDir = normalizeDir(workDir)
    if (!targetDir) return { total: 0, exited: 0, unconfirmed: [] }

    const targets = [...this.registry.entries()].filter(([, entry]) => {
      if (entry.ownerSessionId && entry.ownerSessionId !== sessionId) return false
      return normalizeDir(entry.workDir || '') === targetDir
    })
    const results = await Promise.all(targets.map(async ([key, entry]) => {
      const ok = await this.terminateEntry(key, entry, opts)
      return { key, ok }
    }))
    const unconfirmed = results.filter(r => !r.ok).map(r => r.key)
    return { total: targets.length, exited: results.length - unconfirmed.length, unconfirmed }
  }

  killEntry(key: string, config?: SpawnConfig): void {
    if (config) {
      // 有 config 时用精确的 effectiveKey
      const effectiveKey = this.toEffectiveKey(key, config)
      const entry = this.registry.get(effectiveKey)
      if (entry) this.killEntryIfCurrent(effectiveKey, entry)
    } else {
      // 无 config 时扫 registry 匹配 key 前缀(兼容杀手锏 api)
      for (const [entryKey, entry] of this.registry) {
        if (entryKey === key || entryKey.startsWith(key + ':')) {
          this.killEntryIfCurrent(entryKey, entry)
        }
      }
    }
  }

  private killEntryIfCurrent(
    key: string,
    expectedEntry: ProcessEntry,
    opts?: { preserveManaged?: boolean },
  ): void {
    if (this.registry.get(key) !== expectedEntry) return

    // 统一清理非进程资源(映射、permission Map、waiter 唤醒、临时文件)
    this.cleanupEntry(expectedEntry, opts?.preserveManaged)

    // 杀进程(本方法负责的部分)
    const pid = expectedEntry.process.pid
    if (pid) {
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', pid.toString(), '/T', '/F'], { shell: false })
        } catch {
          expectedEntry.process.kill('SIGTERM')
        }
      } else {
        try {
          process.kill(-pid, 'SIGTERM')
        } catch {
          expectedEntry.process.kill('SIGTERM')
        }
      }
    }

    this.registry.delete(key)
  }

  async gracefulKillEntry(key: string, config?: SpawnConfig): Promise<void> {
    const effectiveKey = this.toEffectiveKey(key, config)
    const entry = this.registry.get(effectiveKey)
    if (!entry || !entry.alive) {
      // 两条静默 return 路径,语义不同:
      // - !entry:caller 传的 config 缺字段,effectiveKey 算错 → 必须 warn 提醒 caller(❌-1 防御)
      // - entry 存在但 alive=false:exit handler 已触发或 cleanupEntry 在跑,进程正在清理中 → 有意 silent(本来就在清)
      if (!entry) {
        console.warn(
          `[ProcessRegistry] gracefulKillEntry: effectiveKey miss for key="${key}" ` +
          `(effectiveKey="${effectiveKey}"). ` +
          `caller 可能没传完整 SpawnConfig,或进程未成功 spawn。` +
          `建议用 adapter.getRegistryKey() + adapter.getSpawnConfig()。`
        )
      }
      return
    }
    await this.invokeCancelHandler(entry)
    const pid = entry.process.pid
    if (!pid) { this.killEntryIfCurrent(effectiveKey, entry); return }

    // Phase 1: 优雅关闭
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', pid.toString(), '/T'], { shell: false })
      } else {
        process.kill(-pid, 'SIGTERM')
      }
    } catch {}
    await new Promise(r => setTimeout(r, 5000))

    // Phase 2: 强制杀
    if (entry.alive) {
      this.killEntryIfCurrent(effectiveKey, entry)
    }
  }

  cleanupIdle(): void {
    const now = Date.now()
    for (const [key, entry] of this.registry) {
      // 取消中的 entry 由 terminateEntry 收尾；未确认树必须保留，idle 清扫不能
      // 把 unconfirmed 状态当普通死进程删掉。
      if (entry.cancelled || entry.terminationUnconfirmed) continue
      if (!entry.alive || entry.process.exitCode !== null) {
        this.killEntryIfCurrent(key, entry)
        continue
      }
      // Only kill truly idle processes, not ones actively working
      if (entry.state === 'idle' && now - entry.lastActive > IDLE_TIMEOUT_MS) {
        this.killEntryIfCurrent(key, entry)
      }
    }

    const overflow = this.registry.size - MAX_PROCESSES
    if (overflow > 0) {
      // 容量驱逐必须和普通 idle 清扫使用同一保护条件。cancelled/未确认树
      // 不能为了满足上限被删；必要时允许 registry 暂时超容量。
      const candidates = Array.from(this.registry.entries())
        .filter(([, entry]) => !entry.cancelled && !entry.terminationUnconfirmed)
      candidates.sort((a, b) => a[1].lastActive - b[1].lastActive)
      for (const [key, entry] of candidates.slice(0, overflow)) {
        this.killEntryIfCurrent(key, entry)
      }
    }
  }

  killAll(): void {
    for (const [key, entry] of this.registry) {
      this.killEntryIfCurrent(key, entry)
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }

  gracefulShutdown(): void {
    if (this.registry.size === 0) return

    console.log(`[ProcessRegistry] Shutting down ${this.registry.size} processes...`)

    // Phase 1: Send SIGTERM to all
    for (const [key, entry] of this.registry) {
      if (!entry.alive || entry.process.exitCode !== null) continue
      const pid = entry.process.pid
      if (pid) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', pid.toString(), '/T'], { shell: false })
          } else {
            process.kill(-pid, 'SIGTERM')
          }
        } catch {}
      }
    }

    // Phase 2: Wait 5s, then force kill survivors + cleanup
    setTimeout(() => {
      for (const [key, entry] of this.registry) {
        if (entry.alive && entry.process.exitCode === null) {
          const pid = entry.process.pid
          if (pid) {
            try {
              if (process.platform === 'win32') {
                spawn('taskkill', ['/pid', pid.toString(), '/T', '/F'], { shell: false })
              } else {
                process.kill(-pid, 'SIGKILL')
              }
            } catch {}
          }
        }
        // 统一清理(幂等:进程 exit handler 可能已经调过了,cleanedUp 标志兜底)
        this.cleanupEntry(entry)
      }
      this.registry.clear()
      this.requestIdToKey.clear()
    }, 5000)
  }
}

export const processRegistry = new ProcessRegistry()
