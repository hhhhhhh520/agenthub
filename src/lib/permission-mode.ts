export type PermissionMode = 'default' | 'auto'

export const OPENCODE_PLATFORM = 'opencode'

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'default' || value === 'auto'
}

export function isOpenCodePlatform(platform: string | null | undefined): boolean {
  return platform === OPENCODE_PLATFORM
}

/**
 * ACP 统一接入后，OpenCode 通过 `OPENCODE_CONFIG_CONTENT` 支持标准 `permission_request`
 * 逐次确认，不再强制锁死到自动模式。保留导出函数签名供既有调用方与解析入口使用。
 */
export function requiresAutoForOpenCode(
  platforms: Array<string | null | undefined>,
): boolean {
  void platforms
  return false
}

/** 会话权限：统一入口，按用户请求保留 `default` / `auto` 选择。 */
export function resolveSessionPermissionMode(
  requested: PermissionMode,
  platforms: Array<string | null | undefined>,
): PermissionMode {
  void platforms
  return requested
}

/** OpenCode 在 ACP 下已支持默认模式逐次确认，不再弹过时的 headless 拒绝警告。 */
export function needsOpenCodePermissionWarning(
  mode: PermissionMode | string | null | undefined,
  platforms: Array<string | null | undefined>,
): boolean {
  void mode
  void platforms
  return false
}
