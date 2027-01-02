export type PermissionMode = 'default' | 'auto'

export const OPENCODE_PLATFORM = 'opencode'

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'default' || value === 'auto'
}

export function isOpenCodePlatform(platform: string | null | undefined): boolean {
  return platform === OPENCODE_PLATFORM
}
