/**
 * Controlled ACP v1 agent used by tests/acceptance when a real assistant is
 * unavailable. It is intentionally small and deterministic.
 *
 * Env switches:
 *   FAKE_ACP_PERMISSION=allow|deny|hang   (default: none)
 *   FAKE_ACP_EXIT_AFTER=init|new|prompt   (default: none)
 *   FAKE_ACP_DELAY_MS=...                 (default: 0)
 *   FAKE_ACP_REPLAY=1                     (session/load sends history first)
 *   FAKE_ACP_NO_RESULT=1                  (prompt never responds)
 *   FAKE_ACP_STOP_REASON=...              (override prompt stopReason)
 *   FAKE_ACP_MARKER_FILE=...              (write pid at startup; proves spawn)
 *   FAKE_ACP_KEEP_ALIVE=1                 (stay alive after stdin closes)
 *   FAKE_ACP_ECHO_META=1                  (echo session/new _meta as text)
 *   FAKE_ACP_EXIT_ONCE_FILE=...          (exit before first prompt output once)
 *   FAKE_ACP_EXIT_AFTER_TOOL=1           (emit a tool call then exit)
 *   FAKE_ACP_EXIT_ONCE_INIT_FILE=...     (exit before initialize response once)
 *   FAKE_ACP_EXTRA_MODEL=...             (add a model option to session/new)
 *   FAKE_ACP_EXIT_ONCE_NEW_FILE=...      (exit before session/new response once)
 *   FAKE_ACP_HANG_ONCE_FILE=...          (first prompt stays silent without result once)
 *   FAKE_ACP_READONLY_HANG_ONCE_FILE=... (first prompt emits a read-only tool_call then hangs once)
 *   FAKE_ACP_WRITE_HANG_ONCE_FILE=...    (first prompt emits a write tool_call then hangs once)
 */
import fs from 'node:fs'
import readline from 'node:readline'

if (process.env.FAKE_ACP_KEEP_ALIVE === '1') {
  setInterval(() => {}, 60_000)
}

if (process.env.FAKE_ACP_MARKER_FILE) {
  try { fs.writeFileSync(process.env.FAKE_ACP_MARKER_FILE, String(process.pid), 'utf8') } catch { /* test aid */ }
}

const sessions = new Map()
let nextServerId = 1
const pendingClient = new Map()
const rl = readline.createInterface({ input: process.stdin })
const delay = Number(process.env.FAKE_ACP_DELAY_MS || 0)
const permissionMode = process.env.FAKE_ACP_PERMISSION || 'none'

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}
function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}
function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}
function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}
function sleep(ms) {
  return ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve()
}
function requestClient(method, params) {
  const id = `srv-${nextServerId++}`
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise(resolve => pendingClient.set(id, resolve))
}

function update(sessionId, value) {
  notify('session/update', { sessionId, update: value })
}
function text(sessionId, value) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
}

async function handlePrompt(id, params) {
  const session = sessions.get(params.sessionId)
  if (!session) return fail(id, -32002, 'session not found')
  session.cancelled = false
  session.promptId = id
  const promptText = (params.prompt || [])
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')

  if (process.env.FAKE_ACP_NO_RESULT === '1') return

  if (process.env.FAKE_ACP_HANG_ONCE_FILE && !fs.existsSync(process.env.FAKE_ACP_HANG_ONCE_FILE)) {
    fs.writeFileSync(process.env.FAKE_ACP_HANG_ONCE_FILE, '1', 'utf8')
    return
  }
  if (process.env.FAKE_ACP_READONLY_HANG_ONCE_FILE && !fs.existsSync(process.env.FAKE_ACP_READONLY_HANG_ONCE_FILE)) {
    fs.writeFileSync(process.env.FAKE_ACP_READONLY_HANG_ONCE_FILE, '1', 'utf8')
    update(params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-read-hang',
      title: 'read',
      kind: 'read',
      status: 'pending',
      rawInput: { filePath: 'docs/api-contract.md' },
    })
    update(params.sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-read-hang',
      status: 'in_progress',
    })
    return
  }
  if (process.env.FAKE_ACP_WRITE_HANG_ONCE_FILE && !fs.existsSync(process.env.FAKE_ACP_WRITE_HANG_ONCE_FILE)) {
    fs.writeFileSync(process.env.FAKE_ACP_WRITE_HANG_ONCE_FILE, '1', 'utf8')
    update(params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-write-hang',
      title: 'write',
      kind: 'edit',
      status: 'pending',
      rawInput: { filePath: 'a.txt' },
    })
    return
  }

  await sleep(delay)
  if (session.cancelled) return respond(id, { stopReason: 'cancelled' })

  if (process.env.FAKE_ACP_EXIT_ONCE_FILE && !fs.existsSync(process.env.FAKE_ACP_EXIT_ONCE_FILE)) {
    fs.writeFileSync(process.env.FAKE_ACP_EXIT_ONCE_FILE, '1', 'utf8')
    process.exit(7)
  }
  if (process.env.FAKE_ACP_EXIT_AFTER_TOOL === '1') {
    update(params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-crash',
      title: 'Write a.txt',
      kind: 'edit',
      status: 'pending',
      rawInput: { path: 'a.txt' },
    })
    process.exit(7)
  }

  if (session.systemPrompt) text(params.sessionId, `SYSTEM_PROMPT:${session.systemPrompt}`)
  if (promptText.includes('[角色设定]')) text(params.sessionId, 'USER_SYSTEM_PROMPT')
  if (session.resumed) text(params.sessionId, 'RESUMED')
  if (session.loaded) text(params.sessionId, 'LOADED')
  if (process.env.FAKE_ACP_ECHO_ENV === '1') {
    text(params.sessionId, `ENV:${JSON.stringify({
      nodeEnv: process.env.NODE_ENV ?? null,
      dbUrl: process.env.DATABASE_URL ?? null,
      hub: process.env.AGENTHUB_U14_ISOLATION ?? null,
    })}`)
  }

  text(params.sessionId, 'hello')
  await sleep(delay)

  if (permissionMode !== 'none') {
    update(params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'Write a.txt',
      kind: 'edit',
      status: 'pending',
      rawInput: { path: 'a.txt' },
    })
    if (permissionMode === 'hang') {
      // Leave the permission request pending; the test stops or times out.
      await requestClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-1',
          title: 'Write a.txt',
          kind: 'edit',
          status: 'pending',
          rawInput: { path: 'a.txt' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      return
    }
    const response = await requestClient('session/request_permission', {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'call-1',
        title: 'Write a.txt',
        kind: 'edit',
        status: 'pending',
        rawInput: { path: 'a.txt' },
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
      ],
    })
    const selected = response?.outcome?.outcome === 'selected' ? response.outcome.optionId : null
    update(params.sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: selected === 'allow-once' ? 'completed' : 'failed',
    })
    text(params.sessionId, selected === 'allow-once' ? 'PERMISSION_ALLOWED' : 'PERMISSION_DENIED')
  }

  if (process.env.FAKE_ACP_EXIT_AFTER === 'prompt') {
    process.exit(7)
  }

  if (session.cancelled) return respond(id, { stopReason: 'cancelled' })
  text(params.sessionId, 'done')
  respond(id, { stopReason: process.env.FAKE_ACP_STOP_REASON || 'end_turn' })
}

rl.on('line', async line => {
  let msg
  try { msg = JSON.parse(line) } catch { return }

  if (msg.id !== undefined && pendingClient.has(msg.id)) {
    const resolve = pendingClient.get(msg.id)
    pendingClient.delete(msg.id)
    resolve(msg.result ?? { outcome: { outcome: 'cancelled' } })
    return
  }

  switch (msg.method) {
    case 'initialize': {
      if (process.env.FAKE_ACP_EXIT_ONCE_INIT_FILE && !fs.existsSync(process.env.FAKE_ACP_EXIT_ONCE_INIT_FILE)) {
        fs.writeFileSync(process.env.FAKE_ACP_EXIT_ONCE_INIT_FILE, '1', 'utf8')
        process.exit(3)
      }
      respond(msg.id, {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: {
            resume: process.env.FAKE_ACP_NO_RESUME === '1' ? undefined : {},
            close: {},
            systemPrompt: process.env.FAKE_ACP_NO_SYSTEM_PROMPT === '1' ? undefined : { mode: { override: {} } },
          },
        },
        authMethods: [],
      })
      if (process.env.FAKE_ACP_EXIT_AFTER === 'init') process.exit(3)
      return
    }
    case 'session/new': {
      if (process.env.FAKE_ACP_EXIT_ONCE_NEW_FILE && !fs.existsSync(process.env.FAKE_ACP_EXIT_ONCE_NEW_FILE)) {
        fs.writeFileSync(process.env.FAKE_ACP_EXIT_ONCE_NEW_FILE, '1', 'utf8')
        process.exit(4)
      }
      const sessionId = `fake-${sessions.size + 1}`
      sessions.set(sessionId, {
        systemPrompt: msg.params?.systemPrompt?.content?.map(c => c.text).join('') || '',
        cancelled: false,
      })
      respond(msg.id, {
        sessionId,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'fake/default',
            options: [
              { value: 'fake/default', name: 'Default' },
              { value: 'fake/fast', name: 'Fast' },
              ...(process.env.FAKE_ACP_EXTRA_MODEL ? [{ value: process.env.FAKE_ACP_EXTRA_MODEL, name: 'Extra' }] : []),
            ],
          },
        ],
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
      })
      if (process.env.FAKE_ACP_EXIT_AFTER === 'new') process.exit(4)
      if (process.env.FAKE_ACP_ECHO_META === '1') text(sessionId, `META:${JSON.stringify(msg.params?._meta ?? null)}`)
      return
    }
    case 'session/resume': {
      const session = sessions.get(msg.params.sessionId) || { cancelled: false }
      session.resumed = true
      sessions.set(msg.params.sessionId, session)
      respond(msg.id, { sessionId: msg.params.sessionId })
      return
    }
    case 'session/load': {
      const session = sessions.get(msg.params.sessionId) || { cancelled: false }
      session.loaded = true
      sessions.set(msg.params.sessionId, session)
      if (process.env.FAKE_ACP_REPLAY === '1') {
        text(msg.params.sessionId, 'REPLAY_HISTORY')
        update(msg.params.sessionId, {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'OLD USER MESSAGE' },
        })
      }
      respond(msg.id, {})
      return
    }
    case 'session/set_config_option': {
      respond(msg.id, { configOptions: [] })
      text(msg.params.sessionId, `MODEL:${msg.params.value}`)
      return
    }
    case 'session/set_mode': {
      respond(msg.id, {})
      text(msg.params.sessionId, `MODE:${msg.params.modeId}`)
      return
    }
    case 'session/prompt': {
      void handlePrompt(msg.id, msg.params)
      return
    }
    case 'session/close': {
      respond(msg.id, {})
      return
    }
    case 'session/cancel': {
      const session = sessions.get(msg.params.sessionId)
      if (session) {
        session.cancelled = true
        for (const [requestId, resolve] of pendingClient) {
          pendingClient.delete(requestId)
          resolve({ outcome: { outcome: 'cancelled' } })
        }
        if (session.promptId) respond(session.promptId, { stopReason: 'cancelled' })
      }
      return
    }
    default:
      if (msg.id !== undefined) fail(msg.id, -32601, `unknown method ${msg.method}`)
  }
})
