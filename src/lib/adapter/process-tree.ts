import { execFile, spawn } from 'child_process'

interface WindowsProcess {
  ProcessId: number
  ParentProcessId: number
  CommandLine?: string | null
}

function listWindowsProcesses(): Promise<WindowsProcess[]> {
  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
      { encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: 2_000_000 },
      (error, stdout) => {
        if (error || !stdout.trim()) { resolve([]); return }
        try {
          const parsed = JSON.parse(stdout) as WindowsProcess | WindowsProcess[]
          resolve(Array.isArray(parsed) ? parsed : [parsed])
        } catch {
          resolve([])
        }
      },
    )
  })
}

function killWindowsProcess(pid: number): Promise<void> {
  return new Promise(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, windowsHide: true })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      done()
    }, 5_000)
    child.once('error', done)
    child.once('exit', done)
  })
}

/**
 * Best-effort cleanup for a process tree whose root may already have exited.
 * Windows keeps ParentProcessId links after the parent exits, so descendants
 * can still be found and terminated even when `taskkill /T` on the dead root
 * no longer works.
 */
export async function terminateProcessTree(rootPid: number): Promise<void> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return
  if (process.platform !== 'win32') {
    try { process.kill(-rootPid, 'SIGKILL') } catch { /* group already gone */ }
    return
  }

  const processes = await listWindowsProcesses()
  const byParent = new Map<number, number[]>()
  for (const proc of processes) {
    const children = byParent.get(proc.ParentProcessId) || []
    children.push(proc.ProcessId)
    byParent.set(proc.ParentProcessId, children)
  }

  const descendants: number[] = []
  const seen = new Set<number>([rootPid])
  const queue = [rootPid]
  while (queue.length > 0) {
    const parent = queue.shift()!
    for (const child of byParent.get(parent) || []) {
      if (seen.has(child)) continue
      seen.add(child)
      descendants.push(child)
      queue.push(child)
    }
  }

  for (const pid of descendants) {
    if (pid === process.pid) continue
    await killWindowsProcess(pid)
  }
}

/**
 * Build case-insensitive command-line needles for matching residual background
 * processes spawned inside or on behalf of a task worktree:
 * 1. taskId (raw UUID / task slug)
 * 2. worktreePath (forward-slash, backslash, JSON-escaped backslash)
 * 3. Claude Code encoded project directory slug (e.g. `D:\a\b` -> `d--a-b`)
 */
export function buildTaskProcessNeedles(worktreePath: string, taskId: string): string[] {
  const needles = new Set<string>()
  const trimmedTask = taskId.trim().toLowerCase()
  if (trimmedTask) needles.add(trimmedTask)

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
      if (candidate) needles.add(candidate)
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
  if (process.platform !== 'win32' || !taskId) return
  const needles = buildTaskProcessNeedles(worktreePath, taskId)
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

  const matchedRoots: number[] = [...cwdMatchedPids]
  for (const proc of processes) {
    if (proc.ProcessId === process.pid) continue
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
    if (pid === process.pid || seen.has(pid)) continue
    seen.add(pid)
    toKill.push(pid)
    for (const childPid of byParent.get(pid) || []) {
      if (!seen.has(childPid)) queue.push(childPid)
    }
  }

  for (const pid of toKill) {
    await killWindowsProcess(pid)
  }
}
