import { describe, it, expect, afterEach } from 'vitest'
import { isU14Enabled } from '@/lib/u14/config'

const original = process.env.AGENTHUB_U14_ISOLATION

afterEach(() => {
  if (original === undefined) delete process.env.AGENTHUB_U14_ISOLATION
  else process.env.AGENTHUB_U14_ISOLATION = original
})

describe('U14 default switch', () => {
  it('未设置时默认开启', () => {
    delete process.env.AGENTHUB_U14_ISOLATION
    expect(isU14Enabled()).toBe(true)
  })

  it('显式 off 时关闭（逃生门）', () => {
    process.env.AGENTHUB_U14_ISOLATION = 'off'
    expect(isU14Enabled()).toBe(false)
  })

  it('显式 on 时开启', () => {
    process.env.AGENTHUB_U14_ISOLATION = 'on'
    expect(isU14Enabled()).toBe(true)
  })
})
