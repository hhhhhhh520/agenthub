import { prisma } from '@/lib/db'
import { getOrchestratorDecision, executeSingleAgent, getOrchestratorAgent } from '@/lib/orchestrator'
import { reasonToString } from '@/lib/orchestrator/reason'
import { buildContextFromHistory } from './context-builder'
import { reviewResult, delegateToAgent, runMultiAgentDiscussion } from './review'
import { handlePMConfirm, handleArchitectPlan, handleAgentQA, transitionToExecution, isCodeTask, recordPlanApproval } from './alignment'
import type { SendEvent } from './review'
import type { TaskAttachment, AgentConfig } from '@/lib/adapter/types'
import { TimeoutError } from '@/lib/orchestrator/timeout'
import { stateFromSession, applyTransitionWithOverride, canonicalCorrect, transitionPhase, idleExecuteGate, isExperimentOff, isSeqgateOn, idlePrematureDoneGate, applyTransition } from '@/lib/orchestrator/state-machine'
import { appendDecisionTrace, type DecisionTraceEntry } from '@/lib/orchestrator/decision-trace'
import { isSessionCancelled } from '@/lib/cancellation'
import { evaluateSystemVerification } from '@/lib/contracts/verification-spec'

function sendStopped(sendEvent: SendEvent) {
  sendEvent({ agentId: 'orchestrator', type: 'text', content: '执行已停止' })
  sendEvent({ agentId: 'orchestrator', type: 'done', content: '执行已停止' })
}

/**
 * safe-parse declaredFiles：架构师 LLM 拆解可能输出畸形 declared_files（字符串/数字等），
 * 裸 JSON.parse 得到非数组会在 isCodeTask 的 .some() 处抛 TypeError 击穿整个决策点。
 * 畸形 → 降级为 []（非代码），fail-safe 不击穿（审查抓出）。
 */
export function parseDeclaredFiles(raw: string | null): string[] {
  try {
    const parsed = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const EXPLICIT_RESUME_EXECUTION_RE = /^(?:继续执行|继续|继续跑|恢复执行|开始执行|按计划执行|执行剩余任务|执行任务|resume|continue|execute)[\s，。！!]*$/i

function isExplicitResumeExecutionIntent(message: string): boolean {
  return EXPLICIT_RESUME_EXECUTION_RE.test(message.trim())
}

/**
 * 判断消息是否是"创建 Agent"意图（chat route 的路由启发式）。
 *
 * 严格约束：
 * 1. 创建动词与 Agent/智能体/助手 必须在同一分句构成直接动宾关系（排除“创建可运行代码…实现手机选购助手”跨子句误判）；
 * 2. 目标词后紧接“Web 应用/网站/项目/系统/小程序/App”等软件产物时属于开发业务系统，不是添加平台角色；
 * 3. 包含“可运行代码/验收命令/EVAL_SPEC”等项目实施规格，或目标仅是泛化的“XX助手”且伴随前后端技术栈描述时，一律走编排流程。
 */
export function isCreateAgentIntent(message: string): boolean {
  if (!message) return false
  const text = message.trim()
  if (!text) return false

  // 含项目规格或明确要求产出可运行代码时，必然是开发任务而非新建 Agent 配置
  if (/可运行代码|验收命令|EVAL_SPEC/i.test(text)) return false

  const softwareContextRe = /(?:前后端|前端|后端|数据库|接口|fastapi|flask|django|express|react|vue|vite|sqlite|pytest|vitest)/i
  const appArtifactSuffixRe = /^\s*(?:["”'’）)]*\s*)?(?:web\s*)?(?:应用|网站|项目|系统|小程序|服务|页面|前端|后端|代码|仓库|app)\b/i

  const clauses = text.split(/[。！？!?\r\n；;]+/)
  for (const clause of clauses) {
    const trimmed = clause.trim()
    if (!trimmed) continue

    // 英文显式句式：create/add a [role] agent（\b 词边界排除 AgentHub / helloAgent）
    const enMatch = /\b(?:create|add)\s+(?:a\s+|an\s+|the\s+|new\s+)?(?:[a-z0-9_-]+\s+){0,3}agent\b/i.exec(trimmed)
    if (enMatch) {
      const rest = trimmed.slice(enMatch.index + enMatch[0].length)
      if (!/^\s+(?:app|application|website|project|system|service|repo|repository)\b/i.test(rest)) {
        return true
      }
    }

    // 中文显式动宾句式：创建/新建/添加 + (量词/简短修饰语，不含“代码/文件/项目/实现”等词) + (智能体|agent|角色|助手)
    const zhMatch = /(?:创建|新建|添加|新增|帮我建|建一?个)\s*(?:一?[个名位]\s*)?(?:新的?\s*)?([a-z0-9_\-\u4e00-\u9fa5\s]{0,16}?)(智能体|\bagent\b|角色|助手)/i.exec(trimmed)
    if (!zhMatch) continue

    const modifier = zhMatch[1] || ''
    const targetNoun = zhMatch[2] || ''
    const afterTarget = trimmed.slice(zhMatch.index + zhMatch[0].length)

    // 修饰语中若已经出现代码/文件/目录/实现等宾语或二次动词，说明“创建”修饰的不是后面的角色词
    if (/代码|文件|目录|项目|应用|网站|系统|接口|组件|页面|脚本|实现|开发|复刻|编写/.test(modifier)) {
      continue
    }
    // 目标词后面紧跟“Web 应用 / 项目 / 网站”等软件形态词 -> 是在开发一个“XX助手应用”
    if (appArtifactSuffixRe.test(afterTarget)) {
      continue
    }
    // 仅命中模糊词“助手”（未显式说 Agent/智能体/角色）且上下文带有前后端开发技术栈 -> 开发业务助手项目
    if (targetNoun === '助手' && softwareContextRe.test(text)) {
      continue
    }

    return true
  }

  return false
}

export async function handleOrchestratorDecision(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  sessionPhase: { phase: string; phaseStep: string; decisionTrace?: string },
  attachments?: TaskAttachment[],
  workDir?: string,
  permissionMode?: string,
  globalDeadline?: number
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  sendEvent({ agentId: 'orchestrator', type: 'status', content: '思考中...' })

  const history = await prisma.message.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' }, include: { attachments: true } })
  const context = buildContextFromHistory(history)

  let decision: { action: string; target?: string | null; targets?: string[] | null; message: string; reason: string }
  let orchSessionId: string | undefined
  try {
    const result = await getOrchestratorDecision(
      message,
      agents.map(a => ({ name: a.name, expertise: a.expertise, platform: a.platform })),
      context,
      workDir,
      permissionMode,
      sessionId,
    )
    decision = result.decision
    orchSessionId = result.sessionId
  } catch (err) {
    // 取消导致的进程被杀会以错误形式返回；停止语义优先于错误提示/回退。
    if (isSessionCancelled(sessionId)) {
      sendStopped(sendEvent)
      return
    }
    if (err instanceof TimeoutError) {
      console.error('[TIMEOUT] getOrchestratorDecision')
      sendEvent({ agentId: 'orchestrator', type: 'error', content: 'Orchestrator 决策超时，请重试' })
      return
    }
    // ISSUE-028: 决策失败不允许静默回退——console.error 透传原始错误（parseJSON 截断文本在内）、
    // 告知用户、记一条回退 trace。回退 = 代码接管为 self 直连，与正常 self 决策同构记录
    // （applied:true，'self' 属 NON_TRANSITIONING 旁路，to===from 表内合法，不污染 conformance 口径）。
    // reasonToString（ISSUE-011 F1 先例）防 toString 抛异常击穿 fallback；JSON.stringify 转义换行
    // 防 LLM 输出伪造日志行（同 escalate 分支先例）。
    const errText = reasonToString(err)
    console.error('[decision-fallback] getOrchestratorDecision 失败，回退直连:', JSON.stringify(errText))
    sendEvent({ agentId: 'orchestrator', type: 'text', content: '[回退] 决策解析失败，本次由 Orchestrator 直连处理' })
    const state = stateFromSession(sessionPhase.phase, sessionPhase.phaseStep)
    const fallbackEntry: DecisionTraceEntry = {
      decisionPoint: 'decision-fallback',
      inputState: { phase: sessionPhase.phase, phaseStep: sessionPhase.phaseStep, state },
      llmProposal: { action: 'self', target: null, targets: null, reason: `决策解析失败回退: ${errText.slice(0, 200)}` },
      corrections: [],
      validation: { passed: false, validator: 'decision-fallback', reason: errText.slice(0, 200) },
      actualTransition: { from: state, to: state, action: 'self', applied: true, escalated: false },
    }
    // appendDecisionTrace 契约：写库异常/重试超限返回 null 不抛——失败即回退无 trace，不阻断直连
    await appendDecisionTrace(sessionId, sessionPhase.decisionTrace, fallbackEntry)
    await handleOrchestratorChat(message, sessionId, sendEvent, agents)
    return
  }

  // 决策是长调用；返回后先检查取消，取消后绝不派发 handler。
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }

  // P3: LLM 提议原始返回（getOrchestratorDecision 快照，供 trace 的"它想干嘛"——纠正/守卫改动的是副本）
  const llmProposal: DecisionTraceEntry['llmProposal'] = {
    action: decision.action,
    target: decision.target,
    targets: decision.targets,
    reason: decision.reason,
  }
  // P3: 被否决的备选（规范化纠正 + 业务守卫 redirect 都记；旁路 delegate 只补 reason 不改 action，不算纠正）
  const corrections: Array<{ from: string; to: string; reason: string }> = []

  const state = stateFromSession(sessionPhase.phase, sessionPhase.phaseStep)
  // P5 受控实验：OFF 开关只关 enforcement，不关 trace。跳过纠正+守卫，转移校验用 override，
  // trace 块照常记录（validator:'experiment-off'，表外 inTable:false → applied:false）。
  const experimentOff = isExperimentOff()

  if (!experimentOff) {
    // Hybrid 规范化纠正（3 条）：命中 -> redirect 到合法 action（不静默，附 reason）
    const correction = canonicalCorrect(state, decision.action, history)
    if (correction) {
      corrections.push({ from: decision.action, to: correction.redirect, reason: `规范化纠正: ${decision.reason}` })
      decision = { ...decision, action: correction.redirect, reason: `${decision.reason}（规范化纠正 -> ${correction.redirect}）` }
    }

    // P2 idle→execute 确定性闸门（决定 3）：idle 态跳步执行需过 idleExecuteGate（有任务且全非代码），
    // 否则回对齐拆解——跳步不是"LLM 说简单就简单"。非 idle 态保留 0-task 守卫（补拆，T5）。
    if (decision.action === 'execute') {
      const tasks = await prisma.task.findMany({ where: { sessionId }, select: { description: true, declaredFiles: true } })
      const hasCodeTask = tasks.some(t => isCodeTask({ description: t.description, declaredFiles: parseDeclaredFiles(t.declaredFiles) }))
      if (state === 'idle' ? !idleExecuteGate(tasks.length, hasCodeTask) : tasks.length === 0) {
        const reason = state === 'idle' ? '确定性闸门：需先对齐拆解' : '尚无任务，需架构师先拆解'
        corrections.push({ from: 'execute', to: 'align_decompose', reason })
        decision = { ...decision, action: 'align_decompose', reason }
      }
    }

    // P9-乙 序列闸门（spec v3.1）：idle 态过早 done 且零任务 → redirect 补走拆解。
    // 插入约束（F6）：canonicalCorrect 之后、与 idleExecuteGate 同层；OFF 大开关下整块跳过。
    // 【审查 A 必补】redirect 目标表内断言（F6 条款落地，防未来 TRANSITIONS 改动后静默落 escalate）：
    if (isSeqgateOn() && decision.action === 'done' && state === 'idle') {
      const taskCount = await prisma.task.count({ where: { sessionId } })
      if (idlePrematureDoneGate(state, decision.action, taskCount)) {
        // F6 断言：目标必须在当前态 TRANSITIONS 表内（表外落 escalate 属 fail-closed 但污染实验）
        console.assert(applyTransition('idle', 'align_decompose').ok, 'seqgate redirect 目标必须表内合法')
        const reason = `序列闸门：会话尚无任务，需先对齐拆解（当前 ${taskCount} 任务）`
        corrections.push({ from: 'done', to: 'align_decompose', reason })
        decision = { ...decision, action: 'align_decompose', reason }
      }
    }

    // done 业务守卫（§5.1: exec→done 需 allDone，allDone = 全部 completed|blocked）：
    // exec 态还有未完成任务（含 failed）-> 不关闭会话，redirect execute 继续执行/提示收尾
    if (decision.action === 'done' && state === 'exec') {
      const unfinished = await prisma.task.count({ where: { sessionId, status: { notIn: ['completed', 'blocked'] } } })
      if (unfinished > 0) {
        corrections.push({ from: 'done', to: 'execute', reason: `还有 ${unfinished} 个未完成任务，继续执行` })
        decision = { ...decision, action: 'execute', reason: `还有 ${unfinished} 个未完成任务，继续执行` }
      } else {
        // §5.3 + 收尾批次：聊天入口也必须应用 VERIFY_RESULT 完成门禁。
        // 只看 status=completed 会让缺少合法标记的旧验证结果直接写 done。
        const verifyTasks = await prisma.task.findMany({
          where: { sessionId, id: { startsWith: 'verify-' } },
          select: { id: true, description: true, status: true, result: true },
        })
        const verification = evaluateSystemVerification(verifyTasks)
        if (verifyTasks.length > 0 && !verification.ok) {
          const reason = verification.status === 'waiting'
            ? '系统验证任务尚未执行（等待上游任务）'
            : '系统验证未通过或缺少合法的 VERIFY_RESULT 标记'
          corrections.push({ from: 'done', to: 'execute', reason })
          decision = { ...decision, action: 'execute', reason }
        }
      }
    }

    // If delegate is chosen in execution phase while pending tasks remain and the user explicitly
    // asked to continue/resume execution, redirect to `execute` instead of bypassing U14 worktrees.
    if (decision.action === 'delegate') {
      const pendingTasks = await prisma.task.count({ where: { sessionId, status: 'pending' } })
      if (pendingTasks > 0) {
        if (state === 'exec' && isExplicitResumeExecutionIntent(message)) {
          const reason = `执行阶段用户明确要求继续执行且仍有 ${pendingTasks} 个待执行任务，优先推进任务板`
          corrections.push({ from: 'delegate', to: 'execute', reason })
          decision = { ...decision, action: 'execute', reason }
        } else {
          decision = { ...decision, reason: `${decision.reason}（另有${pendingTasks}个待执行任务）` }
        }
      }
    }
  }

  // 转移合法性校验（纠正 + 业务守卫之后）：P5 OFF 时用 override（bypass 恒 ok，表外保持当前态不 escalate，
  // 旁路 action 不转 phase 走原 handler）；ON 时走原 applyTransition 语义，真非法 -> escalate（不静默，学 CrewAI 反面）
  const transition = applyTransitionWithOverride(state, decision.action, experimentOff)
  // P2-04 F3: 任务已提交但 phase 停在 align_pm 时，真实 POST 的 execute 会被
  // applyTransition 判非法，恢复 helper 永远到不了。仅当已有任务时给受约束的恢复入口：
  // 仍走 transitionToExecution → ensureExecutableState，缺计划/未批准只会重呈计划，不会自动执行。
  const alignPmExecuteRecovery = !transition.ok
    && state === 'align_pm'
    && decision.action === 'execute'
    && (await prisma.task.count({ where: { sessionId } })) > 0
  // P3 §5.6: 决策输入记进 trace——决策已定（提议/纠正/校验/实际转移全就位），
  // 先落库再派发 handler。Temporal 精神：长操作（执行/讨论）前决策已持久化，重试/恢复可复用同一转移。
  // P5: OFF 表外条目打 experiment-off 标记（inTable:false → applied:false），供 oracle 区分预期实验条件 vs 漂移。
  // TS 联合收窄：override 的 bypass 分支返回 inTable，非 bypass 分支无 inTable（'inTable' in 收窄后取表内标志）。
  const offBypass = experimentOff && transition.ok && 'inTable' in transition
  const offInTable = offBypass ? transition.inTable : true
  const traceEntry: DecisionTraceEntry = {
    decisionPoint: 'handleOrchestratorDecision',
    inputState: { phase: sessionPhase.phase, phaseStep: sessionPhase.phaseStep, state },
    llmProposal,
    corrections,
    validation: transition.ok
      ? { passed: true, validator: offBypass ? 'experiment-off' : 'applyTransition' }
      : alignPmExecuteRecovery
        ? { passed: true, validator: 'align_pm_recovery' }
        : { passed: false, validator: 'applyTransition', reason: transition.reason },
    actualTransition: transition.ok
      ? offInTable
        ? { from: state, to: transition.nextState, action: decision.action, applied: true, escalated: false }
        : { from: state, to: state, action: decision.action, applied: false, escalated: false }
      : alignPmExecuteRecovery
        ? { from: state, to: state, action: decision.action, applied: false, escalated: false }
        : { from: state, to: state, action: decision.action, applied: false, escalated: true },
  }
  // 审查整改(攻击者⚠️3.2): 决策点 append 失败(null: DB 异常/乐观锁重试超限)时,后续 handler 的
  // transitionPhase 不得抑制——否则该次实际 phase 写入无任何 trace,击穿"每个 phase 写入都入 trace"不变量。
  // decisionRecorded=false -> 抑制点全部转成补记(recordTrace:true)。
  const decisionRecorded = (await appendDecisionTrace(sessionId, sessionPhase.decisionTrace, traceEntry)) !== null
  // P6 A0: 决策点记 no-op(applied:false) 时不抑制补记——决策点没记真实推进，handler 的 transitionPhase 必须补记
  // （回归 P4「每个实际 phase 写入都入 trace」）。ON 模式 decisionApplied 恒 true（!ok 直接 return escalate），行为不变。
  const decisionApplied = traceEntry.actualTransition.applied

  if (!transition.ok && !alignPmExecuteRecovery) {
    sendEvent({ agentId: 'orchestrator', type: 'text', content: `[需人工介入] 当前状态「${state}」下不允许「${decision.action}」。${transition.reason}。请调整指令或手动引导下一步。` })
    sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'escalate' })
    // JSON.stringify 转义 \n，防 LLM 注入的 action/reason 伪造日志行（CRLF 日志注入）
    console.warn('[state-machine] escalate:', JSON.stringify(transition.reason), '| LLM 提议', JSON.stringify(decision.action))
    return
  }

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }

  sendEvent({ agentId: 'orchestrator', type: 'text', content: `[决策] ${decision.reason}` })

  switch (decision.action) {
    case 'self':
      await handleOrchestratorChat(message, sessionId, sendEvent, agents, orchSessionId)
      break
    case 'delegate':
      if (decision.target) {
        await delegateToAgent(decision.target, decision.message || message, sessionId, agents, sendEvent, attachments, orchSessionId)
      }
      break
    case 'discuss':
      if (decision.targets && decision.targets.length > 0) {
        await runMultiAgentDiscussion(decision.targets, decision.message || message, sessionId, agents, sendEvent, workDir)
      }
      break
    case 'align_confirm':
      // P4 T1: recordTrace 传 !(decisionRecorded && decisionApplied)——决策点已记同一条转移(applied:true)则抑制,no-op 或 append 失败则不抑制兜底补记
      await handlePMConfirm(message, sessionId, agents, sendEvent, { recordTrace: !(decisionRecorded && decisionApplied) })
      break
    case 'align_decompose':
      // P2 待办④: 0 任务/超时 handleArchitectPlan 返回 false(已发 error+replan),显式中止,与 transitionToExecution 契约一致
      // P4 T1: recordTrace 传 !(decisionRecorded && decisionApplied)——决策点已记同一条转移(applied:true)则抑制,no-op 或 append 失败则不抑制兜底补记;防 handleArchitectPlan 内部 transitionPhase 双记
      if (!(await handleArchitectPlan(message, sessionId, agents, sendEvent, { recordTrace: !(decisionRecorded && decisionApplied) }))) return
      break
    case 'align_qa':
      // P2-04 F10: 用户明确“确认执行”但模型路由到 Q&A 时也要保存批准；
      // 否则 QA 无问题后 transitionToExecution 会再次要求确认。后续 user 消息仍会使旧批准失效。
      await recordPlanApproval(sessionId, message)
      // P4 T1: recordTrace 传 !(decisionRecorded && decisionApplied);内部 QA直发exec 恒 recordExecuteTrace:true(代码驱动)
      await handleAgentQA(message, sessionId, agents, sendEvent, globalDeadline, { recordTrace: !(decisionRecorded && decisionApplied) })
      break
    case 'execute':
      // P2-04 F2: 只有明确肯定文本才落结构化批准记录；记录绑定当前 plan ID。
      // 拒绝/澄清/修改不会生成记录，ensureExecutableState 的 gate 会拒绝执行并重呈计划。
      await recordPlanApproval(sessionId, message)
      // P4 T1: recordExecuteTrace 传 !(decisionRecorded && decisionApplied)——决策点已记同一条转移(applied:true)则抑制,no-op 或 append 失败则不抑制兜底补记
      await transitionToExecution(sessionId, agents, sendEvent, message, orchSessionId, globalDeadline, { recordExecuteTrace: !(decisionRecorded && decisionApplied) })
      break
    case 'verify':
      // ISSUE-008 已实现：执行层强制 verify 靠 alignment.ts 拆解代码任务时自动追加 verify 任务。
      // 此 case 仅兜底 LLM 主动提议 verify 时路由不静默丢失。
      // 有目标 Agent（如测试工程师）→ 委派验证；否则 Orchestrator 自己验证（走 CLI 真实执行）
      if (decision.target) {
        await delegateToAgent(decision.target, decision.message || message, sessionId, agents, sendEvent, attachments, orchSessionId)
      } else {
        await handleOrchestratorChat(decision.message || message, sessionId, sendEvent, agents, orchSessionId)
      }
      break
    case 'done': {
      // P4 T1: recordTrace 传 !(decisionRecorded && decisionApplied)——决策点已记同一条转移(applied:true)则只写库不双记,no-op 或 append 失败则兜底补记
      const phase = await transitionPhase(sessionId, 'done', { recordTrace: !(decisionRecorded && decisionApplied) })
      if (!phase.ok) {
        const msg = `进入完成状态失败：${phase.reason ?? '未知错误'}。请重试。`
        sendEvent({ agentId: 'orchestrator', type: 'error', content: msg })
        sendEvent({ agentId: 'orchestrator', type: 'awaiting_user_input', content: 'escalate' })
        break
      }
      sendEvent({ agentId: 'orchestrator', type: 'text', content: decision.message || '任务已完成' })
      sendEvent({ agentId: 'orchestrator', type: 'done', content: decision.message || '任务已完成' })
      break
    }
    default:
      // P5 OFF 模式：表外 action 无对应 case（如对抗性 toString）时兜底走聊天回复，不静默吞掉、UI/实验驱动不悬挂。
      // ON 模式到不了这里——非法 action 已被上方的 escalate 拦截（transition.ok=false 提前 return）。
      await handleOrchestratorChat(message, sessionId, sendEvent, agents, orchSessionId)
      break
  }
}

export async function handleOrchestratorChat(
  message: string,
  sessionId: string,
  sendEvent: SendEvent,
  agents?: Array<{ name: string; expertise: string; platform: string }>,
  orchSessionId?: string
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  sendEvent({ agentId: 'orchestrator', type: 'status', content: '思考中...' })

  const agentList = (agents || []).map(a => `- ${a.name}（${a.expertise}，平台：${a.platform}）`).join('\n')
  const systemPrompt = `你是 AgentHub 的 Orchestrator，一个多 Agent 协作平台的协调者。

当前会话中的 Agent：
${agentList || '（无）'}

你的职责：
- 和用户闲聊、回答问题、解释功能
- 当用户下达开发任务（包含"开发/实现/做/写/搭建"等关键词）时，启动对齐流程
- 当用户 @某个 Agent 时，告诉用户该 Agent 的能力和状态
- 回复简洁，不要用 emoji，控制在 200 字以内

重要：直接回复自然语言文本，不要返回 JSON 格式。不要包含 action、target、reason 等字段。`

  const session = await prisma.session.findUnique({ where: { id: sessionId } })
  const workDir = session?.projectDir && session.projectDir.trim()
    ? session.projectDir.trim()
    : process.cwd()

  const orchConfig = await getOrchestratorAgent()
  const orchAgent = await prisma.agent.findFirst({ where: { isOrchestrator: true }, select: { id: true } })
  const { result } = await executeSingleAgent(
    {
      name: 'Orchestrator', systemPrompt, platform: orchConfig.platform,
      apiKey: orchConfig.apiKey || undefined,
      model: orchConfig.model,
      baseUrl: orchConfig.baseUrl || undefined,
      workDir, permissionMode: session?.permissionMode || 'default',
      sessionId: orchSessionId,
      id: orchAgent?.id,
    },
    message,
    '',
    (agentId, chunk) => {
      // status chunk 不发送给前端（如 "completed"）
      if (chunk.type === 'status') return

      if (chunk.type === 'error') {
        const errMsg = chunk.content
        let friendlyMsg = '处理消息时出错，请稍后重试'
        if (errMsg.includes('400') || errMsg.includes('Param')) {
          friendlyMsg = 'AI 服务暂时不可用，请检查 API 配置后重试'
        } else if (errMsg.includes('timeout') || errMsg.includes('超时')) {
          friendlyMsg = '请求超时，请稍后重试'
        } else if (errMsg.includes('ECONNREFUSED') || errMsg.includes('fetch')) {
          friendlyMsg = '无法连接到 AI 服务，请检查网络连接'
        }
        sendEvent({ agentId, type: 'error', content: friendlyMsg })
      } else {
        sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data })
      }
    },
    sessionId,
    workDir
  )

  await prisma.message.create({
    data: { role: 'orchestrator', rawContent: result, sessionId },
  })
  sendEvent({ agentId: 'orchestrator', type: 'done', content: result })
}

/**
 * @所有人 讨论：调用 runMultiAgentDiscussion（含质量审查）
 * 从 chat/route.ts 提取，消除重复逻辑。
 */
export async function handleMentionAllDiscussion(
  message: string,
  sessionId: string,
  agents: AgentConfig[],
  sendEvent: SendEvent,
  workDir: string
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  sendEvent({ agentId: 'orchestrator', type: 'status', content: '开始多轮讨论...' })
  await runMultiAgentDiscussion(
    agents.map(a => a.name),
    message,
    sessionId,
    agents,
    sendEvent,
    workDir
  )
}

/**
 * 直接与指定 Agent 对话（@提及 或 私聊）
 * 从 chat/route.ts 提取，消除 targetAgent / private 两条路径的重复代码。
 */
export async function handleDirectAgentChat(
  agent: { id: string; name: string; systemPrompt: string; platform: string; model: string; baseUrl: string; apiKey: string },
  message: string,
  sessionId: string,
  sendEvent: SendEvent,
  workDir: string,
  permissionMode: string,
  attachments?: TaskAttachment[]
) {
  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }
  // 从 SessionMember 读取 cliSessionId 用于会话恢复
  const member = await prisma.sessionMember.findUnique({
    where: { sessionId_agentId: { sessionId, agentId: agent.id } },
  })

  sendEvent({ agentId: agent.name, type: 'status', content: '执行中...' })
  const { result, sessionId: cliSessionId } = await executeSingleAgent(
    { id: agent.id, name: agent.name, systemPrompt: agent.systemPrompt, platform: agent.platform, model: agent.model || undefined, baseUrl: agent.baseUrl, apiKey: agent.apiKey, workDir, permissionMode, sessionId: member?.cliSessionId || undefined },
    message,
    '',
    (agentId, chunk) => sendEvent({ agentId, type: chunk.type, content: chunk.content, data: chunk.data }),
    sessionId,
    workDir,
    attachments
  )

  if (isSessionCancelled(sessionId)) {
    sendStopped(sendEvent)
    return
  }

  // 保存 cliSessionId 到 SessionMember
  if (cliSessionId) {
    await prisma.sessionMember.update({
      where: { sessionId_agentId: { sessionId, agentId: agent.id } },
      data: { cliSessionId },
    })
  }

  await prisma.message.create({ data: { role: 'agent', rawContent: result, sessionId, agentId: agent.name } })
  const { quality } = await reviewResult(result, message, sessionId, sendEvent)
  sendEvent({ agentId: agent.name, type: 'done', content: result, data: { quality } })
}
