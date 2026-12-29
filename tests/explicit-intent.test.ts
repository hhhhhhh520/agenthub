import { describe, expect, it } from 'vitest'
import {
  classifyExplicitIntent,
  isCreateAgentIntent,
  isExplicitConfirmExecutionIntent,
  isExplicitConfirmRequirementsIntent,
  isExplicitResumeExecutionIntent,
  resolveExplicitIntentAction,
} from '@/lib/services/explicit-intent'
import { isExplicitPlanApproval } from '@/lib/services/alignment/plan-protocol'
import { PLAN_APPROVE_BUTTON_LABEL } from '@/components/chat/plan-confirm-card'
import {
  CONFIRM_REQUIREMENTS_PROMPT,
  RESUME_EXECUTION_BUTTON_LABEL,
} from '@/components/chat/context-action-bar'

describe('Phase 2.10 P0: explicit intent classifier', () => {
  it('classifies create-agent intents while rejecting business app development prompts', () => {
    expect(classifyExplicitIntent('帮我创建一个 Agent，负责代码审查')).toBe('create_agent')
    expect(classifyExplicitIntent('create an agent for testing')).toBe('create_agent')
    expect(isCreateAgentIntent('请阅读 EVAL_SPEC.md，创建可运行代码实现手机选购助手')).toBe(false)
    expect(classifyExplicitIntent('帮我创建一个语音助手项目，包含前端和后端接口')).toBeNull()
  })

  it('classifies explicit resume/confirm execution commands including UI button labels', () => {
    expect(classifyExplicitIntent('继续执行')).toBe('resume_execution')
    expect(classifyExplicitIntent('继续')).toBe('resume_execution')
    expect(classifyExplicitIntent('断点继续执行')).toBe('resume_execution')
    expect(classifyExplicitIntent('resume')).toBe('resume_execution')
    expect(classifyExplicitIntent('确认执行')).toBe('confirm_execution')
    expect(classifyExplicitIntent('确认方案并执行')).toBe('confirm_execution')
    expect(classifyExplicitIntent('批准并开始执行')).toBe('confirm_execution')
    expect(classifyExplicitIntent('同意并开始执行')).toBe('confirm_execution')
    expect(classifyExplicitIntent('批准并执行')).toBe('confirm_execution')
    expect(classifyExplicitIntent('确认并开始执行')).toBe('confirm_execution')
    expect(classifyExplicitIntent('不批准并开始执行')).toBeNull()
    expect(classifyExplicitIntent('批准并开始执行？')).toBeNull()
    expect(classifyExplicitIntent('再帮我看看这个接口')).toBeNull()
    expect(isExplicitResumeExecutionIntent('继续执行。')).toBe(true)
    expect(isExplicitResumeExecutionIntent('断点继续执行！')).toBe(true)
    expect(isExplicitResumeExecutionIntent('确认执行')).toBe(false)
    expect(isExplicitConfirmExecutionIntent('确认执行！')).toBe(true)
    expect(isExplicitConfirmExecutionIntent('批准并开始执行！')).toBe(true)
  })

  it('keeps UI action button labels aligned with plan approval and explicit intent guards', () => {
    expect(isExplicitPlanApproval(PLAN_APPROVE_BUTTON_LABEL)).toBe(true)
    expect(classifyExplicitIntent(PLAN_APPROVE_BUTTON_LABEL)).toBe('confirm_execution')
    expect(classifyExplicitIntent(RESUME_EXECUTION_BUTTON_LABEL)).toBe('resume_execution')
    expect(classifyExplicitIntent(CONFIRM_REQUIREMENTS_PROMPT)).toBe('confirm_requirements')
    expect(isExplicitConfirmRequirementsIntent('确认需求')).toBe(true)
    expect(isExplicitConfirmRequirementsIntent('需求没问题，开始拆解')).toBe(true)
    expect(isExplicitConfirmRequirementsIntent('确认需求吗？')).toBe(false)
    expect(isExplicitConfirmRequirementsIntent('不确认需求，还要改一下')).toBe(false)
  })
})

describe('Phase 2.10 P0: deterministic explicit-intent action table', () => {
  it('routes confirm_requirements in align_pm directly to align_decompose', () => {
    expect(resolveExplicitIntentAction('confirm_requirements', {
      state: 'align_pm',
      pendingTasks: 0,
      executeTransitionAllowed: false,
      decomposeTransitionAllowed: true,
    })).toEqual({
      action: 'align_decompose',
      reason: expect.stringContaining('显式确认需求意图'),
    })

    expect(resolveExplicitIntentAction('confirm_requirements', {
      state: 'idle',
      pendingTasks: 0,
      executeTransitionAllowed: false,
      decomposeTransitionAllowed: true,
    })).toBeNull()
  })

  it('redirects to execute only when pending tasks exist and the state machine allows execute', () => {
    expect(resolveExplicitIntentAction('resume_execution', {
      state: 'exec', pendingTasks: 2, executeTransitionAllowed: true,
    })).toEqual({ action: 'execute', reason: expect.stringContaining('显式继续执行意图') })

    expect(resolveExplicitIntentAction('confirm_execution', {
      state: 'align_arch', pendingTasks: 1, executeTransitionAllowed: true,
    })).toEqual({ action: 'execute', reason: expect.stringContaining('显式确认执行意图') })

    expect(resolveExplicitIntentAction('resume_execution', {
      state: 'exec', pendingTasks: 0, executeTransitionAllowed: true,
    })).toBeNull()
    expect(resolveExplicitIntentAction('confirm_execution', {
      state: 'align_pm', pendingTasks: 2, executeTransitionAllowed: false,
    })).toBeNull()
    expect(resolveExplicitIntentAction('resume_execution', {
      state: 'exec', pendingTasks: 2, executeTransitionAllowed: false,
    })).toBeNull()
    expect(resolveExplicitIntentAction('create_agent', {
      state: 'exec', pendingTasks: 2, executeTransitionAllowed: true,
    })).toBeNull()
  })
})
