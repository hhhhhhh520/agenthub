/**
 * Pure directory-scope helpers for optional `capabilities.allowedScopes`
 * (L0 contract layer, zero I/O).
 *
 * A scope is a normalized directory subtree pattern like `tests/**` or
 * `frontend/src/**`. Files inside an allowed scope are allowed extra outputs
 * of a task (still subject to sensitive-path blocking); required deliverables
 * remain declared explicitly in `declaredFiles`.
 */

/** Lowercase, forward-slash, strip leading `./` and trailing slashes. */
export function normalizePathForScope(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
}

/**
 * Normalize a raw scope declaration to `<dir>/**`.
 * Returns null for empty/absolute/traversal/wildcard-not-trailing patterns.
 */
export function normalizeScopePattern(raw: string): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!s) return null
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null
  if (s.endsWith('/**')) s = s.slice(0, -3)
  s = s.replace(/\/+$/, '')
  if (!s || s.includes('*') || s.includes('?') || s.includes('[') || s.includes(']')) return null
  const parts = s.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some(part => part === '.' || part === '..')) return null
  return `${parts.join('/').toLowerCase()}/**`
}

export function isNormalizedScope(scope: string): boolean {
  if (typeof scope !== 'string' || !scope.endsWith('/**')) return false
  return normalizeScopePattern(scope) === scope
}

export function scopeRoot(scope: string): string {
  return scope.endsWith('/**') ? scope.slice(0, -3) : scope
}

export function scopeContainsPath(scope: string, filePath: string): boolean {
  if (!scope.endsWith('/**') || typeof filePath !== 'string') return false
  const raw = filePath.trim().replace(/\\/g, '/')
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return false
  const stripped = raw.replace(/^\.\//, '')
  const segments = stripped.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(seg => seg === '.' || seg === '..')) return false
  const root = scopeRoot(scope)
  const normalized = segments.join('/').toLowerCase()
  return normalized.startsWith(root + '/')
}

export function isPathInAllowedScopes(filePath: string, scopes: readonly string[] | undefined): boolean {
  if (!scopes || scopes.length === 0) return false
  return scopes.some(scope => scopeContainsPath(scope, filePath))
}

export function scopesOverlap(a: string, b: string): boolean {
  const ra = scopeRoot(a)
  const rb = scopeRoot(b)
  if (!ra || !rb) return false
  return ra === rb || ra.startsWith(rb + '/') || rb.startsWith(ra + '/')
}
