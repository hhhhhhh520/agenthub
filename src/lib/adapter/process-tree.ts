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

export async function terminateProcessesForTask(worktreePath: string, taskId: string): Promise<void> {
  if (process.platform !== 'win32' || !taskId) return
  const needles = buildTaskProcessNeedles(worktreePath, taskId)
  if (needles.length === 0) return

  const processes = await listWindowsProcesses()
  const byParent = new Map<number, number[]>()
  for (const proc of processes) {
    const children = byParent.get(proc.ParentProcessId) || []
    children.push(proc.ProcessId)
    byParent.set(proc.ParentProcessId, children)
  }

  const matchedRoots: number[] = []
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
