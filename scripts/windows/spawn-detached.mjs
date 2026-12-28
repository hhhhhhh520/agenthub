import fs from 'node:fs'
import { spawn } from 'node:child_process'

const [nextBin, host, port, outLog, errLog, pidFile, repoRoot] = process.argv.slice(2)
if (!nextBin || !host || !port || !outLog || !errLog || !pidFile || !repoRoot) {
  process.exit(2)
}

const outFd = fs.openSync(outLog, 'w')
const errFd = fs.openSync(errLog, 'w')
const child = spawn(process.execPath, [nextBin, 'start', '-H', host, '-p', port], {
  cwd: repoRoot,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', outFd, errFd],
})

if (!child.pid) {
  fs.closeSync(outFd)
  fs.closeSync(errFd)
  process.exit(1)
}

const meta = {
  pid: child.pid,
  port: Number(port),
  host,
  startedAt: new Date().toISOString(),
  repoRoot,
}
const tmpPidFile = `${pidFile}.tmp.${process.pid}`
fs.writeFileSync(tmpPidFile, JSON.stringify(meta), 'utf8')
fs.renameSync(tmpPidFile, pidFile)
child.unref()
fs.closeSync(outFd)
fs.closeSync(errFd)
