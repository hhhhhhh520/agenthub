import { NextResponse, type NextRequest } from 'next/server'
import {
  ACCESS_COOKIE_NAME,
  evaluateAccessRequest,
  sanitizeLoginRedirect,
} from '@/lib/contracts/access-auth'

export function proxy(request: NextRequest) {
  const decision = evaluateAccessRequest({
    pathname: request.nextUrl.pathname,
    method: request.method,
    authorizationHeader: request.headers.get('authorization'),
    cookieValue: request.cookies.get(ACCESS_COOKIE_NAME)?.value,
  })

  if (!decision.enabled) {
    const requestHeaders = new Headers(request.headers)
    requestHeaders.delete('x-agenthub-access-role')
    return NextResponse.next({ request: { headers: requestHeaders } })
  }

  if (!decision.allowed) {
    if (decision.redirectToLogin) {
      const loginUrl = new URL('/login', request.url)
      const nextPath = sanitizeLoginRedirect(`${request.nextUrl.pathname}${request.nextUrl.search}`)
      if (nextPath !== '/') loginUrl.searchParams.set('next', nextPath)
      return NextResponse.redirect(loginUrl)
    }
    return NextResponse.json(
      { error: decision.errorCode || 'UNAUTHORIZED', message: decision.message || '未授权访问' },
      { status: decision.status || 401 },
    )
  }

  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-agenthub-access-role', decision.role)
  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set('x-agenthub-access-role', decision.role)
  return response
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icon.svg).*)'],
}
