import { execFile, spawn } from 'child_process'
import {
  terminatePosixProcessTreeConfirmed,
  terminatePosixProcessesForTask,
} from './posix-process-tree'

interface WindowsProcess {
  ProcessId: number
  ParentProcessId: number
  CommandLine?: string | null
  CreationDate?: string | null
  CreationMs?: number | null
}

function parseCreationMs(proc: WindowsProcess): number | null {
  if (typeof proc.CreationMs === 'number' && Number.isFinite(proc.CreationMs)) return proc.CreationMs
  if (typeof proc.CreationDate === 'string') {
    const match = proc.CreationDate.match(/\/Date\((-?\d+)\)\//)
    if (match) {
      const ms = Number(match[1])
      if (Number.isFinite(ms)) return ms
    }
    const parsed = Date.parse(proc.CreationDate)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function listWindowsProcessesDetailed(): Promise<{ ok: boolean; processes: WindowsProcess[] }> {
  const psCmd = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,CreationDate | ConvertTo-Json -Compress'
  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', psCmd],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 8_000_000 },
      (error, stdout) => {
        if (error) { resolve({ ok: false, processes: [] }); return }
        if (!stdout.trim()) { resolve({ ok: true, processes: [] }); return }
        try {
          const parsed = JSON.parse(stdout) as WindowsProcess | WindowsProcess[]
          resolve({ ok: true, processes: Array.isArray(parsed) ? parsed : [parsed] })
        } catch {
          resolve({ ok: false, processes: [] })
        }
      },
    )
  })
}

async function listWindowsProcesses(): Promise<WindowsProcess[]> {
  const { processes } = await listWindowsProcessesDetailed()
  return processes
}

function killWindowsProcessConfirmed(pid: number): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, windowsHide: true })
    } catch {
      done(false)
      return
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      done(false)
    }, 5_000)
    child.once('error', () => done(false))
    // 0 = terminated, 128 = process already exited before taskkill reached it
    child.once('exit', code => done(code === 0 || code === 128))
  })
}

async function killWindowsProcess(pid: number): Promise<void> {
  await killWindowsProcessConfirmed(pid)
}

export interface TerminateTreeOptions {
  /** Epoch ms when the root process was spawned (guards against Windows PID reuse). */
  spawnedAt?: number
  /** Epoch ms when the root process exited (guards against Windows PID reuse). */
  exitedAt?: number
}

const PID_REUSE_CLOCK_SKEW_MS = 5_000

/**
 * Clean up all surviving descendants of a process tree (even after the root has
 * exited) and return true only when OS enumeration and descendant termination
 * succeeded. When `spawnedAt`/`exitedAt` are supplied, direct children of
 * `rootPid` must have been created within that root lifetime window so a
 * recycled Windows PID can never cause unrelated processes to be killed.
 */
export async function terminateProcessTreeConfirmed(
  rootPid: number,
  opts?: TerminateTreeOptions,
): Promise<boolean> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return true
  if (process.platform !== 'win32') {
    return terminatePosixProcessTreeConfirmed(rootPid)
  }

  const { ok, processes } = await listWindowsProcessesDetailed()
  if (!ok) return false

  const protectedPids = collectProtectedAncestorPids(processes)
  const byParent = new Map<number, WindowsProcess[]>()
  for (const proc of processes) {
    const children = byParent.get(proc.ParentProcessId) || []
    children.push(proc)
    byParent.set(proc.ParentProcessId, children)
  }

  const descendants: number[] = []
  const seen = new Set<number>([rootPid])
  const queue: Array<{ pid: number; isRoot: boolean }> = [{ pid: rootPid, isRoot: true }]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const child of byParent.get(current.pid) || []) {
      if (seen.has(child.ProcessId)) continue
      const creationMs = parseCreationMs(child)
      if (current.isRoot && creationMs !== null) {
        if (opts?.spawnedAt !== undefined && creationMs < opts.spawnedAt - PID_REUSE_CLOCK_SKEW_MS) {
          continue
        }
        if (opts?.exitedAt !== undefined && creationMs > opts.exitedAt + PID_REUSE_CLOCK_SKEW_MS) {
          continue
        }
      }
      seen.add(child.ProcessId)
      descendants.push(child.ProcessId)
      queue.push({ pid: child.ProcessId, isRoot: false })
    }
  }

  let allConfirmed = true
  for (const pid of descendants) {
    if (pid === process.pid || protectedPids.has(pid) || pid <= 4) continue
    const killed = await killWindowsProcessConfirmed(pid)
    if (!killed) allConfirmed = false
  }
  return allConfirmed
}

/**
 * Best-effort cleanup for a process tree whose root may already have exited.
 * Windows keeps ParentProcessId links after the parent exits, so descendants
 * can still be found and terminated even when `taskkill /T` on the dead root
 * no longer works.
 */
export async function terminateProcessTree(rootPid: number, opts?: TerminateTreeOptions): Promise<void> {
  await terminateProcessTreeConfirmed(rootPid, opts)
}

/** Host process + its ancestor chain; must never be killed by task-scoped cleanup. */
function collectProtectedAncestorPids(processes: WindowsProcess[]): Set<number> {
  const byId = new Map<number, WindowsProcess>()
  for (const proc of processes) {
    if (Number.isInteger(proc.ProcessId) && proc.ProcessId > 0) byId.set(proc.ProcessId, proc)
  }
  const protectedPids = new Set<number>([process.pid])
  const visited = new Set<number>()
  const starts = [process.pid, Number(process.ppid)]
  for (const start of starts) {
    if (!Number.isInteger(start) || start <= 0) continue
    let current = start
    while (Number.isInteger(current) && current > 0 && !visited.has(current)) {
      visited.add(current)
      protectedPids.add(current)
      const proc = byId.get(current)
      if (!proc) break
      current = proc.ParentProcessId
    }
  }
  return protectedPids
}

const UUIDISH_TASK_ID_RE = /^(?:[a-z0-9]+-)?[0-9a-f]{8}-[0-9a-f]{4,}(?:-[0-9a-f]{4,}){0,3}$/i
const UUID_EMBEDDED_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const SAFE_TASK_ID_MIN_LEN = 16
const SAFE_PATH_NEEDLE_MIN_LEN = 8

/**
 * Raw task-id command-line matching is only safe for specific IDs (UUID-like
 * or long digit/slug IDs). Short generic IDs like `code` would match unrelated
 * host processes (e.g. `opencode.exe`) and cause machine-wide mis-kills.
 */
export function isSpecificTaskIdNeedle(taskId: string): boolean {
  const trimmed = taskId.trim()
  if (!trimmed) return false
  if (UUID_EMBEDDED_RE.test(trimmed) || UUIDISH_TASK_ID_RE.test(trimmed)) return true
  return trimmed.length >= SAFE_TASK_ID_MIN_LEN && /[0-9]/.test(trimmed) && /[-_]/.test(trimmed)
}

/**
 * Build case-insensitive command-line needles for matching residual background
 * processes spawned inside or on behalf of a task worktree:
 * 1. taskId — only when specific enough (UUID-like / long slug), never short generic IDs
 * 2. worktreePath (forward-slash, backslash, JSON-escaped backslash; min length guard)
 * 3. Claude Code encoded project directory slug (e.g. `D:\a\b` -> `d--a-b`)
 */
export function buildTaskProcessNeedles(worktreePath: string, taskId: string): string[] {
  const needles = new Set<string>()
  const trimmedTask = taskId.trim().toLowerCase()
  if (trimmedTask && isSpecificTaskIdNeedle(trimmedTask)) needles.add(trimmedTask)

  const cleanWorktree = worktreePath.trim().replace(/^\\\\\?\\/, '')
  if (cleanWorktree) {
    const forward = cleanWorktree.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const backward = forward.replace(/\//g, '\\')
    const jsonEscaped = backward.replace(/\\/g, '\\\\')
    // Claude Code encodes `D:\foo\bar_baz` under `~/.claude/projects/` by turning
    // drive colons, slashes, spaces, and non-[A-Za-z0-9_-] characters into `-`.
    const claudeEncoded = cleanWorktree.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase()
    const compactEncoded = cleanWorktree.replace(/[\\/]+$/, '').replace(/[:\\/]+/g, '-').toLowerCase()

    for (const candidate of [forward, backward, jsonEscaped, claudeEncoded, compactEncoded]) {
      if (candidate.length >= SAFE_PATH_NEEDLE_MIN_LEN) needles.add(candidate)
    }
  }

  return [...needles]
}

/**
 * Inspect x64 Windows PEB `CurrentDirectory.DosPath` for user-accessible processes
 * and return PIDs whose working directory equals or lies inside `worktreePath`.
 *
 * Catches detached daemons (e.g. `@opencode/browse` `browse.exe serve`, vite, esbuild)
 * whose CommandLine contains no path/taskId but whose OS CWD handle pins the
 * worktree directory with EPERM during removal.
 */
const WINDOWS_CWD_SCAN_SCRIPT = `
$target = $env:AGENTHUB_TARGET_CWD
if (-not $target) { '[]'; exit 0 }
$target = $target.Trim() -replace '^\\\\\\\\\\?\\\\', ''
$target = $target.Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
if (-not $target) { '[]'; exit 0 }

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class PebCwdReader {
  [StructLayout(LayoutKind.Sequential)]
  struct PBI {
    public IntPtr Reserved1;
    public IntPtr PebBaseAddress;
    public IntPtr Reserved2_0;
    public IntPtr Reserved2_1;
    public IntPtr UniqueProcessId;
    public IntPtr Reserved3;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadProcessMemory(IntPtr hProcess, IntPtr baseAddr, byte[] buffer, int size, out IntPtr read);

  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr hProcess, int infoClass, ref PBI pbi, int len, out int retLen);

  public static string GetCwd(int pid) {
    if (IntPtr.Size != 8) return null;
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      PBI pbi = new PBI();
      int retLen;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) != 0) return null;
      byte[] ptrBuf = new byte[8];
      IntPtr read;
      if (!ReadProcessMemory(h, IntPtr.Add(pbi.PebBaseAddress, 0x20), ptrBuf, 8, out read)) return null;
      IntPtr procParams = new IntPtr(BitConverter.ToInt64(ptrBuf, 0));
      if (procParams == IntPtr.Zero) return null;
      byte[] usBuf = new byte[16];
      if (!ReadProcessMemory(h, IntPtr.Add(procParams, 0x38), usBuf, 16, out read)) return null;
      ushort byteLen = BitConverter.ToUInt16(usBuf, 0);
      long strPtr = BitConverter.ToInt64(usBuf, 8);
      if (byteLen == 0 || byteLen > 4096 || strPtr == 0) return null;
      byte[] strBytes = new byte[byteLen];
      if (!ReadProcessMemory(h, new IntPtr(strPtr), strBytes, byteLen, out read)) return null;
      return System.Text.Encoding.Unicode.GetString(strBytes);
    } catch {
      return null;
    } finally {
      CloseHandle(h);
    }
  }
}
"@ -ErrorAction SilentlyContinue

$selfPid = $PID
$parentPid = [int]($env:AGENTHUB_SKIP_PID)
$hits = New-Object System.Collections.Generic.List[int]
foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
  try {
    if ($p.Id -le 4 -or $p.Id -eq $selfPid -or $p.Id -eq $parentPid) { continue }
    $cwd = [PebCwdReader]::GetCwd($p.Id)
    if (-not $cwd) { continue }
    $norm = ($cwd.Trim() -replace '^\\\\\\\\\\?\\\\', '').Replace('/', '\\').TrimEnd('\\').ToLowerInvariant()
    if ($norm -eq $target -or $norm.StartsWith($target + '\\')) {
      $hits.Add($p.Id)
    }
  } catch {}
}
ConvertTo-Json -InputObject @($hits) -Compress
`

export function findWindowsProcessesByCwd(worktreePath: string): Promise<number[]> {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !worktreePath.trim()) {
    return Promise.resolve([])
  }
  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', WINDOWS_CWD_SCAN_SCRIPT],
      {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 1_000_000,
        env: {
          ...process.env,
          AGENTHUB_TARGET_CWD: worktreePath,
          AGENTHUB_SKIP_PID: String(process.pid),
        },
      },
      (error, stdout) => {
        if (error || !stdout.trim()) { resolve([]); return }
        try {
          const parsed = JSON.parse(stdout) as unknown
          const arr = Array.isArray(parsed) ? parsed : typeof parsed === 'number' ? [parsed] : []
          resolve(arr.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0 && n !== process.pid))
        } catch {
          resolve([])
        }
      },
    )
  })
}

export async function terminateProcessesForTask(worktreePath: string, taskId: string): Promise<void> {
  if (!taskId) return
  const needles = buildTaskProcessNeedles(worktreePath, taskId)
  if (process.platform !== 'win32') {
    await terminatePosixProcessesForTask(worktreePath, needles)
    return
  }
  if (needles.length === 0) return

  const [processes, cwdMatchedPids] = await Promise.all([
    listWindowsProcesses(),
    findWindowsProcessesByCwd(worktreePath),
  ])
  const byParent = new Map<number, number[]>()
  for (const proc of processes) {
    const children = byParent.get(proc.ParentProcessId) || []
    children.push(proc.ProcessId)
    byParent.set(proc.ParentProcessId, children)
  }

  // Never touch the host process or its ancestor chain even when their command
  // lines happen to contain the worktree path or task id.
  const protectedPids = collectProtectedAncestorPids(processes)
  const matchedRoots: number[] = cwdMatchedPids.filter(pid =>
    Number.isInteger(pid) && pid > 4 && !protectedPids.has(pid),
  )
  for (const proc of processes) {
    if (proc.ProcessId <= 4 || protectedPids.has(proc.ProcessId)) continue
    const rawCmd = (proc.CommandLine || '').toLowerCase()
    if (!rawCmd) continue
    const slashNormalizedCmd = rawCmd.replace(/\\/g, '/')
    const hit = needles.some(n => rawCmd.includes(n) || slashNormalizedCmd.includes(n))
    if (hit) matchedRoots.push(proc.ProcessId)
  }

  // Expand to include any orphaned descendants whose own CommandLine may not
  // repeat the worktree path / taskId.
  const toKill: number[] = []
  const seen = new Set<number>()
  const queue = [...matchedRoots]
  while (queue.length > 0) {
    const pid = queue.shift()!
    if (pid <= 4 || pid === process.pid || protectedPids.has(pid) || seen.has(pid)) continue
    seen.add(pid)
    toKill.push(pid)
    for (const childPid of byParent.get(pid) || []) {
      if (!seen.has(childPid) && !protectedPids.has(childPid)) queue.push(childPid)
    }
  }

  for (const pid of toKill) {
    await killWindowsProcess(pid)
  }
}
