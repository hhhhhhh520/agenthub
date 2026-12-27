import { describe, expect, it } from 'vitest'
import { buildTaskAttemptDescription, lastCorrectionMessage } from '../src/lib/execution/retry-input'

describe('retry input', () => {
  const trace = JSON.stringify([
    { event: 'start' },
    { event: 'correction', message: '第一次问题', attempt: 1 },
    { event: 'start' },
    { event: 'correction', message: '第二次问题：id 不匹配', attempt: 2 },
  ])

  it('uses the original description on the first attempt', () => {
    expect(buildTaskAttemptDescription({ description: '实现页面', correctionCount: 0, trace })).toBe('实现页面')
  })

  it('injects the last correction note when retrying', () => {
    const desc = buildTaskAttemptDescription({ description: '实现页面', correctionCount: 2, trace })
    expect(desc).toContain('[上次问题] 第二次问题：id 不匹配')
    expect(desc).toContain('请避免重复此错误')
    expect(desc).toContain('实现页面')
  })

  it('falls back to the original description when no correction note exists', () => {
    expect(buildTaskAttemptDescription({ description: '实现页面', correctionCount: 1, trace: '[]' })).toBe('实现页面')
    expect(buildTaskAttemptDescription({ description: '实现页面', correctionCount: 1, trace: 'not-json' })).toBe('实现页面')
  })

  it('extracts the last correction message only', () => {
    expect(lastCorrectionMessage(trace)).toBe('第二次问题：id 不匹配')
    expect(lastCorrectionMessage('[]')).toBeNull()
    expect(lastCorrectionMessage(null)).toBeNull()
  })
})
