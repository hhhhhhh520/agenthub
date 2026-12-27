import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { git, gitBuffer } from '../src/lib/u14/git'

describe('gitBuffer preserves binary bytes', () => {
  let dir: string
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x01])
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'u14-bin-'))
    git(['init', '-q'], dir)
    git(['config', 'user.email', 't@t'], dir)
    git(['config', 'user.name', 't'], dir)
    writeFileSync(join(dir, 'a.bin'), bytes)
    git(['add', '-A'], dir)
    git(['commit', '-qm', 'bin'], dir)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('returns a Buffer identical to the committed blob', () => {
    const out = gitBuffer(['-C', dir, 'show', 'HEAD:a.bin'])
    expect(Buffer.isBuffer(out)).toBe(true)
    expect(Buffer.compare(out, bytes)).toBe(0)
  })
})
