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

export async function terminateProcessesForTask(worktreePath: string, taskId: string): Promise<void> {
  if (process.platform !== 'win32' || !taskId) return
  const processes = await listWindowsProcesses()
  const pathNeedle = worktreePath.replace(/\\/g, '/').toLowerCase()
  const taskNeedle = taskId.toLowerCase()
  for (const proc of processes) {
    if (proc.ProcessId === process.pid) continue
    const command = (proc.CommandLine || '').replace(/\\/g, '/').toLowerCase()
    if (!command.includes(taskNeedle) && !command.includes(pathNeedle)) continue
    await killWindowsProcess(proc.ProcessId)
  }
}
