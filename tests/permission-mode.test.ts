import { describe, expect, it } from 'vitest'
import {
  isOpenCodePlatform,
  isPermissionMode,
  needsOpenCodePermissionWarning,
  requiresAutoForOpenCode,
  resolveSessionPermissionMode,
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

  it('does not force auto for OpenCode under ACP interactive permissions', () => {
    expect(requiresAutoForOpenCode(['claude-code', 'opencode'])).toBe(false)
    expect(requiresAutoForOpenCode(['claude-code'])).toBe(false)
    expect(requiresAutoForOpenCode([])).toBe(false)
  })

  it('preserves requested default and auto modes for OpenCode and other platforms', () => {
    expect(resolveSessionPermissionMode('default', ['opencode'])).toBe('default')
    expect(resolveSessionPermissionMode('default', ['claude-code'])).toBe('default')
    expect(resolveSessionPermissionMode('auto', ['claude-code'])).toBe('auto')
    expect(resolveSessionPermissionMode('auto', ['opencode'])).toBe('auto')
  })

  it('does not show legacy headless rejection warning for OpenCode default mode', () => {
    expect(needsOpenCodePermissionWarning('default', ['opencode'])).toBe(false)
    expect(needsOpenCodePermissionWarning('default', ['claude-code'])).toBe(false)
    expect(needsOpenCodePermissionWarning('auto', ['opencode'])).toBe(false)
  })
})
