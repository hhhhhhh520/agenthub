import { execFileSync, spawn, type ChildProcess } from 'child_process'
import { isSessionCancelled, SessionCancelledError } from '@/lib/cancellation'
import { terminateProcessTreeConfirmed } from './process-tree'

function spawnDetachedTaskkill(args: string[]): void {
  try {
    const child = spawn('taskkill', args, { shell: false, windowsHide: true })
    child.once('error', () => { /* ignore missing/failed taskkill */ })
    child.unref?.()
  } catch { /* best effort */ }
}

export interface PendingPermissionResult {
  behavior: 'allow' | 'deny'
  updatedInput?: Record<string, unknown>
  message?: string
}

export interface ActivePermissionInfo {
  requestId: string
  agentId: string
  toolName: string
  toolInput: Record<string, unknown>
  ownerSessionId: string | null
  createdAt: number
}

export interface ExternalEntryHandlers {
  cancel?: () => void | Promise<void>
  permission?: (requestId: string, result: PendingPermissionResult) => boolean
}

export interface ExternalProcessConfig {
  workDir: string
  chatSessionId?: string
  sessionId?: string | null
  permissionMode?: string
}

interface ProcessEntry {
  process: ChildProcess
  sessionId: string | null
  lastActive: number
  alive: boolean
  state: 'idle' | 'working'
  workDir: string
  permissionMode: string
  cleanedUp: boolean
  ownerSessionId: string | null
  cancelled: boolean
  spawnedAt: number
  exitedAt?: number
  // P2-08: 父进程已退出但进程树终止未确认。entry 必须保留到后续
  // 确认成功；父进程 exit 或重复取消都不能把它当作“已确认退出”。
  terminationUnconfirmed: boolean
  // P2-08 Round 6: 同一 entry 的终止确认共享在途 Promise。第一次 taskkill 尚未
  // 回执时，第二次 stop/DELETE 必须等同一结果，不能走死父分支提前报成功。
  terminationInFlight?: Promise<boolean>
  cancelHandler?: () => void | Promise<void>
  cancelHandlerInvoked?: boolean
  permissionHandler?: (requestId: string, result: PendingPermissionResult) => boolean
  externalPermissionIds: Set<string>
}

const MAX_PROCESSES = 10
const IDLE_TIMEOUT_MS = 10 * 60 * 1000 // 10 minutes
// 3 minutes — LLM thinking 阶段无 stdout，外层 15min 兜底。
// 隐含契约：等待用户审批权限弹窗的时间也计入无数据时长，即用户最多有 3min 考虑时间
/**
 * Default ACP idle/no-output window. Raised from 3 min to 6 min after the
 * 2026-12-25 A/B eval showed free reasoning models can legitimately stay
 * silent longer than 3 min while reading specs/contracts.
 * `AGENTHUB_ACP_IDLE_TIMEOUT_MS` still overrides this per deployment/tests.
 */
export const NO_DATA_TIMEOUT_MS = 6 * 60 * 1000

// Use globalThis unconditionally so Next.js/Turbopack route bundles share one state
declare global {
  var __processRegistry: Map<string, ProcessEntry> | undefined
  var __processRegistryRequestIdToKey: Map<string, string> | undefined
  var __processRegistryActivePermissions: Map<string, ActivePermissionInfo> | undefined
  var __processRegistryCleanupTimer: ReturnType<typeof setInterval> | undefined
  var __processRegistryShutdownRegistered: boolean | undefined
}

class ProcessRegistry {
  private registry: Map<string, ProcessEntry>
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  // 反向索引：requestId -> registryKey，供 permission 路由按 requestId 精确投递
  private requestIdToKey: Map<string, string>
  private activePermissions: Map<string, ActivePermissionInfo>

  constructor() {
    if (!globalThis.__processRegistry) {
      globalThis.__processRegistry = new Map<string, ProcessEntry>()
    }
    this.registry = globalThis.__processRegistry

    if (!globalThis.__processRegistryRequestIdToKey) {
      globalThis.__processRegistryRequestIdToKey = new Map<string, string>()
    }
    this.requestIdToKey = globalThis.__processRegistryRequestIdToKey

    if (!globalThis.__processRegistryActivePermissions) {
      globalThis.__processRegistryActivePermissions = new Map<string, ActivePermissionInfo>()
    }
    this.activePermissions = globalThis.__processRegistryActivePermissions

    if (!globalThis.__processRegistryCleanupTimer) {
      this.cleanupTimer = setInterval(() => this.cleanupIdle(), 60_000)
      globalThis.__processRegistryCleanupTimer = this.cleanupTimer
    } else {
      this.cleanupTimer = globalThis.__processRegistryCleanupTimer
    }

    if (!globalThis.__processRegistryShutdownRegistered) {
      globalThis.__processRegistryShutdownRegistered = true
      process.on('SIGTERM', () => this.gracefulShutdown())
      process.on('SIGINT', () => this.gracefulShutdown())
      process.on('beforeExit', () => this.gracefulShutdown())
    }
  }

  /**
   * Register an adapter-owned ACP process for unified ownership, cancellation,
   * permission routing, and idle/shutdown cleanup.
   *
   * Each ACP turn uses a unique key (no process pooling), so the key itself is
   * stored directly without config hashing.
   */
  registerExternal(
    key: string,
    child: ChildProcess,
    config: ExternalProcessConfig,
    handlers: ExternalEntryHandlers = {},
  ): string {
    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      throw new SessionCancelledError(config.chatSessionId)
    }
    const entry = this.insertExternalEntry(key, child, config, handlers)

    if (config.chatSessionId && isSessionCancelled(config.chatSessionId)) {
      void this.terminateEntry(key, entry, { graceMs: 1_000, forceMs: 2_000 })
      throw new SessionCancelledError(config.chatSessionId)
    }
    return key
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
    config: ExternalProcessConfig,
    handlers: ExternalEntryHandlers = {},
  ): Promise<boolean> {
    const existing = this.registry.get(key)
    if (existing && existing.process !== child) {
      throw new Error(`External process key already registered: ${key}`)
    }
    const entry = existing || this.insertExternalEntry(key, child, config, handlers)
    return this.terminateEntry(key, entry, { graceMs: 1_000, forceMs: 2_000 })
  }

  private insertExternalEntry(
    key: string,
    child: ChildProcess,
    config: ExternalProcessConfig,
    handlers: ExternalEntryHandlers,
  ): ProcessEntry {
    if (this.registry.has(key)) {
      throw new Error(`External process key already registered: ${key}`)
    }
    const entry: ProcessEntry = {
      process: child,
      sessionId: config.sessionId || null,
      lastActive: Date.now(),
      alive: true,
      // External ACP processes are single-turn active runs, never idle pool members.
      state: 'working',
      workDir: config.workDir,
      permissionMode: config.permissionMode || 'default',
      cleanedUp: false,
      ownerSessionId: config.chatSessionId || null,
      cancelled: false,
      spawnedAt: Date.now(),
      terminationUnconfirmed: false,
      cancelHandler: handlers.cancel,
      permissionHandler: handlers.permission,
      externalPermissionIds: new Set(),
    }
    this.registry.set(key, entry)

    child.once('exit', () => {
      entry.alive = false
      entry.exitedAt = Date.now()
      this.cleanupEntry(entry)
      if (this.registry.get(key) === entry && !entry.cancelled) {
        this.registry.delete(key)
      }
    })

    return entry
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

  /** True if the session still owns an alive or termination-unconfirmed process. */
  hasTrackedProcessByOwnerSession(sessionId: string): boolean {
    for (const entry of this.registry.values()) {
      if (entry.ownerSessionId !== sessionId) continue
      if (entry.alive || entry.terminationUnconfirmed || !!entry.terminationInFlight) {
        return true
      }
    }
    return false
  }

  /** Keep an external ACP process out of the idle sweep while it is working. */
  touchExternal(key: string): void {
    const entry = this.registry.get(key)
    if (entry && entry.alive) entry.lastActive = Date.now()
  }

  registerExternalPermissionRequest(
    requestId: string,
    key: string,
    meta?: { agentId?: string; toolName?: string; toolInput?: Record<string, unknown> },
  ): void {
    const entry = this.registry.get(key)
    if (!entry) return
    entry.externalPermissionIds.add(requestId)
    this.requestIdToKey.set(requestId, key)
    this.activePermissions.set(requestId, {
      requestId,
      agentId: meta?.agentId || 'agent',
      toolName: meta?.toolName || 'Tool',
      toolInput: meta?.toolInput || {},
      ownerSessionId: entry.ownerSessionId,
      createdAt: Date.now(),
    })
  }

  clearExternalPermissionRequest(requestId: string): void {
    this.requestIdToKey.delete(requestId)
    this.activePermissions.delete(requestId)
    for (const entry of this.registry.values()) {
      entry.externalPermissionIds.delete(requestId)
    }
  }

  /** 返回指定聊天会话当前仍存活且待用户审批的权限请求，供页面刷新后无损恢复审批条。 */
  getPendingPermissionsByOwnerSession(chatSessionId: string): ActivePermissionInfo[] {
    if (!chatSessionId) return []
    const items: ActivePermissionInfo[] = []
    for (const entry of this.registry.values()) {
      if (!entry.alive || entry.cancelled || entry.cleanedUp) continue
      if (entry.ownerSessionId !== chatSessionId) continue
      for (const reqId of entry.externalPermissionIds) {
        const info = this.activePermissions.get(reqId)
        if (info) items.push(info)
      }
    }
    return items.sort((a, b) => a.createdAt - b.createdAt)
  }

  private cleanupEntry(entry: ProcessEntry): void {
    if (entry.cleanedUp) return
    entry.cleanedUp = true
    entry.alive = false

    for (const requestId of entry.externalPermissionIds) {
      this.requestIdToKey.delete(requestId)
      this.activePermissions.delete(requestId)
    }
    entry.externalPermissionIds.clear()
  }

  respondPermission(key: string, requestId: string, result: PendingPermissionResult): boolean {
    const entry = this.registry.get(key)
    if (!entry?.permissionHandler) return false
    const ok = entry.permissionHandler(requestId, result)
    if (ok) this.clearExternalPermissionRequest(requestId)
    return ok
  }

  /** 通过 requestId 响应权限请求，带 P3 #6 跨会话归属防伪造校验。 */
  respondPermissionByRequestId(
    requestId: string,
    result: PendingPermissionResult,
    expectedOwnerSessionId?: string,
  ): boolean {
    const key = this.requestIdToKey.get(requestId)
    if (!key) {
      console.warn(`[respondPermissionByRequestId] 未找到 requestId=${requestId} 的映射`)
      return false
    }
    const entry = this.registry.get(key)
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
    return this.respondPermission(key, requestId, result)
  }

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
      if (!entry.alive || entry.process.exitCode !== null) {
        done(true)
        return
      }
      timerRef.current = setTimeout(() => done(false), timeoutMs)
    })
  }

  /**
   * P2-08 + P0-1: Windows 上通过 taskkill /T /F 确认存活进程树退出。
   * 返回三态：
   * - 'confirmed': taskkill 退出码 0（OS 级确认根进程与全部存活后代已终止）
   * - 'not_found': force 阶段 taskkill 返回 128 且根进程已退出（需改走带创建时间窗口的孤儿后代扫查，禁止再对死 PID 盲打 taskkill）
   * - 'failed': 其他非 0 退出码 / 超时 / spawn 失败（必须置 terminationUnconfirmed）
   */
  private signalProcessTreeAndConfirm(
    entry: ProcessEntry,
    force: boolean,
    timeoutMs: number,
  ): Promise<'confirmed' | 'not_found' | 'failed'> {
    const pid = entry.process.pid
    if (!pid || process.platform !== 'win32') {
      this.signalProcessTree(entry, force)
      return Promise.resolve('confirmed')
    }

    return new Promise<'confirmed' | 'not_found' | 'failed'>((resolve) => {
      let settled = false
      const timerRef: { current?: ReturnType<typeof setTimeout> } = {}
      let child: ReturnType<typeof spawn> | undefined
      const done = (outcome: 'confirmed' | 'not_found' | 'failed') => {
        if (settled) return
        settled = true
        if (timerRef.current) clearTimeout(timerRef.current)
        if (child) {
          child.removeListener('error', onError)
          child.removeListener('exit', onExit)
        }
        resolve(outcome)
      }
      const onError = () => done('failed')
      const onExit = (code: number | null) => {
        if (code === 0) {
          done('confirmed')
          return
        }
        // Windows taskkill returns 128 when the target PID has already exited.
        if (force && code === 128 && (!entry.alive || entry.process.exitCode !== null)) {
          done('not_found')
          return
        }
        done('failed')
      }

      try {
        child = spawn('taskkill', ['/pid', pid.toString(), '/T', ...(force ? ['/F'] : [])], {
          shell: false,
          windowsHide: true,
        })
      } catch {
        try { entry.process.kill(force ? 'SIGKILL' : 'SIGTERM') } catch {}
        done('failed')
        return
      }
      child.once('error', onError)
      child.once('exit', onExit)
      timerRef.current = setTimeout(() => {
        try { child?.kill('SIGKILL') } catch {}
        done('failed')
      }, timeoutMs)
    })
  }

  private async confirmOrphanDescendantsExited(entry: ProcessEntry): Promise<boolean> {
    const pid = entry.process.pid
    if (!pid || process.platform !== 'win32') return true
    return terminateProcessTreeConfirmed(pid, {
      spawnedAt: entry.spawnedAt,
      exitedAt: entry.exitedAt,
    })
  }

  /** Ask an adapter-owned process to cancel by protocol before OS termination. */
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
        spawnDetachedTaskkill(['/pid', pid.toString(), '/T', ...(force ? ['/F'] : [])])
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
      if (entry.terminationUnconfirmed) {
        // Root already exited: never re-run `taskkill /pid <deadPid>` (returns 128
        // forever and risks killing an unrelated process after PID reuse).
        const treeConfirmed = await this.confirmOrphanDescendantsExited(entry)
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

    // Phase 1 (grace): On Windows, `taskkill /T` without `/F` always returns 128 on
    // `windowsHide: true` console children, so rely on protocol cancel + stdin EOF
    // during grace and reserve `taskkill /T /F` for the force phase.
    try { entry.process.stdin?.end() } catch { /* already closed */ }
    let exited: boolean
    let treeConfirmed: boolean

    if (process.platform === 'win32') {
      exited = await this.waitForProcessExit(entry, graceMs)
      treeConfirmed = exited ? await this.confirmOrphanDescendantsExited(entry) : false
    } else {
      const [graceExited, graceStatus] = await Promise.all([
        this.waitForProcessExit(entry, graceMs),
        this.signalProcessTreeAndConfirm(entry, false, graceMs),
      ])
      exited = graceExited
      treeConfirmed = graceStatus === 'confirmed'
    }

    if (!exited || !treeConfirmed) {
      if (exited) {
        // Parent exited during grace, only descendant verification still pending.
        treeConfirmed = await this.confirmOrphanDescendantsExited(entry)
      } else {
        const [forceExited, forceStatus] = await Promise.all([
          this.waitForProcessExit(entry, forceMs),
          this.signalProcessTreeAndConfirm(entry, true, forceMs),
        ])
        exited = forceExited
        if (forceStatus === 'confirmed') {
          treeConfirmed = true
        } else if (forceStatus === 'not_found' && exited) {
          // Root exited just as force taskkill started; confirm no orphan descendants remain.
          treeConfirmed = await this.confirmOrphanDescendantsExited(entry)
        } else {
          treeConfirmed = false
        }
      }
    }

    if (exited && treeConfirmed) {
      entry.terminationUnconfirmed = false
      this.cleanupEntry(entry)
      if (this.registry.get(key) === entry) this.registry.delete(key)
      return true
    }

    entry.terminationUnconfirmed = true
    console.warn(
      `[ProcessRegistry ${key}] terminateEntry: unconfirmed after ${graceMs + forceMs}ms ` +
      `(parentExited=${exited}, treeConfirmed=${treeConfirmed})`,
    )
    return false
  }

  /** Terminate a single registered entry by key and await process-tree confirmation. */
  async terminateByKey(
    key: string,
    opts?: { graceMs?: number; forceMs?: number },
  ): Promise<boolean> {
    const entry = this.registry.get(key)
    if (!entry) return true
    return this.terminateEntry(key, entry, opts)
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

  /** 按 (chat session, task worktree) 精确取消并回收任务级 ACP 进程树。 */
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

  killEntry(key: string): void {
    const exact = this.registry.get(key)
    if (exact) {
      this.killEntryIfCurrent(key, exact)
      return
    }
    for (const [entryKey, entry] of this.registry) {
      if (entryKey.startsWith(key + ':')) {
        this.killEntryIfCurrent(entryKey, entry)
      }
    }
  }

  private killEntryIfCurrent(key: string, expectedEntry: ProcessEntry): void {
    if (this.registry.get(key) !== expectedEntry) return

    this.cleanupEntry(expectedEntry)

    const pid = expectedEntry.process.pid
    if (pid) {
      if (process.platform === 'win32') {
        spawnDetachedTaskkill(['/pid', pid.toString(), '/T', '/F'])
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

  async gracefulKillEntry(key: string, graceMs = 5_000): Promise<void> {
    const entry = this.registry.get(key)
    if (!entry || !entry.alive) {
      if (!entry) {
        console.warn(`[ProcessRegistry] gracefulKillEntry: key miss for key="${key}"`)
      }
      return
    }
    await this.invokeCancelHandler(entry)
    const pid = entry.process.pid
    if (!pid) {
      this.killEntryIfCurrent(key, entry)
      return
    }

    // Phase 1: 优雅关闭（Windows 隐藏控制台进程无 /F 的 taskkill 必败，改用 stdin EOF 等待退出）
    try { entry.process.stdin?.end() } catch {}
    if (process.platform !== 'win32') {
      try { process.kill(-pid, 'SIGTERM') } catch {}
    }
    await this.waitForProcessExit(entry, graceMs)

    // Phase 2: 强制杀
    if (entry.alive) {
      this.killEntryIfCurrent(key, entry)
    }
  }

  cleanupIdle(): void {
    const now = Date.now()
    for (const [key, entry] of this.registry) {
      if (entry.cancelled || entry.terminationUnconfirmed) continue
      if (!entry.alive || entry.process.exitCode !== null) {
        this.killEntryIfCurrent(key, entry)
        continue
      }
      if (entry.state === 'idle' && now - entry.lastActive > IDLE_TIMEOUT_MS) {
        this.killEntryIfCurrent(key, entry)
      }
    }

    const overflow = this.registry.size - MAX_PROCESSES
    if (overflow > 0) {
      // Never evict active working ACP turns when pool size exceeds MAX_PROCESSES.
      const candidates = Array.from(this.registry.entries())
        .filter(([, entry]) => entry.state !== 'working' && !entry.cancelled && !entry.terminationUnconfirmed)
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

    for (const [, entry] of this.registry) {
      if (!entry.alive || entry.process.exitCode !== null) continue
      const pid = entry.process.pid
      if (pid) {
        if (process.platform === 'win32') {
          try {
            execFileSync('taskkill', ['/pid', pid.toString(), '/T', '/F'], {
              timeout: 2_000,
              stdio: 'ignore',
              windowsHide: true,
            })
          } catch {
            spawnDetachedTaskkill(['/pid', pid.toString(), '/T', '/F'])
          }
        } else {
          try { process.kill(-pid, 'SIGTERM') } catch {}
        }
      }
      this.cleanupEntry(entry)
    }

    if (process.platform === 'win32') {
      this.registry.clear()
      this.requestIdToKey.clear()
      return
    }

    const timer = setTimeout(() => {
      for (const [, entry] of this.registry) {
        if (entry.alive && entry.process.exitCode === null) {
          const pid = entry.process.pid
          if (pid) {
            try { process.kill(-pid, 'SIGKILL') } catch {}
          }
        }
        this.cleanupEntry(entry)
      }
      this.registry.clear()
      this.requestIdToKey.clear()
    }, 5000)
    timer.unref?.()
  }
}

export const processRegistry = new ProcessRegistry()
