import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { Readable, Writable } from 'stream'
import * as acp from '@agentclientprotocol/sdk'

import { isSessionCancelled, SessionCancelledError, throwIfSessionCancelled } from '@/lib/cancellation'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'
import { toAcpMcpServers } from '@/lib/mcp-config'
import type { AgentAdapter, AdapterConfig, AgentTask, StreamChunk } from './types'
import { processRegistry, NO_DATA_TIMEOUT_MS, type ExternalProcessConfig } from './process-registry'
import { buildAcpLaunchSpec, buildClaudeSessionMeta, type AcpLaunchSpec } from './acp-agents'
import { acpSessionIdForResume, encodeAcpResumeId } from './resume-id'
import { terminateProcessTree } from './process-tree'
import {
  AcpChildExitError,
  AcpTimeoutError,
  applySessionModeWithRetry,
  noteToolUpdateSideEffect,
  summarizeToolInput,
  textOfContent,
  withTimeout,
} from './acp-support'

type QueueItem =
  | { kind: 'update'; update: acp.SessionUpdate }
  | { kind: 'chunk'; chunk: StreamChunk }
  | { kind: 'stop'; response: acp.PromptResponse }
  | { kind: 'error'; error: unknown }

interface PendingAcpPermission {
  resolve: (response: acp.RequestPermissionResponse) => void
  options: acp.PermissionOption[]
  toolTitle: string
}

const MAX_ACP_START_RETRIES = 2
const MAX_ACP_PROMPT_RETRIES = 2
const MAX_ACP_IDLE_RETRIES = 1

/**
 * Unified ACP v1 client for OpenCode / Claude Code / Codex.
 *
 * One adapter instance owns one agent process for one task turn. The process
 * is registered with ProcessRegistry before initialize so stop/delete can kill
 * it during the handshake. The adapter is the only reader of ACP stdout.
 */
export class AcpAdapter implements AgentAdapter {
  private config: AdapterConfig | null = null
  private launch: AcpLaunchSpec | null = null
  private child: ChildProcess | null = null
  private connection: acp.ClientConnection | null = null
  private registryKey: string | null = null
  private effectiveRegistryKey: string | null = null
  private initializeResult: acp.InitializeResponse | null = null
  private sessionId: string | null = null
  private sessionConfigOptions: acp.SessionConfigOption[] = []
  private systemPromptDelivery: 'system' | 'user' = 'system'
  private appliedModel: string | null = null
  private appliedMode: string | null = null
  private replaying = false
  private replayUpdates = 0
  private activePrompt = false
  private hadSideEffect = false
  private readOnlyToolCallIds = new Set<string>()
  private closing = false
  private stderr = ''
  private exitError: Error | null = null
  private queue: QueueItem[] = []
  private queueWaiters: Array<(item: QueueItem) => void> = []
  private pendingPermissions = new Map<string, PendingAcpPermission>()
  private readonly idleTimeoutMs = Number(process.env.AGENTHUB_ACP_IDLE_TIMEOUT_MS) || NO_DATA_TIMEOUT_MS
  private lastUpdateType = 'none'
  private lastUpdateAt = 0

  async connect(config: AdapterConfig): Promise<void> {
    let retryCount = 0
    for (;;) {
      try {
        await this.connectOnce(config)
        return
      } catch (err) {
        if (
          err instanceof AcpChildExitError
          && !/ENOENT/.test(err.message)
          && retryCount < MAX_ACP_START_RETRIES
          && !isSessionCancelled(config.chatSessionId || '')
        ) {
          retryCount++
          console.warn(`[acp] initialize failed before handshake, retrying (${retryCount}/${MAX_ACP_START_RETRIES})`)
          await new Promise(resolve => setTimeout(resolve, 500 * (2 ** (retryCount - 1))))
          this.resetForReconnect()
          continue
        }
        throw err
      }
    }
  }

  private async connectOnce(config: AdapterConfig): Promise<void> {
    // A stopped session must not spawn anything: registerExternal would reject
    // after spawn and the child would stay untracked, so Stop could not find it.
    throwIfSessionCancelled(config.chatSessionId)
    this.config = config
    const workDir = config.workDir
    if (workDir && !existsSync(workDir)) {
      // Structured decision calls use a dedicated temp analysis directory that
      // may not exist yet. Project directories are still validated below.
      mkdirSync(workDir, { recursive: true })
    }
    if (!workDir || !existsSync(workDir)) {
      throw new Error(`ACP 工作目录不存在：${workDir || '(empty)'}`)
    }
    this.launch = buildAcpLaunchSpec(config.platform, {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
      permissionMode: config.permissionMode,
      allowedTools: config.allowedTools,
      disallowedTools: config.disallowedTools,
      systemPrompt: config.systemPrompt,
    })

    const child = spawn(this.launch.command, this.launch.args, {
      cwd: workDir,
      env: buildSanitizedChildEnv(this.launch.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stderr?.on('data', chunk => {
      this.stderr += chunk.toString()
      if (this.stderr.length > 16_000) this.stderr = this.stderr.slice(-16_000)
    })
    child.once('error', err => {
      this.exitError = new AcpChildExitError(`ACP 进程启动失败 (${this.launch?.command || 'unknown'}): ${err.message}`)
      this.cancelPendingPermissions('ACP 进程启动失败')
      if (this.activePrompt) this.pushQueue({ kind: 'error', error: this.exitError })
      try { child.stdin?.destroy() } catch { /* ignore */ }
      try { child.stdout?.destroy() } catch { /* ignore */ }
    })
    child.once('exit', (code, signal) => {
      if (!this.exitError) {
        const message = `ACP 进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}${this.stderr ? `: ${this.stderr.slice(-1200)}` : ''}`
        this.exitError = new AcpChildExitError(message)
      }
      this.cancelPendingPermissions('ACP 进程已退出')
      if (this.activePrompt) this.pushQueue({ kind: 'error', error: this.exitError })
    })

    const processConfig: ExternalProcessConfig = {
      workDir,
      sessionId: config.sessionId || null,
      permissionMode: config.permissionMode,
      chatSessionId: config.chatSessionId,
    }
    const baseKey = `acp:${config.chatSessionId || 'default'}:${config.agentId || 'default'}:${workDir}:${randomUUID()}`
    this.registryKey = baseKey

    try {
      this.effectiveRegistryKey = processRegistry.registerExternal(baseKey, child, processConfig, {
        cancel: () => this.cancelByProtocol(),
        permission: (requestId, result) => this.resolvePermission(requestId, result),
      })

      const input = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>
      const output = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
      const stream = acp.ndJsonStream(input, output)

      this.connection = acp.client({ name: 'AgentHub' })
        .onRequest(acp.methods.client.session.requestPermission, ctx => this.handlePermission(ctx.params))
        .onNotification(acp.methods.client.session.update, ctx => {
          this.handleSessionUpdate(ctx.params)
        })
        .connect(stream)

      this.initializeResult = await withTimeout(
        this.connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'AgentHub', version: '0.1.0' },
        }),
        60_000,
        'ACP initialize',
      )

      if (this.initializeResult.protocolVersion !== 1) {
        throw new Error(`ACP 协议版本不兼容：期望 1，实际 ${this.initializeResult.protocolVersion}`)
      }
    } catch (err) {
      const registered = !!this.effectiveRegistryKey
      await this.close()
      if (!registered) {
        // registerExternal rejected before inserting an entry (cancel/spawn
        // race). Adopt the child so termination confirms the process tree and
        // keeps an unconfirmed entry for Stop retry.
        await this.terminateUnregisteredChild(baseKey, child, processConfig)
      }
      throw this.decorateError(err)
    }
  }

  getRegistryKey(): string {
    return this.effectiveRegistryKey || this.registryKey || ''
  }

  async *send(task: AgentTask): AsyncIterable<StreamChunk> {
    if (!this.connection || !this.config) throw new Error('ACP adapter is not connected')
    let retryCount = 0
    let idleRetryCount = 0

    for (;;) {
      this.queue = []
      this.queueWaiters = []
      this.exitError = null
      this.hadSideEffect = false
      this.readOnlyToolCallIds.clear()
      this.lastUpdateType = 'none'
      this.lastUpdateAt = Date.now()

      try {
        await this.ensureSession(task.systemPrompt)
        const sessionId = this.sessionId!
        const resumeId = encodeAcpResumeId(this.config.platform, this.config.workDir!, sessionId)
        // A pre-side-effect retry resumes the same ACP session instead of
        // silently starting a new conversation.
        this.config.sessionId = resumeId
        yield { type: 'session', content: resumeId }

        const prompt = await this.buildPromptBlocks(task)
        this.activePrompt = true
        void this.connection.agent
          .request(acp.methods.agent.session.prompt, { sessionId, prompt })
          .then(response => this.pushQueue({ kind: 'stop', response }))
          .catch(error => this.pushQueue({ kind: 'error', error }))

        for (;;) {
          if (isSessionCancelled(this.config.chatSessionId || '')) {
            await this.cancelByProtocol()
            throw new Error('ACP prompt cancelled: session stop requested')
          }
          const item = await this.nextQueueItem()
          if (item.kind === 'error') throw this.decorateError(await this.resolveChildError(item.error))
          if (item.kind === 'chunk') {
            yield item.chunk
            continue
          }
          if (item.kind === 'stop') {
            if (item.response.stopReason === 'cancelled') {
              throw new Error('ACP prompt cancelled')
            }
            if (item.response.stopReason !== 'end_turn') {
              // max_tokens / max_turn_requests mean the answer was cut off;
              // refusal is not a deliverable. Never let partial output become a
              // completed task result.
              throw new Error(`ACP stopped before a complete answer: ${item.response.stopReason}`)
            }
            yield { type: 'status', content: `completed:${item.response.stopReason}` }
            return
          }
          const chunk = this.mapUpdate(item.update)
          if (chunk) yield chunk
        }
      } catch (err) {
        const notCancelled = !isSessionCancelled(this.config.chatSessionId || '')
        const retryCrash = err instanceof AcpChildExitError
          && !this.hadSideEffect
          && retryCount < MAX_ACP_PROMPT_RETRIES
          && notCancelled
        const retryIdle = err instanceof AcpTimeoutError
          && !this.hadSideEffect
          && idleRetryCount < MAX_ACP_IDLE_RETRIES
          && notCancelled
        if (retryCrash || retryIdle) {
          if (retryIdle) idleRetryCount++
          else retryCount++
          const retryNo = retryCount + idleRetryCount
          yield {
            type: 'status',
            content: retryIdle ? 'idle timeout before side effects, retrying...' : 'process crashed before side effects, retrying...',
            data: { retry: retryNo },
          }
          await new Promise(resolve => setTimeout(resolve, 500 * (2 ** (retryNo - 1))))
          await this.restartForRetry()
          continue
        }
        throw err
      } finally {
        this.activePrompt = false
      }
    }
  }

  /** Reconnect the same adapter after a crash that happened before any tool call. */
  private async restartForRetry(): Promise<void> {
    const config = this.config!
    await this.close()
    this.resetForReconnect()
    await this.connect(config)
  }

  private resetForReconnect(): void {
    this.closing = false
    this.sessionId = null
    this.initializeResult = null
    this.exitError = null
    this.stderr = ''
    this.queue = []
    this.queueWaiters = []
    this.pendingPermissions.clear()
    this.appliedModel = null
    this.appliedMode = null
    this.replaying = false
    this.replayUpdates = 0
    this.activePrompt = false
    this.hadSideEffect = false
    this.readOnlyToolCallIds.clear()
    this.lastUpdateType = 'none'
    this.lastUpdateAt = 0
    this.registryKey = null
    this.effectiveRegistryKey = null
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.cancelPendingPermissions('连接关闭')

    try {
      if (this.connection && this.sessionId && this.supportsClose()) {
        await withTimeout(
          this.connection.agent.request(acp.methods.agent.session.close, { sessionId: this.sessionId }),
          2_000,
          'ACP session/close',
        ).catch(() => {})
      }
    } catch { /* best effort */ }

    try { this.connection?.close() } catch { /* already closed */ }
    try { this.child?.stdin?.end() } catch { /* already closed */ }

    await new Promise(resolve => setTimeout(resolve, 400))
    if (this.child && this.child.exitCode !== null && this.child.pid) {
      // The root can exit normally while plugin/MCP/agent-spawned children
      // survive. taskkill /T on a dead root no longer reaches them, so scan the
      // retained ParentProcessId links before releasing the worktree.
      await terminateProcessTree(this.child.pid)
    }
    const unconfirmed = this.effectiveRegistryKey
      ? processRegistry.isTerminationUnconfirmed(this.effectiveRegistryKey)
      : false
    // Keep registry entry if termination is unconfirmed so later stop/delete can retry.
    if (unconfirmed) {
      console.warn('[acp] termination still unconfirmed; keeping registry entry for retry')
    } else {
      if (this.child && this.child.exitCode === null && this.effectiveRegistryKey) {
        processRegistry.killEntry(this.effectiveRegistryKey)
      }
      if (this.child && this.effectiveRegistryKey) {
        processRegistry.unregisterExternal(this.effectiveRegistryKey, this.child)
      }
    }
    this.connection = null
    this.child = null
  }

  /** Adopt unregistered child into registry so taskkill confirmation & retry stay unified. */
  private async terminateUnregisteredChild(
    baseKey: string,
    child: ChildProcess,
    processConfig: ExternalProcessConfig,
  ): Promise<void> {
    if (child.exitCode !== null || !child.pid) return
    console.warn(`[acp] terminating unregistered child pid=${child.pid}`)
    let confirmed = false
    try {
      confirmed = await processRegistry.terminateUnregistered(baseKey, child, processConfig, {
        cancel: () => this.cancelByProtocol(),
        permission: (requestId, result) => this.resolvePermission(requestId, result),
      })
    } catch (err) {
      console.warn(`[acp] unregistered child termination failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!confirmed) console.warn('[acp] unregistered child termination unconfirmed; Stop will retry')
  }

  // ── Session setup ──────────────────────────────────────────────────────

  private async ensureSession(systemPrompt?: string): Promise<void> {
    if (this.sessionId) return
    const config = this.config!
    const capabilities = this.initializeResult?.agentCapabilities as {
      loadSession?: boolean
      sessionCapabilities?: {
        resume?: unknown
        close?: unknown
        systemPrompt?: { mode?: { override?: unknown } }
      }
    } | undefined

    const systemPromptSupported = !!capabilities?.sessionCapabilities?.systemPrompt
    const canSendSystemPrompt = systemPromptSupported && !!systemPrompt
    this.systemPromptDelivery = canSendSystemPrompt ? 'system' : 'user'

    const baseRequest: acp.NewSessionRequest = {
      cwd: config.workDir!,
      mcpServers: toAcpMcpServers(config.mcpConfig),
      ...(config.platform === 'claude-code' ? { _meta: buildClaudeSessionMeta(config) } : {}),
      ...(canSendSystemPrompt
        ? { systemPrompt: { mode: 'append' as const, content: [{ type: 'text' as const, text: systemPrompt! }] } }
        : {}),
    }

    const resumeId = acpSessionIdForResume(config.sessionId || null, config.platform, config.workDir!)
    let response: acp.NewSessionResponse | acp.LoadSessionResponse | acp.ResumeSessionResponse | null = null

    try {
      if (resumeId && capabilities?.sessionCapabilities?.resume) {
        response = await withTimeout(
          this.connection!.agent.request(acp.methods.agent.session.resume, {
            ...baseRequest,
            sessionId: resumeId,
          }),
          60_000,
          'ACP session/resume',
        )
      } else if (resumeId && capabilities?.loadSession) {
        this.replaying = true
        try {
          response = await withTimeout(
            this.connection!.agent.request(acp.methods.agent.session.load, {
              ...baseRequest,
              sessionId: resumeId,
            }),
            60_000,
            'ACP session/load',
          )
        } finally {
          this.replaying = false
        }
      } else {
        response = await withTimeout(
          this.connection!.agent.request(acp.methods.agent.session.new, baseRequest),
          60_000,
          'ACP session/new',
        )
      }
    } catch (err) {
      throw this.decorateError(await this.resolveChildError(err))
    }

    const usedResume = !!resumeId && (!!capabilities?.sessionCapabilities?.resume || !!capabilities?.loadSession)
    this.sessionId = ('sessionId' in (response || {}) && (response as { sessionId?: string }).sessionId)
      ? (response as { sessionId: string }).sessionId
      : (usedResume ? resumeId : null)
    if (!this.sessionId) throw new Error('ACP session creation returned no sessionId')
    this.sessionConfigOptions = ('configOptions' in (response || {}) && (response as { configOptions?: acp.SessionConfigOption[] }).configOptions) || []

    await this.applyModel(this.launch?.defaultModel || config.model)
    await this.applyMode(config.permissionMode)
  }

  private async applyModel(model?: string): Promise<void> {
    if (!model || !this.connection || !this.sessionId) return
    const option = this.sessionConfigOptions.find(o =>
      (o as { category?: string }).category === 'model' || (o as { id?: string }).id === 'model',
    ) as { id?: string; options?: Array<{ value: string }> } | undefined
    const values = option?.options?.map(o => o.value) || []
    if (!option?.id || values.length === 0) {
      this.appliedModel = null
      return
    }
    if (!values.includes(model)) {
      console.warn(`[acp] model "${model}" 不在 ${this.config?.platform} 的可用模型列表中，使用默认模型`)
      this.appliedModel = null
      return
    }
    try {
      await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: this.sessionId,
        configId: option.id,
        value: model,
      })
      this.appliedModel = model
    } catch (err) {
      console.warn(`[acp] 设置模型失败：${err instanceof Error ? err.message : String(err)}`)
      this.appliedModel = null
    }
  }

  private async applyMode(permissionMode?: string): Promise<void> {
    if (!this.connection || !this.sessionId) return
    const platform = this.config?.platform
    const requested = permissionMode === 'auto' ? 'auto' : 'default'
    let modeId: string | null = null
    if (platform === 'opencode' && this.launch?.agentMode) {
      modeId = this.launch.agentMode
    } else if (platform === 'claude-code') {
      modeId = requested === 'default' ? 'default' : 'acceptEdits'
    } else if (platform === 'codex') {
      // read-only still allows edits after the user approves each permission
      // request. workspace-write auto-approves in-workspace writes, which made
      // Codex the only assistant without per-write confirmation.
      modeId = requested === 'default' ? 'read-only' : 'agent'
    }
    if (!modeId) return
    const ok = await applySessionModeWithRetry({
      platform,
      modeId,
      requestSetMode: () => this.connection!.agent.request(acp.methods.agent.session.setMode, {
        sessionId: this.sessionId!,
        modeId,
      }),
    })
    if (ok) this.appliedMode = modeId
  }

  // ── Prompt / updates ───────────────────────────────────────────────────

  private async buildPromptBlocks(task: AgentTask): Promise<acp.ContentBlock[]> {
    const blocks: acp.ContentBlock[] = []
    const systemPrefix = this.systemPromptDelivery === 'user' && task.systemPrompt
      ? `[角色设定]\n${task.systemPrompt}\n\n---\n\n`
      : ''
    blocks.push({ type: 'text', text: `${systemPrefix}${task.prompt}` })

    const nonImage = (task.attachments || []).filter(a => !a.mimeType.startsWith('image/'))
    if (nonImage.length > 0) {
      const list = nonImage.map(a => `- ${a.filename} (${a.path})`).join('\n')
      blocks.push({ type: 'text', text: `用户附带了以下文件，请使用工具读取：\n${list}` })
    }
    for (const attachment of (task.attachments || []).filter(a => a.mimeType.startsWith('image/'))) {
      try {
        blocks.push({
          type: 'image',
          data: readFileSync(attachment.path).toString('base64'),
          mimeType: attachment.mimeType,
        })
      } catch {
        // Missing attachment is not fatal; the prompt still proceeds.
      }
    }
    return blocks
  }

  private handleSessionUpdate(notification: acp.SessionNotification): void {
    if (!this.sessionId || notification.sessionId !== this.sessionId) return
    if (this.replaying) {
      this.replayUpdates++
      return
    }
    if (notification.update.sessionUpdate === 'tool_call' || notification.update.sessionUpdate === 'tool_call_update') {
      if (noteToolUpdateSideEffect(notification.update, this.readOnlyToolCallIds)) this.hadSideEffect = true
    }
    this.pushQueue({ kind: 'update', update: notification.update })
    if (this.effectiveRegistryKey) processRegistry.touchExternal(this.effectiveRegistryKey)
  }

  private mapUpdate(update: acp.SessionUpdate): StreamChunk | null {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textOfContent(update.content)
        if (!text) return null
        // Claude Code plugins (e.g. mempalace) append a "Notice:" block after
        // the answer. It is UI chrome, not task output; keeping it would put
        // text after `VERIFY_RESULT: PASS` and fail the strict final-line gate.
        if (/^\s*(?:>\s*)?(?:\*\*)?Notice(?:\*\*)?:/i.test(text)) {
          return { type: 'status', content: 'plugin_notice' }
        }
        return { type: 'text', content: text }
      }
      case 'agent_thought_chunk': {
        const text = textOfContent(update.content)
        return text ? { type: 'thinking', content: text } : null
      }
      case 'tool_call': {
        const rawInput = summarizeToolInput(update)
        return {
          type: 'tool_use',
          content: update.title || update.kind || 'tool',
          data: { toolName: update.title || update.kind || 'tool', toolInput: rawInput },
        }
      }
      case 'tool_call_update': {
        const text = (update.content || [])
          .map(block => block.type === 'content' && block.content.type === 'text' ? block.content.text : '')
          .filter(Boolean)
          .join('\n')
        return {
          type: 'tool_result',
          content: text || update.status || 'tool update',
          data: { toolName: update.title || update.kind || 'tool' },
        }
      }
      case 'plan': {
        const entries = (update.entries || []).map(e => `- [${e.status}] ${e.content}`).join('\n')
        return entries ? { type: 'status', content: `plan\n${entries}` } : null
      }
      case 'current_mode_update':
        return { type: 'status', content: `mode:${update.currentModeId}` }
      case 'session_info_update':
        return update.title ? { type: 'status', content: `title:${update.title}` } : null
      default:
        return null
    }
  }

  // ── Permissions ────────────────────────────────────────────────────────

  private handlePermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    if (!this.sessionId || params.sessionId !== this.sessionId) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    this.hadSideEffect = true
    const toolTitle = params.toolCall.title || params.toolCall.kind || 'tool'
    const toolInput = summarizeToolInput(params.toolCall)
    // No explicit mode means a background/structured call with no permission
    // UI. Match legacy headless behavior: reject asks instead of waiting for a
    // response that cannot arrive.
    if (this.config?.permissionMode === undefined) {
      const rejectOnce = params.options.find(option => option.kind === 'reject_once')
      this.emit({
        type: 'permission_cancel',
        content: '后台调用未启用交互权限，已自动拒绝',
        data: { toolName: toolTitle, toolInput },
      })
      return Promise.resolve(rejectOnce
        ? { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } }
        : { outcome: { outcome: 'cancelled' } })
    }
    // Auto mode is the explicit opt-out of per-call confirmation. Select a
    // one-time allow only; never silently upgrade to allow_always.
    if (this.config?.permissionMode === 'auto') {
      const allowOnce = params.options.find(option => option.kind === 'allow_once')
      if (allowOnce) {
        return Promise.resolve({
          outcome: { outcome: 'selected', optionId: allowOnce.optionId },
        })
      }
    }
    const requestId = `acp-${randomUUID()}`
    let resolvePermissionResponse!: (response: acp.RequestPermissionResponse) => void
    const responsePromise = new Promise<acp.RequestPermissionResponse>(resolve => {
      resolvePermissionResponse = resolve
    })
    this.pendingPermissions.set(requestId, {
      resolve: response => {
        this.pendingPermissions.delete(requestId)
        processRegistry.clearExternalPermissionRequest(requestId)
        resolvePermissionResponse(response)
      },
      options: params.options,
      toolTitle,
    })
    if (this.effectiveRegistryKey) processRegistry.registerExternalPermissionRequest(requestId, this.effectiveRegistryKey)

    this.emit({
      type: 'permission_request',
      content: '',
      data: {
        requestId,
        toolName: toolTitle,
        toolInput: summarizeToolInput(params.toolCall),
      },
    })

    const timeout = setTimeout(() => {
      const pending = this.pendingPermissions.get(requestId)
      if (!pending) return
      this.pendingPermissions.delete(requestId)
      processRegistry.clearExternalPermissionRequest(requestId)
      this.emitPermissionCancel(requestId)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }, NO_DATA_TIMEOUT_MS)

    return responsePromise.finally(() => clearTimeout(timeout))
  }

  private resolvePermission(
    requestId: string,
    result: { behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; message?: string },
  ): boolean {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) return false
    const wanted = result.behavior === 'allow' ? 'allow_once' : 'reject_once'
    const option = pending.options.find(o => o.kind === wanted)
    if (!option) {
      this.emit({
        type: 'error',
        content: `该助手未提供 ${wanted} 选项，已取消本次请求（不会自动选择 always）`,
      })
      pending.resolve({ outcome: { outcome: 'cancelled' } })
      return true
    }
    pending.resolve({
      outcome: { outcome: 'selected', optionId: option.optionId },
    })
    return true
  }

  private cancelPendingPermissions(reason: string): void {
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      this.pendingPermissions.delete(requestId)
      processRegistry.clearExternalPermissionRequest(requestId)
      this.emitPermissionCancel(requestId, reason)
      pending.resolve({ outcome: { outcome: 'cancelled' } })
    }
  }

  private emitPermissionCancel(requestId: string, reason = 'cancelled'): void {
    this.emit({ type: 'permission_cancel', content: reason, data: { requestId } })
  }

  private async cancelByProtocol(): Promise<void> {
    if (!this.connection || !this.sessionId) return
    this.cancelPendingPermissions('会话停止')
    try {
      await withTimeout(
        this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId }),
        500,
        'ACP session/cancel',
      )
    } catch { /* the registry terminates the process next */ }
  }

  // ── Queue / helpers ────────────────────────────────────────────────────

  private recordQueueItem(item: QueueItem): void {
    this.lastUpdateAt = Date.now()
    if (item.kind === 'chunk') this.lastUpdateType = `chunk:${item.chunk.type}`
    else if (item.kind === 'update') this.lastUpdateType = `update:${item.update.sessionUpdate}`
    else this.lastUpdateType = item.kind
  }

  private pushQueue(item: QueueItem): void {
    this.recordQueueItem(item)
    const waiter = this.queueWaiters.shift()
    if (waiter) waiter(item)
    else this.queue.push(item)
  }

  private nextQueueItem(): Promise<QueueItem> {
    const item = this.queue.shift()
    if (item) {
      this.recordQueueItem(item)
      return Promise.resolve(item)
    }
    return new Promise<QueueItem>((resolve, reject) => {
      let settled = false
      const handler = (candidate: QueueItem) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(candidate)
      }
      const timer = setTimeout(async () => {
        if (settled) return
        settled = true
        const index = this.queueWaiters.indexOf(handler)
        if (index >= 0) this.queueWaiters.splice(index, 1)
        const silentMs = this.lastUpdateAt > 0 ? Math.max(0, Date.now() - this.lastUpdateAt) : this.idleTimeoutMs
        await this.cancelByProtocol()
        reject(new AcpTimeoutError(`ACP 无输出超过 ${this.idleTimeoutMs}ms（lastUpdate=${this.lastUpdateType}, idle=${silentMs}ms）`))
      }, this.idleTimeoutMs)
      this.queueWaiters.push(handler)
    })
  }

  private emit(chunk: StreamChunk): void {
    this.pushQueue({ kind: 'chunk', chunk })
  }

  private supportsClose(): boolean {
    const caps = this.initializeResult?.agentCapabilities as {
      sessionCapabilities?: { close?: unknown }
    } | undefined
    return !!caps?.sessionCapabilities?.close
  }

  private async resolveChildError(original: unknown): Promise<unknown> {
    if (this.exitError) return this.exitError
    for (let i = 0; i < 25 && !this.exitError; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return this.exitError || original
  }

  private decorateError(err: unknown): Error {
    if (err instanceof AcpTimeoutError || err instanceof AcpChildExitError || err instanceof SessionCancelledError) return err
    if (this.exitError && err instanceof Error && /connection closed|aborted|closed|eof|broken pipe/i.test(err.message)) {
      return this.exitError
    }
    const message = err instanceof Error ? err.message : String(err)
    return new Error(this.stderr ? `${message}\n${this.stderr.slice(-1200)}` : message)
  }
}
