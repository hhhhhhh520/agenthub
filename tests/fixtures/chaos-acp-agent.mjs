/**
 * Programmable real ACP v1 child process for Zero-Mock Chaos Invariant tests.
 *
 * Speaks genuine ACP v1 JSON-RPC over stdio (spawned by AcpAdapter and tracked
 * by ProcessRegistry). Behavior is driven per-task / per-prompt via JSON rules
 * at `process.env.CHAOS_ACP_RULES_FILE`, logging observations to
 * `process.env.CHAOS_ACP_LOG_FILE`.
 */
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const sessions = new Map()
let nextServerId = 1
const pendingClient = new Map()
const rl = readline.createInterface({ input: process.stdin })

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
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
function update(sessionId, value) {
  notify('session/update', { sessionId, update: value })
}
function emitText(sessionId, value) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
}
function emitThinking(sessionId, value) {
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } })
}
function emitUsage(sessionId, usage) {
  update(sessionId, {
    sessionUpdate: 'usage_update',
    used: usage.totalTokens ?? 800,
    size: 128000,
    cost: usage.costUsd !== undefined ? { amount: usage.costUsd, currency: 'USD' } : undefined,
    usage: {
      inputTokens: usage.inputTokens ?? 500,
      outputTokens: usage.outputTokens ?? 200,
      cachedReadTokens: usage.cachedReadTokens ?? 100,
      totalTokens: usage.totalTokens ?? 800,
    },
  })
}
function requestClient(method, params) {
  const id = `srv-${nextServerId++}`
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise(resolve => pendingClient.set(id, resolve))
}
function sleep(ms) {
  return ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve()
}
function appendLog(entry) {
  const logFile = process.env.CHAOS_ACP_LOG_FILE
  if (!logFile) return
  try {
    fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry }) + '\n', 'utf8')
  } catch { /* best effort */ }
}

function loadRules() {
  const f = process.env.CHAOS_ACP_RULES_FILE
  if (!f || !fs.existsSync(f)) return {}
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return {}
  }
}

function incrementCounter(key) {
  const counterFile = process.env.CHAOS_ACP_COUNTER_FILE
  if (!counterFile) return 1
  let map = {}
  try {
    if (fs.existsSync(counterFile)) map = JSON.parse(fs.readFileSync(counterFile, 'utf8'))
  } catch { /* best effort */ }
  map[key] = (map[key] || 0) + 1
  try { fs.writeFileSync(counterFile, JSON.stringify(map), 'utf8') } catch { /* best effort */ }
  return map[key]
}

function matchRule(rules, cwd, promptText) {
  const base = path.basename(cwd || '')
  if (rules.byTaskId && rules.byTaskId[base]) return { key: base, rule: rules.byTaskId[base] }
  if (Array.isArray(rules.byPrompt)) {
    for (const entry of rules.byPrompt) {
      if (entry.includes && promptText.includes(entry.includes)) {
        return { key: entry.key || entry.includes, rule: entry }
      }
    }
  }
  return { key: base || 'default', rule: rules.default || {} }
}

async function handlePrompt(id, params) {
  const session = sessions.get(params.sessionId)
  if (!session) return fail(id, -32002, 'session not found')
  session.cancelled = false

  const promptText = (params.prompt || [])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')

  const rules = loadRules()
  const { key, rule: rawRule } = matchRule(rules, session.cwd, promptText)
  const callNum = incrementCounter(key)
  const rule = Array.isArray(rawRule.attempts)
    ? (rawRule.attempts[Math.min(callNum - 1, rawRule.attempts.length - 1)] || rawRule)
    : rawRule

  const observedFiles = {}
  for (const checkPath of (rule.inspectFiles || [])) {
    const abs = path.join(session.cwd, checkPath)
    observedFiles[checkPath] = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null
  }

  appendLog({
    event: 'prompt_start',
    key,
    callNum,
    cwd: session.cwd,
    resumed: session.resumed,
    hasSteerTag: promptText.includes('<mid_flight_steer>'),
    promptContainsSteerText: rule.expectSteerText ? promptText.includes(rule.expectSteerText) : undefined,
    observedFiles,
  })

  emitThinking(params.sessionId, `Thinking on ${key} attempt #${callNum}...`)
  if (rule.usageBeforeDelay) emitUsage(params.sessionId, rule.usageBeforeDelay)

  if (rule.requestPermission) {
    update(params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: `perm-${callNum}`,
      title: 'Read secret file',
      kind: 'read',
      status: 'pending',
      rawInput: { filePath: '.env' },
    })
    const permResp = await requestClient('session/request_permission', {
      sessionId: params.sessionId,
      toolCall: { toolCallId: `perm-${callNum}`, title: 'Read .env', kind: 'read', status: 'pending', rawInput: { filePath: '.env' } },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
      ],
    })
    appendLog({ event: 'permission_response', key, callNum, permResp })
    if (session.cancelled) return respond(id, { stopReason: 'cancelled' })
  }

  const delayMs = Number(rule.delayMs || 0)
  if (delayMs > 0) {
    const end = Date.now() + delayMs
    while (Date.now() < end) {
      if (session.cancelled) {
        appendLog({ event: 'prompt_cancelled_during_delay', key, callNum })
        return respond(id, { stopReason: 'cancelled' })
      }
      await sleep(50)
    }
  }
  if (session.cancelled) return respond(id, { stopReason: 'cancelled' })

  if (rule.exitCode !== undefined) {
    appendLog({ event: 'prompt_crash', key, callNum, exitCode: rule.exitCode })
    process.exit(Number(rule.exitCode))
  }

  if (Array.isArray(rule.writeFiles)) {
    for (const wf of rule.writeFiles) {
      const target = path.join(session.cwd, wf.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (wf.append && fs.existsSync(target)) {
        fs.appendFileSync(target, wf.content, 'utf8')
      } else {
        fs.writeFileSync(target, wf.content, 'utf8')
      }
    }
  }
  if (Array.isArray(rule.deleteFiles)) {
    for (const df of rule.deleteFiles) {
      const target = path.join(session.cwd, df)
      if (fs.existsSync(target)) fs.rmSync(target, { force: true })
    }
  }

  if (rule.structuredResult && process.env.CHAOS_RESULT_DIR) {
    const sid = rule.structuredResult.sessionId
    const tid = path.basename(session.cwd)
    const dir = path.join(process.env.CHAOS_RESULT_DIR, sid)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${tid}.result.json`), JSON.stringify({
      version: 1,
      sessionId: sid,
      taskId: tid,
      submittedAt: new Date().toISOString(),
      ...rule.structuredResult.payload,
    }, null, 2), 'utf8')
  }

  emitUsage(params.sessionId, rule.usage || { inputTokens: 500, outputTokens: 200, cachedReadTokens: 100, totalTokens: 800, costUsd: 0.01 })
  emitText(params.sessionId, rule.replyText || `Completed ${key} (attempt ${callNum}).`)
  appendLog({ event: 'prompt_done', key, callNum, stopReason: rule.stopReason || 'end_turn' })
  respond(id, { stopReason: rule.stopReason || 'end_turn' })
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
    case 'initialize':
      respond(msg.id, {
        protocolVersion: 1,
        agentInfo: { name: 'chaos-acp', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: {
            resume: {},
            close: {},
            systemPrompt: { mode: { override: {} } },
          },
        },
        authMethods: [],
      })
      return
    case 'session/new': {
      const sessionId = `chaos-${sessions.size + 1}-${Date.now()}`
      sessions.set(sessionId, {
        cwd: msg.params?.cwd || process.cwd(),
        resumed: false,
        cancelled: false,
      })
      respond(msg.id, {
        sessionId,
        modes: { availableModes: [{ id: 'agenthub', name: 'AgentHub' }, { id: 'default', name: 'Default' }], currentModeId: 'default' },
        models: { availableModels: [{ modelId: 'fake/chaos', name: 'Chaos' }], currentModelId: 'fake/chaos' },
      })
      return
    }
    case 'session/resume':
    case 'session/load': {
      const sid = msg.params?.sessionId || `chaos-resumed-${Date.now()}`
      sessions.set(sid, {
        cwd: msg.params?.cwd || process.cwd(),
        resumed: true,
        cancelled: false,
      })
      respond(msg.id, { sessionId: sid })
      return
    }
    case 'session/set_mode':
    case 'session/set_model':
      respond(msg.id, {})
      return
    case 'session/prompt':
      await handlePrompt(msg.id, msg.params || {})
      return
    case 'session/cancel': {
      const s = sessions.get(msg.params?.sessionId)
      if (s) s.cancelled = true
      if (msg.id !== undefined) respond(msg.id, {})
      return
    }
    case 'session/close':
      sessions.delete(msg.params?.sessionId)
      respond(msg.id, {})
      return
    default:
      if (msg.id !== undefined) respond(msg.id, {})
  }
})
