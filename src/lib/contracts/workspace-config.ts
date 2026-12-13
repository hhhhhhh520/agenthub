/** Pure workspace feature/path configuration (L0 contract layer, zero internal dependencies). */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** U14 defaults on; only an explicit `off` disables it (escape hatch). */
export function isU14Enabled(): boolean {
  return process.env.AGENTHUB_U14_ISOLATION !== 'off'
}

export function getWorkspaceRoot(): string {
  return process.env.AGENTHUB_WORKSPACE_ROOT || join(tmpdir(), 'agenthub-workspaces')
}
