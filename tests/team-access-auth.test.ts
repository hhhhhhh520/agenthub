import { describe, it, expect, afterEach } from 'vitest'
import {
  ACCESS_COOKIE_NAME,
  evaluateAccessRequest,
  sanitizeLoginRedirect,
  signAccessCookie,
  verifyAccessCookie,
} from '@/lib/contracts/access-auth'
import { POST as loginPost, DELETE as logoutDelete } from '@/app/api/auth/session/route'

describe('LAN access gate (access-auth L0 contract)', () => {
  const prevAdmin = process.env.AGENTHUB_ACCESS_TOKEN
  const prevReadonly = process.env.AGENTHUB_READONLY_TOKEN

  afterEach(() => {
    if (prevAdmin === undefined) delete process.env.AGENTHUB_ACCESS_TOKEN
    else process.env.AGENTHUB_ACCESS_TOKEN = prevAdmin
    if (prevReadonly === undefined) delete process.env.AGENTHUB_READONLY_TOKEN
    else process.env.AGENTHUB_READONLY_TOKEN = prevReadonly
  })

  it('allows all requests seamlessly when no access tokens are configured', () => {
    const res = evaluateAccessRequest({
      pathname: '/api/sessions',
      method: 'POST',
      env: {},
    })
    expect(res).toEqual({ allowed: true, enabled: false, role: 'admin' })
  })

  it('enforces 401 on API, redirects pages to /login, and restricts readonly token to safe HTTP methods', () => {
    const env = {
      AGENTHUB_ACCESS_TOKEN: 'admin-secret-123',
      AGENTHUB_READONLY_TOKEN: 'viewer-secret-456',
    } as unknown as NodeJS.ProcessEnv

    // Unauthenticated API -> 401
    const unauthApi = evaluateAccessRequest({ pathname: '/api/sessions', method: 'GET', env })
    expect(unauthApi.allowed).toBe(false)
    expect(unauthApi.status).toBe(401)
    expect(unauthApi.errorCode).toBe('UNAUTHORIZED')

    // Unauthenticated Page -> redirectToLogin
    const unauthPage = evaluateAccessRequest({ pathname: '/chat', method: 'GET', env })
    expect(unauthPage.allowed).toBe(false)
    expect(unauthPage.redirectToLogin).toBe(true)

    // Public auth paths stay accessible
    expect(evaluateAccessRequest({ pathname: '/login', method: 'GET', env }).allowed).toBe(true)
    expect(evaluateAccessRequest({ pathname: '/api/auth/session', method: 'POST', env }).allowed).toBe(true)

    // Admin Bearer allows writes
    const adminPost = evaluateAccessRequest({
      pathname: '/api/sessions',
      method: 'POST',
      authorizationHeader: 'Bearer admin-secret-123',
      env,
    })
    expect(adminPost).toEqual({ allowed: true, enabled: true, role: 'admin' })

    // Readonly Bearer allows GET but rejects POST/PUT/DELETE with 403
    const roGet = evaluateAccessRequest({
      pathname: '/api/sessions',
      method: 'GET',
      authorizationHeader: 'Bearer viewer-secret-456',
      env,
    })
    expect(roGet).toEqual({ allowed: true, enabled: true, role: 'readonly' })

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const roMut = evaluateAccessRequest({
        pathname: '/api/sessions/abc/chat',
        method,
        authorizationHeader: 'Bearer viewer-secret-456',
        env,
      })
      expect(roMut.allowed).toBe(false)
      expect(roMut.status).toBe(403)
      expect(roMut.errorCode).toBe('READ_ONLY_ACCESS')
    }

    // Signed cookies do not contain plaintext token and invalidate when secret rotates
    const cookie = signAccessCookie('admin', 'admin-secret-123')
    expect(cookie).not.toContain('admin-secret-123')
    expect(verifyAccessCookie(cookie, env)).toBe('admin')
    expect(verifyAccessCookie(cookie, { AGENTHUB_ACCESS_TOKEN: 'rotated-secret' } as unknown as NodeJS.ProcessEnv)).toBeNull()
    expect(verifyAccessCookie(cookie + '0', env)).toBeNull()
  })

  it('prevents open redirect attacks on login next parameter', () => {
    expect(sanitizeLoginRedirect('/chat?session=123')).toBe('/chat?session=123')
    expect(sanitizeLoginRedirect('https://evil.example/phish')).toBe('/')
    expect(sanitizeLoginRedirect('//evil.example')).toBe('/')
    expect(sanitizeLoginRedirect('/\\evil')).toBe('/')
    expect(sanitizeLoginRedirect('/login?next=/')).toBe('/')
  })

  it('POST/DELETE /api/auth/session issues and clears HttpOnly signed cookie', async () => {
    process.env.AGENTHUB_ACCESS_TOKEN = 'route-admin-secret'
    process.env.AGENTHUB_READONLY_TOKEN = 'route-ro-secret'

    const bad = await loginPost(new Request('http://localhost/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    }))
    expect(bad.status).toBe(401)

    const ok = await loginPost(new Request('http://localhost/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'route-ro-secret' }),
    }))
    expect(ok.status).toBe(200)
    const okJson = await ok.json()
    expect(okJson.role).toBe('readonly')
    const setCookie = ok.headers.get('set-cookie') || ''
    expect(setCookie).toContain(`${ACCESS_COOKIE_NAME}=v1%3Areadonly%3A`)
    expect(setCookie.toLowerCase()).toContain('httponly')
    expect(setCookie).not.toContain('route-ro-secret')

    const out = await logoutDelete()
    expect(out.status).toBe(200)
    expect(out.headers.get('set-cookie') || '').toContain('Max-Age=0')
  })
})
