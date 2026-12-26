/**
 * Pure L0 helper for sanitizing child-process environments.
 *
 * AgentHub itself often runs under `next start` (`NODE_ENV=production`) with its
 * own `DATABASE_URL`, `PORT`, `NEXT_*`, and `AGENTHUB_*` runtime variables.
 * Stripping host-server variables before spawning agent CLIs or project
 * acceptance commands prevents the orchestrator from polluting target projects
 * (e.g. `npm install` skipping devDependencies or React `act()` failing under
 * production mode, or a target app accidentally opening AgentHub's SQLite DB).
 */

const STRIPPED_HOST_ENV_EXACT = new Set([
  'NODE_ENV',
  'DATABASE_URL',
  'PORT',
  'HOSTNAME',
])

const STRIPPED_HOST_ENV_PREFIXES = [
  'NEXT_',
  '__NEXT_',
  'AGENTHUB_',
] as const

export function isHostRuntimeEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (STRIPPED_HOST_ENV_EXACT.has(upper)) return true
  return STRIPPED_HOST_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))
}

/**
 * Copy `baseEnv` while removing AgentHub host-server variables, then apply
 * explicit `overrides` (entries with `undefined` value are omitted).
 * On Windows (`caseInsensitive = true`), overrides replace any existing key
 * differing only in casing (e.g. `Temp` vs `TEMP`) so child processes never
 * receive duplicate env entries.
 */
export function buildSanitizedChildEnv(
  overrides?: Record<string, string | undefined>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  caseInsensitive: boolean = process.platform === 'win32',
): NodeJS.ProcessEnv {
  const clean: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (isHostRuntimeEnvKey(key)) continue
    clean[key] = value
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (caseInsensitive) {
        const lower = key.toLowerCase()
        for (const existingKey of Object.keys(clean)) {
          if (existingKey.toLowerCase() === lower) {
            delete clean[existingKey]
          }
        }
      }
      if (value === undefined) {
        delete clean[key]
      } else {
        clean[key] = value
      }
    }
  }
  return clean as NodeJS.ProcessEnv
}
