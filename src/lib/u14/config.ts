/** U14 feature/config helpers. */
import { tmpdir } from 'os'
import { join } from 'path'

export function isU14Enabled(): boolean {
  return process.env.AGENTHUB_U14_ISOLATION === 'on'
}

export function getWorkspaceRoot(): string {
  return process.env.AGENTHUB_WORKSPACE_ROOT || join(tmpdir(), 'agenthub-workspaces')
}
