import { NextResponse } from 'next/server'
import {
  ACCESS_COOKIE_NAME,
  getAccessAuthConfig,
  signAccessCookie,
  verifyAccessToken,
} from '@/lib/contracts/access-auth'
import { hasLoneSurrogates } from '@/lib/utils'

export async function POST(request: Request) {
  const cfg = getAccessAuthConfig()
  if (!cfg.enabled) {
    return NextResponse.json({ ok: true, enabled: false, role: 'admin' })
  }

  let body: { token?: unknown }
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'INVALID_BODY', message: '请求体必须是 JSON 对象' }, { status: 400 })
    }
    body = parsed as { token?: unknown }
  } catch {
    return NextResponse.json({ error: 'INVALID_JSON', message: '无法解析 JSON 请求体' }, { status: 400 })
  }

  const token = typeof body.token === 'string' ? body.token : ''
  if (!token.trim() || hasLoneSurrogates(token)) {
    return NextResponse.json({ error: 'INVALID_TOKEN', message: '请输入有效的访问口令' }, { status: 400 })
  }

  const role = verifyAccessToken(token)
  if (!role) {
    return NextResponse.json({ error: 'INVALID_CREDENTIALS', message: '访问口令错误' }, { status: 401 })
  }

  const secret = role === 'admin' ? cfg.adminToken : cfg.readonlyToken
  const signed = signAccessCookie(role, secret)
  const response = NextResponse.json({ ok: true, enabled: true, role })
  response.cookies.set(ACCESS_COOKIE_NAME, signed, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 14,
  })
  return response
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true })
  response.cookies.set(ACCESS_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  })
  return response
}
