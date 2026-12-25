/**
 * Project spec reader (Phase 2.10 P0): returns the full spec text (no silent
 * 12k truncation) plus its workspace-relative path so prompts can point the
 * read-only architect at the original file when the prompt copy is clipped.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SPEC_CANDIDATES = ['EVAL_SPEC.md', 'SPEC.md', 'PRD.md', 'docs/EVAL_SPEC.md']

export interface ProjectSpecInfo {
  text: string
  relativePath: string
}

export function readProjectSpecIfPresent(projectDir?: string | null): ProjectSpecInfo | undefined {
  const dir = projectDir?.trim()
  if (!dir) return undefined
  for (const name of SPEC_CANDIDATES) {
    try {
      const full = join(/* turbopackIgnore: true */ dir, name)
      if (existsSync(full) && statSync(full).isFile()) {
        const text = readFileSync(full, 'utf8')
        return { text, relativePath: name }
      }
    } catch {
      // Ignore unreadable spec files
    }
  }
  return undefined
}
