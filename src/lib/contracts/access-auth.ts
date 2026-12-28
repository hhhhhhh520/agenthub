/**
 * Optional LAN / small-team access gate (pure L0 contract, zero DB/subprocess).
 *
 * - Disabled by default when neither `AGENTHUB_ACCESS_TOKEN` nor
 *   `AGENTHUB_READONLY_TOKEN` is configured (preserves zero-friction local mode).
 * - Supports `Authorization: Bearer <token>` for scripts/APIs and HMAC-signed
 *   HttpOnly cookies for browser sessions (raw token is never stored in cookies).
 * - Optional read-only token allows GET/HEAD/OPTIONS inspection while blocking
 *   all mutating methods (POST/PUT/PATCH/DELETE) with HTTP 403.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export const ACCESS_COOKIE_NAME = 'agenthub_access_session'
export type AccessRole = 'admin' | 'readonly' | 'none'

export interface AccessAuthConfig {
  enabled: boolean
  adminToken: string
  readonlyToken: string
  readOnlySupported: boolean
}

export interface AccessEvaluationInput {
  pathname: string
  method: string
  authorizationHeader?: string | null
  cookieValue?: string | null
  env?: NodeJS.ProcessEnv
}

export interface AccessEvaluationResult {
  allowed: boolean
  enabled: boolean
  role: AccessRole
  status?: 401 | 403
  errorCode?: 'UNAUTHORIZED' | 'READ_ONLY_ACCESS'
  message?: string
  redirectToLogin?: boolean
}

const COOKIE_VERSION = 'v1'
const PUBLIC_PATHS = new Set(['/login', '/api/auth/status', '/api/auth/session', '/favicon.ico', '/icon.svg'])
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function getAccessAuthConfig(env: NodeJS.ProcessEnv = process.env): AccessAuthConfig {
  const adminToken = (env.AGENTHUB_ACCESS_TOKEN || '').trim()
  const readonlyToken = (env.AGENTHUB_READONLY_TOKEN || '').trim()
  return {
    enabled: Boolean(adminToken || readonlyToken),
    adminToken,
    readonlyToken,
    readOnlySupported: Boolean(readonlyToken),
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function hmacForRole(role: 'admin' | 'readonly', secret: string): string {
  return createHmac('sha256', secret)
    .update(`agenthub:${COOKIE_VERSION}:${role}`)
    .digest('hex')
}

export function signAccessCookie(role: 'admin' | 'readonly', secret: string): string {
  return `${COOKIE_VERSION}:${role}:${hmacForRole(role, secret)}`
}

export function verifyAccessToken(
  rawToken: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): 'admin' | 'readonly' | null {
  const token = (rawToken || '').trim()
  if (!token) return null
  const cfg = getAccessAuthConfig(env)
  if (cfg.adminToken && constantTimeEquals(token, cfg.adminToken)) return 'admin'
  if (cfg.readonlyToken && constantTimeEquals(token, cfg.readonlyToken)) return 'readonly'
  return null
}

export function verifyAccessCookie(
  cookieValue: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): 'admin' | 'readonly' | null {
  if (!cookieValue) return null
  const parts = cookieValue.trim().split(':')
  if (parts.length !== 3) return null
  const [version, role, digest] = parts
  if (version !== COOKIE_VERSION || !digest) return null
  if (role !== 'admin' && role !== 'readonly') return null
  const cfg = getAccessAuthConfig(env)
  const secret = role === 'admin' ? cfg.adminToken : cfg.readonlyToken
  if (!secret) return null
  const expected = hmacForRole(role, secret)
  return constantTimeEquals(digest, expected) ? role : null
}

export function extractBearerToken(authorizationHeader?: string | null): string | null {
  if (!authorizationHeader) return null
  const match = authorizationHeader.trim().match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : null
}

export function resolveRequestRole(
  authorizationHeader?: string | null,
  cookieValue?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): { enabled: boolean; role: AccessRole } {
  const cfg = getAccessAuthConfig(env)
  if (!cfg.enabled) return { enabled: false, role: 'admin' }
  const bearer = extractBearerToken(authorizationHeader)
  if (bearer) {
    const byBearer = verifyAccessToken(bearer, env)
    if (byBearer) return { enabled: true, role: byBearer }
  }
  const byCookie = verifyAccessCookie(cookieValue, env)
  if (byCookie) return { enabled: true, role: byCookie }
  return { enabled: true, role: 'none' }
}

export function isPublicAccessPath(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true
  if (pathname.startsWith('/_next/')) return true
  return false
}

/** Prevent open redirects on `/login?next=...`. Only allows same-origin relative paths. */
export function sanitizeLoginRedirect(rawNext?: string | null): string {
  const value = (rawNext || '').trim()
  if (!value || !value.startsWith('/')) return '/'
  if (value.startsWith('//') || value.startsWith('/\\') || /[\r\n]/.test(value)) return '/'
  if (value === '/login' || value.startsWith('/login?')) return '/'
  return value
}

export function evaluateAccessRequest(input: AccessEvaluationInput): AccessEvaluationResult {
  const cfg = getAccessAuthConfig(input.env)
  if (!cfg.enabled) {
    return { allowed: true, enabled: false, role: 'admin' }
  }

  const { role } = resolveRequestRole(input.authorizationHeader, input.cookieValue, input.env)
  if (isPublicAccessPath(input.pathname)) {
    return { allowed: true, enabled: true, role }
  }

  const isApi = input.pathname.startsWith('/api/')
  if (role === 'none') {
    if (isApi) {
      return {
        allowed: false,
        enabled: true,
        role: 'none',
        status: 401,
        errorCode: 'UNAUTHORIZED',
        message: '需要局域网访问口令（Bearer Token 或登录 Cookie）',
      }
    }
    return {
      allowed: false,
      enabled: true,
      role: 'none',
      redirectToLogin: true,
    }
  }

  const method = input.method.toUpperCase()
  if (role === 'readonly' && !SAFE_HTTP_METHODS.has(method)) {
    return {
      allowed: false,
      enabled: true,
      role: 'readonly',
      status: 403,
      errorCode: 'READ_ONLY_ACCESS',
      message: '当前为只读访问令牌，无法执行修改或触发执行操作',
    }
  }

  return { allowed: true, enabled: true, role }
}
