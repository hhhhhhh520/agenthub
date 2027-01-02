import { describe, it, expect } from 'vitest'
import {
  ORCHESTRATOR_DECISION_PROMPT,
  PM_CONFIRMATION_PROMPT,
  buildAgentQuestionPrompt,
  buildDiscussionPrompt,
} from '../src/lib/orchestrator/prompts'

describe('Prompt constants — structure validation', () => {
  it('ORCHESTRATOR_DECISION_PROMPT should define all 8 action types', () => {
    const actions = ['self', 'delegate', 'discuss', 'align_confirm', 'align_decompose', 'align_qa', 'execute', 'done']
    for (const action of actions) {
      expect(ORCHESTRATOR_DECISION_PROMPT, `should define action: ${action}`).toContain(`"${action}"`)
    }
  })

  it('ORCHESTRATOR_DECISION_PROMPT should have {agentList} placeholder', () => {
    expect(ORCHESTRATOR_DECISION_PROMPT).toContain('{agentList}')
  })

  it('ORCHESTRATOR_DECISION_PROMPT should include few-shot examples', () => {
    expect(ORCHESTRATOR_DECISION_PROMPT).toContain('示例')
    expect(ORCHESTRATOR_DECISION_PROMPT).toContain('align_confirm')
    expect(ORCHESTRATOR_DECISION_PROMPT).toContain('align_decompose')
  })

  it('PM_CONFIRMATION_PROMPT should have {userMessage} placeholder', () => {
    expect(PM_CONFIRMATION_PROMPT).toContain('{userMessage}')
    expect(PM_CONFIRMATION_PROMPT).toContain('产品经理')
  })
})

describe('buildAgentQuestionPrompt', () => {
  it('should interpolate all parameters into the prompt', () => {
    const prompt = buildAgentQuestionPrompt('前端工程师', 'React开发', '用户需要一个登录页面', '使用Next.js实现')
    expect(prompt).toContain('前端工程师')
    expect(prompt).toContain('React开发')
    expect(prompt).toContain('用户需要一个登录页面')
    expect(prompt).toContain('使用Next.js实现')
  })

  it('should format as agent role prompt with architect plan section', () => {
    const prompt = buildAgentQuestionPrompt('后端工程师', 'Node.js', '搭建API', 'Express方案')
    expect(prompt).toContain('你是后端工程师')
    expect(prompt).toContain('专长：Node.js')
    expect(prompt).toContain('用户需求：搭建API')
    expect(prompt).toContain('架构师方案：')
    expect(prompt).toContain('Express方案')
  })

  it('should include instruction to reply "无问题" if no questions', () => {
    const prompt = buildAgentQuestionPrompt('测试', 'QA', '需求', '方案')
    expect(prompt).toContain('无问题')
  })

  it('should handle empty strings gracefully', () => {
    const prompt = buildAgentQuestionPrompt('', '', '', '')
    expect(prompt).toContain('你是')
    expect(prompt).toContain('专长：')
    expect(prompt).toContain('用户需求：')
  })
})

describe('buildDiscussionPrompt', () => {
  it('should include round info and agent name', () => {
    const prompt = buildDiscussionPrompt(2, 5, '之前的发言内容...', '设计师')
    expect(prompt).toContain('第 2/5 轮')
    expect(prompt).toContain('设计师')
    expect(prompt).toContain('之前的发言内容')
  })

  it('should indicate first speaker when no previous opinions', () => {
    const prompt = buildDiscussionPrompt(1, 3, '', '架构师')
    expect(prompt).toContain('第一个发言')
    expect(prompt).toContain('架构师')
  })

  it('should include previous opinions when provided', () => {
    const prompt = buildDiscussionPrompt(3, 5, 'Agent A: 我认为...\nAgent B: 同意...', '测试工程师')
    expect(prompt).toContain('Agent A: 我认为...')
    expect(prompt).toContain('Agent B: 同意...')
    expect(prompt).not.toContain('第一个发言')
  })

  it('should handle last round', () => {
    const prompt = buildDiscussionPrompt(5, 5, '前面的讨论...', 'PM')
    expect(prompt).toContain('第 5/5 轮')
  })

  it('ISSUE-003: should forbid tool usage in discussion', () => {
    // 真回归守卫:讨论阶段禁止工具(防 Agent 读文件/查数据库产生
    // tool_use/status chunk 泄漏进讨论输出)
    const prompt = buildDiscussionPrompt(1, 3, '', '后端工程师')
    expect(prompt).toContain('禁止使用任何工具')
  })

  it('includes the discussion topic on every round', () => {
    const prompt = buildDiscussionPrompt(1, 3, '', '架构师', 'ACP 统一接入的价值')
    expect(prompt).toContain('本轮议题：ACP 统一接入的价值')
  })
})
