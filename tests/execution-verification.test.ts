import { describe, expect, it } from 'vitest'
import { evaluateSystemVerification, verificationPassed } from '../src/lib/execution/verification'

function verifyTask(result: string | null, status = 'completed') {
  return {
    id: 'verify-1',
    description: '[系统验证任务] 验证产出物是否真实可用',
    status,
    result,
  }
}

describe('U14 system verification gate', () => {
  it('accepts only an explicit pass', () => {
    expect(verificationPassed('验证通过')).toBe(true)
    expect(verificationPassed('三项全部通过')).toBe(true)
    expect(verificationPassed('结论：**不通过**，index.html 未引用 styles.css')).toBe(false)
    expect(verificationPassed('验证未通过：app.js 不可用')).toBe(false)
    expect(verificationPassed('单项语法验证通过。最终结论：失败，集成页面仍不可用')).toBe(false)
    expect(verificationPassed('验证通过。最终结论：失败，页面不可用')).toBe(false)
    expect(verificationPassed('单项检查完成。最终结论：**通过**，可交付')).toBe(true)
    expect(verificationPassed('最终结论：**验证通过**')).toBe(true)
    expect(verificationPassed('最终结论：**验证不通过**')).toBe(false)
    expect(verificationPassed('')).toBe(false)
    expect(verificationPassed(null)).toBe(false)
  })

  it('blocks a completed verification task whose result failed', () => {
    const gate = evaluateSystemVerification([verifyTask('结论：不通过')])
    expect(gate.ok).toBe(false)
    expect(gate.failedTaskIds).toEqual(['verify-1'])
  })

  it('identifies verification tasks by stable id even after the description is edited', () => {
    const edited = {
      ...verifyTask('最终结论：失败，页面不可用'),
      description: '重新检查页面是否能运行',
    }
    const gate = evaluateSystemVerification([edited])
    expect(gate.ok).toBe(false)
    expect(gate.failedTaskIds).toEqual(['verify-1'])
  })

  it('blocks a verification task that did not complete', () => {
    const gate = evaluateSystemVerification([verifyTask('验证通过', 'blocked')])
    expect(gate.ok).toBe(false)
    expect(gate.failedTaskIds).toEqual(['verify-1'])
  })

  it('allows sessions without a system verification task', () => {
    expect(evaluateSystemVerification([
      { id: 't1', description: '普通代码任务', status: 'completed', result: 'ok' },
    ])).toEqual({ ok: true, failedTaskIds: [] })
  })

  it('allows a completed verification task that explicitly passed', () => {
    expect(evaluateSystemVerification([verifyTask('全部通过，验证通过')]).ok).toBe(true)
  })
})
