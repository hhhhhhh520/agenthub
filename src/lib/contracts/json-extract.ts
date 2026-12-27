/**
 * Pure JSON extraction from LLM prose / fenced Markdown replies (L0 contract layer, zero I/O).
 */

function missingRequiredKey(value: unknown, requiredKeys?: string[]): string | null {
  if (!requiredKeys || requiredKeys.length === 0) return null
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return requiredKeys[0]
  }
  const obj = value as Record<string, unknown>
  for (const key of requiredKeys) {
    if (!(key in obj)) return key
  }
  return null
}

/**
 * Extract balanced JSON object/array candidates from arbitrary text while
 * respecting JSON string literals and continuing past non-JSON braces.
 */
export function extractBalancedJsonValues(text: string): unknown[] {
  const values: unknown[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch !== '{' && ch !== '[') {
      i++
      continue
    }
    const opener = ch
    const closer = opener === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1

    for (let j = i; j < text.length; j++) {
      const c = text[j]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (c === '\\') {
          escaped = true
        } else if (c === '"') {
          inString = false
        }
        continue
      }
      if (c === '"') {
        inString = true
        continue
      }
      if (c === opener) depth++
      else if (c === closer) {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }

    if (end !== -1) {
      const slice = text.slice(i, end + 1)
      try {
        values.push(JSON.parse(slice))
        i = end + 1
        continue
      } catch {
        // Not valid JSON (e.g. `{placeholder}` in prose); advance past opening char and keep scanning.
      }
    }
    i++
  }
  return values
}

/**
 * Collect all parseable JSON values from `text`: direct JSON, markdown code
 * fences, and balanced `{...}` / `[...]` values embedded in prose.
 */
export function extractJsonCandidates(text: string): unknown[] {
  if (!text || typeof text !== 'string') return []
  const candidates: unknown[] = []

  try {
    candidates.push(JSON.parse(text))
  } catch { /* fall through */ }

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fenceMatch: RegExpExecArray | null
  while ((fenceMatch = fenceRe.exec(text)) !== null) {
    try {
      candidates.push(JSON.parse(fenceMatch[1].trim()))
    } catch { /* fall through */ }
  }

  for (const val of extractBalancedJsonValues(text)) {
    candidates.push(val)
  }
  return candidates
}

export function parseJSON<T>(text: string, requiredKeys?: string[]): T {
  const candidates: unknown[] = []

  // 1. Try direct parse first
  try {
    const direct = JSON.parse(text)
    if (!missingRequiredKey(direct, requiredKeys)) {
      return direct as T
    }
    candidates.push(direct)
  } catch { /* fall through */ }

  // 2. Scan all markdown code fences
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fenceMatch: RegExpExecArray | null
  while ((fenceMatch = fenceRe.exec(text)) !== null) {
    try {
      candidates.push(JSON.parse(fenceMatch[1].trim()))
    } catch { /* fall through */ }
  }

  // 3. Scan balanced JSON objects/arrays in prose (string-aware, skips non-JSON braces)
  for (const val of extractBalancedJsonValues(text)) {
    candidates.push(val)
  }

  if (candidates.length === 0) {
    throw new Error(`Failed to parse JSON from: ${text.slice(0, 200)}`)
  }

  if (!requiredKeys || requiredKeys.length === 0) {
    return candidates[0] as T
  }

  // Prefer the LAST candidate satisfying all requiredKeys so replies quoting
  // earlier JSON examples before the final structured payload succeed.
  for (let i = candidates.length - 1; i >= 0; i--) {
    if (!missingRequiredKey(candidates[i], requiredKeys)) {
      return candidates[i] as T
    }
  }

  const missing = missingRequiredKey(candidates[0], requiredKeys)
  throw new Error(`Missing required field: ${missing}`)
}
