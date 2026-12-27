import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import {
  ACCESS_COOKIE_NAME,
  getAccessAuthConfig,
  resolveRequestRole,
} from '@/lib/contracts/access-auth'

export async function GET(request: Request) {
  const cfg = getAccessAuthConfig()
  const cookieStore = await cookies()
  const cookieVal = cookieStore.get(ACCESS_COOKIE_NAME)?.value
  const { role } = resolveRequestRole(request.headers.get('authorization'), cookieVal)

  return NextResponse.json({
    enabled: cfg.enabled,
    authenticated: !cfg.enabled || role !== 'none',
    role,
    readOnlySupported: cfg.readOnlySupported,
  })
}
