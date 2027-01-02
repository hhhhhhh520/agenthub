import { describe, expect, it } from 'vitest'
import {
  isOpenCodePlatform,
  isPermissionMode,
} from '../src/lib/permission-mode'

describe('permission-mode', () => {
  it('validates permission modes', () => {
    expect(isPermissionMode('default')).toBe(true)
    expect(isPermissionMode('auto')).toBe(true)
    expect(isPermissionMode('yolo')).toBe(false)
    expect(isPermissionMode(null)).toBe(false)
  })

  it('detects OpenCode platforms', () => {
    expect(isOpenCodePlatform('opencode')).toBe(true)
    expect(isOpenCodePlatform('claude-code')).toBe(false)
    expect(isOpenCodePlatform(undefined)).toBe(false)
  })
})
