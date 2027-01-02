import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  collectPosixDescendantPids,
  collectProtectedPosixAncestorPids,
  parseLsofCwdOutput,
  parseProcCmdline,
  parseProcStatPpid,
  parsePsOutput,
  selectPosixTaskPids,
  type PosixProcess,
} from '@/lib/adapter/posix-process-tree'
import { buildTaskProcessNeedles } from '@/lib/adapter/process-tree'

const ROOT = process.cwd()

describe('POSIX process-tree parsing & task cleanup (Linux / macOS)', () => {
  it('parses /proc/<pid>/stat ppid safely even when comm contains spaces and parentheses', () => {
    expect(parseProcStatPpid('1234 (node) S 1000 1234 1000 0 -1')).toBe(1000)
    expect(parseProcStatPpid('5678 (Web Content (isolated)) R 4321 5678 100')).toBe(4321)
    expect(parseProcStatPpid('999 (vite (dev) worker) S 1 999')).toBe(1)
    expect(parseProcStatPpid('malformed')).toBeNull()
    expect(parseProcStatPpid('123 (only-state) S')).toBeNull()
  })

  it('normalizes NUL-separated /proc/<pid>/cmdline buffers', () => {
    const buf = Buffer.from('node\x00/tmp/work/server.js\x00--port\x003001\x00', 'utf8')
    expect(parseProcCmdline(buf)).toBe('node /tmp/work/server.js --port 3001')
    expect(parseProcCmdline('')).toBe('')
  })

  it('parses ps -eo pid=,ppid=,command= and lsof -a -d cwd -F pn outputs', () => {
    const psOut = [
      '  100     1 /usr/bin/node /app/server.js',
      '  201   100 vite --port 5173',
      'bad line',
      '  305   201 esbuild --service=0.21',
    ].join('\n')
    expect(parsePsOutput(psOut)).toEqual([
      { pid: 100, ppid: 1, cmdline: '/usr/bin/node /app/server.js' },
      { pid: 201, ppid: 100, cmdline: 'vite --port 5173' },
      { pid: 305, ppid: 201, cmdline: 'esbuild --service=0.21' },
    ])

    const lsofOut = [
      'p100',
      'fcwd',
      'n/home/user/repo',
      'p201',
      'fcwd',
      'n/tmp/ws/tasks/task-123-4f2a8b6c/frontend',
    ].join('\n')
    const cwdMap = parseLsofCwdOutput(lsofOut)
    expect(cwdMap.get(100)).toBe('/home/user/repo')
    expect(cwdMap.get(201)).toBe('/tmp/ws/tasks/task-123-4f2a8b6c/frontend')
  })

  it('collects descendants while protecting host process, ancestor chain, and PID <= 1', () => {
    const procs: PosixProcess[] = [
      { pid: 1, ppid: 0, cmdline: '/sbin/init' },
      { pid: 50, ppid: 1, cmdline: 'systemd' },
      { pid: 500, ppid: 50, cmdline: 'node agenthub' }, // self
      { pid: 600, ppid: 500, cmdline: 'opencode acp' }, // root
      { pid: 601, ppid: 600, cmdline: 'node worker.js' },
      { pid: 602, ppid: 601, cmdline: 'python3 helper.py' },
      { pid: 700, ppid: 1, cmdline: 'unrelated daemon' },
    ]
    const protectedPids = collectProtectedPosixAncestorPids(procs, 500, 50)
    expect(protectedPids.has(500)).toBe(true)
    expect(protectedPids.has(50)).toBe(true)
    expect(protectedPids.has(1)).toBe(true)

    expect(collectPosixDescendantPids(600, procs, protectedPids)).toEqual([601, 602])
    // Even if asked to clean an ancestor root, self & ancestors stay protected
    expect(collectPosixDescendantPids(50, procs, protectedPids)).not.toContain(500)
  })

  it('selects task-scoped PIDs by cmdline or CWD without prefix collisions and expands descendants', () => {
    const taskId = 'task-123-4f2a8b6c'
    const worktree = `/tmp/agenthub-workspaces/s1/tasks/${taskId}`
    const needles = buildTaskProcessNeedles(worktree, taskId)

    const procs: PosixProcess[] = [
      { pid: 1, ppid: 0, cmdline: '/sbin/init', cwd: '/' },
      { pid: 80, ppid: 1, cmdline: `node agenthub ${worktree}`, cwd: worktree }, // ancestor
      { pid: 90, ppid: 80, cmdline: `vitest ${taskId}`, cwd: worktree }, // self
      // Matches by CWD inside worktree even with opaque cmdline
      { pid: 200, ppid: 1, cmdline: 'esbuild --service', cwd: `${worktree}/packages/web` },
      // Child of CWD-matched process (opaque cmdline + different cwd) -> expanded
      { pid: 201, ppid: 200, cmdline: 'worker-helper', cwd: '/tmp' },
      // Matches by cmdline needle
      { pid: 300, ppid: 1, cmdline: `python3 -m pytest ${worktree}/tests`, cwd: '/tmp' },
      // Prefix collision sibling directory MUST NOT match!
      { pid: 400, ppid: 1, cmdline: 'vite', cwd: `${worktree}-other` },
      // Unrelated process
      { pid: 500, ppid: 1, cmdline: 'nginx', cwd: '/var/www' },
    ]

    const protectedPids = collectProtectedPosixAncestorPids(procs, 90, 80)
    const selected = selectPosixTaskPids(procs, worktree, needles, protectedPids)
    expect(selected.sort((a, b) => a - b)).toEqual([200, 201, 300])
  })

  it('wires POSIX detached process-group isolation and ships LF Unix scripts & Docker files', () => {
    const acpSrc = readFileSync(join(ROOT, 'src/lib/adapter/acp-adapter.ts'), 'utf8')
    const proofSrc = readFileSync(join(ROOT, 'src/lib/services/task-proof.ts'), 'utf8')
    expect(acpSrc).toContain("process.platform !== 'win32' ? { detached: true }")
    expect(proofSrc).toContain("process.platform !== 'win32' ? { detached: true }")

    for (const rel of [
      'scripts/unix/start-agenthub.sh',
      'scripts/unix/stop-agenthub.sh',
      'scripts/unix/install-acp-adapters.sh',
      'scripts/docker-entrypoint.sh',
      'Dockerfile',
      'docker-compose.yml',
      '.dockerignore',
    ]) {
      const abs = join(ROOT, rel)
      expect(existsSync(abs), `${rel} should exist`).toBe(true)
      if (rel.endsWith('.sh')) {
        const content = readFileSync(abs, 'utf8')
        expect(content.includes('\r\n'), `${rel} must use LF line endings`).toBe(false)
        expect(content.startsWith('#!/usr/bin/env bash\n'), `${rel} must start with bash shebang`).toBe(true)
      }
    }
  })
})
