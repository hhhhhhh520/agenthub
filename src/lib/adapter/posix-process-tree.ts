/**
 * POSIX (Linux / macOS) process-tree & task-scoped orphan cleanup helpers.
 *
 * Mirrors the Windows process-tree safety invariants in `process-tree.ts`:
 * - Pure parsers (`parseProcStatPpid`, `parsePsOutput`, `parseLsofCwdOutput`,
 *   `selectPosixTaskPids`, `collectPosixDescendantPids`) are OS-independent so
 *   they are deterministically verified on both Windows and Linux CI.
 * - On Linux, inspects `/proc/<pid>/{stat,cmdline,cwd}` directly (no shell).
 * - On macOS (or systems without `/proc`), falls back to `ps -eo pid=,ppid=,command=`
 *   and best-effort `lsof -a -d cwd -F pn`.
 * - Always protects PID <= 1, the host Node process, and its full ancestor chain.
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

export interface PosixProcess {
  pid: number
  ppid: number
  cmdline: string
  cwd?: string
}

/**
 * Parse `ppid` from Linux `/proc/<pid>/stat`.
 * Format: `<pid> (<comm>) <state> <ppid> ...` where `<comm>` may contain spaces
 * and parentheses, so always split after the LAST `)`.
 */
export function parseProcStatPpid(statContent: string): number | null {
  const closeParen = statContent.lastIndexOf(')')
  if (closeParen < 0) return null
  const after = statContent.slice(closeParen + 1).trim()
  if (!after) return null
  // Fields after `)`: state (0), ppid (1), ...
  const fields = after.split(/\s+/)
  if (fields.length < 2) return null
  const ppid = Number.parseInt(fields[1], 10)
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null
}

/** Convert NUL-delimited `/proc/<pid>/cmdline` bytes into a readable command string. */
export function parseProcCmdline(raw: Buffer | string): string {
  const str = typeof raw === 'string' ? raw : raw.toString('utf8')
  return str.replace(/\0+/g, ' ').trim()
}

/** Parse `ps -eo pid=,ppid=,command=` output lines into `PosixProcess[]`. */
export function parsePsOutput(stdout: string): PosixProcess[] {
  const out: PosixProcess[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = line.match(/^(\d+)\s+(\d+)\s*(.*)$/)
    if (!match) continue
    const pid = Number.parseInt(match[1], 10)
    const ppid = Number.parseInt(match[2], 10)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue
    out.push({ pid, ppid, cmdline: (match[3] || '').trim() })
  }
  return out
}

/** Parse `lsof -a -d cwd -F pn` output (`p<pid>` / `n<path>` lines) into a PID->CWD map. */
export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const map = new Map<number, string>()
  let currentPid: number | null = null
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const tag = rawLine[0]
    const value = rawLine.slice(1)
    if (tag === 'p') {
      const parsed = Number.parseInt(value, 10)
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null
    } else if (tag === 'n' && currentPid !== null && value) {
      map.set(currentPid, value)
    }
  }
  return map
}

export function collectProtectedPosixAncestorPids(
  processes: readonly PosixProcess[],
  selfPid: number = process.pid,
  selfPpid: number = Number(process.ppid),
): Set<number> {
  const byId = new Map<number, PosixProcess>()
  for (const proc of processes) {
    if (Number.isInteger(proc.pid) && proc.pid > 0) byId.set(proc.pid, proc)
  }
  const protectedPids = new Set<number>([selfPid])
  const visited = new Set<number>()
  for (const start of [selfPid, selfPpid]) {
    if (!Number.isInteger(start) || start <= 0) continue
    let current = start
    while (Number.isInteger(current) && current > 0 && !visited.has(current)) {
      visited.add(current)
      protectedPids.add(current)
      const proc = byId.get(current)
      if (!proc) break
      current = proc.ppid
    }
  }
  return protectedPids
}

export function collectPosixDescendantPids(
  rootPid: number,
  processes: readonly PosixProcess[],
  protectedPids: ReadonlySet<number>,
): number[] {
  const byParent = new Map<number, number[]>()
  for (const proc of processes) {
    const children = byParent.get(proc.ppid) || []
    children.push(proc.pid)
    byParent.set(proc.ppid, children)
  }
  const descendants: number[] = []
  const seen = new Set<number>([rootPid])
  const queue: number[] = [rootPid]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const childPid of byParent.get(current) || []) {
      if (seen.has(childPid)) continue
      seen.add(childPid)
      if (childPid > 1 && !protectedPids.has(childPid)) {
        descendants.push(childPid)
        queue.push(childPid)
      }
    }
  }
  return descendants
}

function normalizePosixDir(p: string): string {
  const trimmed = p.trim().replace(/\\/g, '/')
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

function isPosixCwdWithin(cwd: string, targetDir: string): boolean {
  const normCwd = normalizePosixDir(cwd)
  const normTarget = normalizePosixDir(targetDir)
  if (!normCwd || !normTarget || normTarget === '/') return false
  return normCwd === normTarget || normCwd.startsWith(`${normTarget}/`)
}

/**
 * Select task-scoped POSIX PIDs (plus their descendants) matching either:
 * 1. `cmdline` containing any needle from `buildTaskProcessNeedles`, OR
 * 2. `cwd` equal to or inside `worktreePath`.
 * Never selects PID <= 1 or any PID in `protectedPids`.
 */
export function selectPosixTaskPids(
  processes: readonly PosixProcess[],
  worktreePath: string,
  needles: readonly string[],
  protectedPids: ReadonlySet<number>,
): number[] {
  const lowerNeedles = needles.map(n => n.toLowerCase()).filter(Boolean)
  const byParent = new Map<number, number[]>()
  for (const proc of processes) {
    const children = byParent.get(proc.ppid) || []
    children.push(proc.pid)
    byParent.set(proc.ppid, children)
  }

  const matchedRoots: number[] = []
  for (const proc of processes) {
    if (proc.pid <= 1 || protectedPids.has(proc.pid)) continue
    const cwdMatch = proc.cwd ? isPosixCwdWithin(proc.cwd, worktreePath) : false
    const rawCmd = (proc.cmdline || '').toLowerCase()
    const cmdMatch = rawCmd.length > 0 && lowerNeedles.some(n => rawCmd.includes(n))
    if (cwdMatch || cmdMatch) {
      matchedRoots.push(proc.pid)
    }
  }

  const toKill: number[] = []
  const seen = new Set<number>()
  const queue = [...matchedRoots]
  while (queue.length > 0) {
    const pid = queue.shift()!
    if (pid <= 1 || protectedPids.has(pid) || seen.has(pid)) continue
    seen.add(pid)
    toKill.push(pid)
    for (const childPid of byParent.get(pid) || []) {
      if (!seen.has(childPid) && !protectedPids.has(childPid)) queue.push(childPid)
    }
  }
  return toKill
}

function listLinuxProcProcesses(needCwd: boolean): { ok: boolean; processes: PosixProcess[] } {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return { ok: false, processes: [] }
  }
  const processes: PosixProcess[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number.parseInt(entry, 10)
    if (!Number.isInteger(pid) || pid <= 0) continue
    const procDir = join('/proc', entry)
    try {
      const stat = readFileSync(join(procDir, 'stat'), 'utf8')
      const ppid = parseProcStatPpid(stat)
      if (ppid === null) continue
      let cmdline = ''
      try {
        cmdline = parseProcCmdline(readFileSync(join(procDir, 'cmdline')))
      } catch { /* process may have exited or be unreadable */ }
      let cwd: string | undefined
      if (needCwd) {
        try {
          cwd = readlinkSync(join(procDir, 'cwd'))
        } catch { /* permission denied or exited */ }
      }
      processes.push({ pid, ppid, cmdline, ...(cwd ? { cwd } : {}) })
    } catch {
      // Short-lived process disappeared between readdir and readFile
    }
  }
  return { ok: true, processes }
}

function runExecFileText(cmd: string, args: string[], timeoutMs = 8_000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8_000_000 }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, stdout: '' })
        return
      }
      resolve({ ok: true, stdout: stdout || '' })
    })
  })
}

export async function listPosixProcesses(opts?: { needCwd?: boolean }): Promise<{ ok: boolean; processes: PosixProcess[] }> {
  const needCwd = opts?.needCwd ?? false
  if (process.platform === 'linux' && existsSync('/proc')) {
    return listLinuxProcProcesses(needCwd)
  }
  const psRes = await runExecFileText('ps', ['-eo', 'pid=,ppid=,command='])
  if (!psRes.ok) return { ok: false, processes: [] }
  const processes = parsePsOutput(psRes.stdout)
  if (needCwd) {
    const lsofRes = await runExecFileText('lsof', ['-a', '-d', 'cwd', '-F', 'pn'])
    if (lsofRes.ok && lsofRes.stdout) {
      const cwdByPid = parseLsofCwdOutput(lsofRes.stdout)
      for (const proc of processes) {
        const cwd = cwdByPid.get(proc.pid)
        if (cwd) proc.cwd = cwd
      }
    }
  }
  return { ok: true, processes }
}

function killPosixTarget(targetPidOrGroup: number, signal: NodeJS.Signals = 'SIGKILL'): boolean {
  try {
    process.kill(targetPidOrGroup, signal)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    // ESRCH means target process/group has already exited -> confirmed gone.
    return code === 'ESRCH'
  }
}

export async function terminatePosixProcessTreeConfirmed(rootPid: number): Promise<boolean> {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return true
  const groupOk = killPosixTarget(-rootPid, 'SIGKILL')
  const { ok, processes } = await listPosixProcesses({ needCwd: false })
  if (!ok) return groupOk
  const protectedPids = collectProtectedPosixAncestorPids(processes)
  const descendants = collectPosixDescendantPids(rootPid, processes, protectedPids)
  let allConfirmed = groupOk
  for (const pid of descendants) {
    if (!killPosixTarget(pid, 'SIGKILL')) allConfirmed = false
  }
  return allConfirmed
}

export async function terminatePosixProcessesForTask(
  worktreePath: string,
  needles: readonly string[],
): Promise<void> {
  if (needles.length === 0 && !worktreePath.trim()) return
  const { ok, processes } = await listPosixProcesses({ needCwd: true })
  if (!ok) return
  const protectedPids = collectProtectedPosixAncestorPids(processes)
  const toKill = selectPosixTaskPids(processes, worktreePath, needles, protectedPids)
  for (const pid of toKill) {
    killPosixTarget(pid, 'SIGKILL')
  }
}
