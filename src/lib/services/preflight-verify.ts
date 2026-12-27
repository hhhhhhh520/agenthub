import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'
import { terminateProcessTree } from '@/lib/adapter/process-tree'

/** ── §3.4 S3：preflight 命令红绿灯——纯层（2026-09-22 用户拍板 1A/2A/3A）──────────
 *
 * 1A 命令来源：约定探测项目 package.json 的 scripts.{test,build,lint}——命令永不来自 LLM，
 *    零 schema 变更；无 package.json / 无匹配脚本 → 弃权（同 S1 的 changedFiles 空守卫哲学）。
 * 2A 执行：`npm run <key>`（buildVerifyCommand 唯一构造点）——命令头与参数均由白名单常量
 *    构造，package.json 的 script 内容不进参数（由 npm 在其自身 shell 内执行，信任边界=
 *    项目作者，与"跑这个项目的 npm test"的 CI 常识一致）。Windows npm 为 .cmd shim 必须
 *    shell 执行（spawn shell:false 无法启动，2026-09-20 实测）——注入面由三层收口：
 *    来源钉死（1A）+ 键白名单（VERIFY_SCRIPT_KEYS）+ assertVerifyKey 运行时闸（fail-closed）。
 * 3A 失败语义：exit≠0 仅产出 outcome 供 execution.ts 记 Task.trace event:'preflight' 采数据，
 *    不纠偏不置 failed（误报率数据积累后由拍板决定是否升级）。
 *
 * 门控 EXPERIMENT_PREFLIGHT_VERIFY=on（严格相等，生产默认未设——roadmap §6 实验开关纪律，
 * 3 个月硬时限）。纯层不写库；trace 落库与纠偏决策在 execution.ts 接线（同段代码）。
 */

export function isPreflightVerifyOn(): boolean {
  return process.env.EXPERIMENT_PREFLIGHT_VERIFY === 'on'
}

/** 命令键白名单（命令头白名单的根基）——增删必须过审查（改动即执行面变化） */
export const VERIFY_SCRIPT_KEYS = ['test', 'build', 'lint'] as const
export type VerifyScriptKey = (typeof VERIFY_SCRIPT_KEYS)[number]

export type VerifyStatus = 'pass' | 'fail' | 'timeout' | 'error'

export interface VerifyOutcome {
  key: VerifyScriptKey
  status: VerifyStatus
  exitCode?: number
  durationMs: number
}

/** child_process.exec promisified 的形状（成功 resolve / 非零 reject，err 带 code/killed/signal） */
export type VerifyRunner = (cmd: string, cwd: string, timeoutMs: number) => Promise<{ stdout: string; stderr: string }>

export const VERIFY_TIMEOUT_MS = 120_000

/** 2A fail-closed 白名单闸：非白名单键一律 throw（防上游 JS 调用方绕过类型） */
export function assertVerifyKey(key: string): asserts key is VerifyScriptKey {
  if (!(VERIFY_SCRIPT_KEYS as readonly string[]).includes(key)) {
    throw new Error(`[preflight-verify] 非白名单验证键，拒绝执行: ${JSON.stringify(key)}（允许: ${VERIFY_SCRIPT_KEYS.join(', ')}）`)
  }
}

export function isVerifyKey(key: string): key is VerifyScriptKey {
  return (VERIFY_SCRIPT_KEYS as readonly string[]).includes(key)
}

/** 命令唯一构造点：`npm run <key>`——key 必须已过 assertVerifyKey */
export function buildVerifyCommand(key: VerifyScriptKey): string {
  assertVerifyKey(key)
  return `npm run ${key}`
}

/** 1A 约定探测：package.json scripts ∩ 白名单（按白名单序返回，非声明序）。
 *  无文件/损坏 JSON/scripts 非对象 → []（弃权，不穿透）。 */
export async function detectVerifyCommands(projectDir: string): Promise<VerifyScriptKey[]> {
  let scripts: unknown
  try {
    const raw = await readFile(join(projectDir, 'package.json'), 'utf8')
    scripts = (JSON.parse(raw) as { scripts?: unknown }).scripts
  } catch {
    return [] // 无 package.json 或损坏 → 弃权
  }
  if (typeof scripts !== 'object' || scripts === null) return []
  const record = scripts as Record<string, unknown>
  return VERIFY_SCRIPT_KEYS.filter(k => typeof record[k] === 'string' && (record[k] as string).length > 0)
}

/** 输出缓冲区硬上限 10MB（防大套件输出触发假 error，同时防内存暴涨）。 */
export const VERIFY_MAX_BUFFER = 10 * 1024 * 1024

/**
 * 真执行器（可注入替代用于单测）。
 * 使用 spawn + terminateProcessTree 保证超时时连同 npm→node→vitest 整棵孙进程树
 * 一并清理，且销毁 stdio 避免继承句柄导致 Promise 永久挂起。
 */
export const defaultRunner: VerifyRunner = (cmd, cwd, timeoutMs) => new Promise((resolve, reject) => {
  const isWin = process.platform === 'win32'
  const shellBin = isWin ? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe') : '/bin/sh'
  const shellArgs = isWin ? ['/d', '/s', '/c', `"${cmd}"`] : ['-c', cmd]

  const child = spawn(shellBin, shellArgs, {
    cwd,
    shell: false,
    windowsHide: true,
    ...(isWin ? { windowsVerbatimArguments: true } : {}),
    env: buildSanitizedChildEnv(),
  })

  let stdout = ''
  let stderr = ''
  let totalBytes = 0
  let timedOut = false
  let settled = false
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined

  const done = (err?: Error) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (fallbackTimer) clearTimeout(fallbackTimer)
    if (err) reject(err)
    else resolve({ stdout, stderr })
  }

  const appendLimited = (chunk: Buffer | string, target: 'stdout' | 'stderr') => {
    const str = chunk.toString()
    totalBytes += Buffer.byteLength(str)
    if (totalBytes > VERIFY_MAX_BUFFER) {
      if (child.pid) void terminateProcessTree(child.pid)
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      done(Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
      return
    }
    if (target === 'stdout') stdout += str
    else stderr += str
  }

  child.stdout?.on('data', chunk => appendLimited(chunk, 'stdout'))
  child.stderr?.on('data', chunk => appendLimited(chunk, 'stderr'))

  const timer = setTimeout(() => {
    timedOut = true
    try { child.stdout?.destroy() } catch { /* ignore */ }
    try { child.stderr?.destroy() } catch { /* ignore */ }
    fallbackTimer = setTimeout(() => {
      done(Object.assign(new Error(`Command timed out after ${timeoutMs}ms: ${cmd}`), { killed: true }))
    }, 3_000)
    if (child.pid) {
      void terminateProcessTree(child.pid).finally(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      })
    } else {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
  }, timeoutMs)

  child.once('error', err => done(err))
  child.once('close', (code, signal) => {
    const finish = () => {
      if (timedOut) {
        done(Object.assign(new Error(`Command timed out after ${timeoutMs}ms: ${cmd}`), { killed: true, signal }))
      } else if (code === 0) {
        done()
      } else {
        done(Object.assign(new Error(`Command failed (${code ?? signal}): ${cmd}`), { code, signal, killed: false }))
      }
    }
    if (child.pid) {
      void terminateProcessTree(child.pid).finally(finish)
    } else {
      finish()
    }
  })
})

/** 执行全部验证键，逐键产出 outcome（前键红不阻断后键）。
 *  🔴 每键先过 assertVerifyKey（非白名单 → throw，runner 零调用——防线双保险）。
 *  映射：resolve → pass；reject 且 killed → timeout（不误记 fail）；
 *        reject 且 code 为数字 → fail(exitCode)；其余（spawn 级故障如 ENOENT）→ error。 */
export async function runVerifyCommands(
  projectDir: string,
  keys: readonly VerifyScriptKey[],
  runner: VerifyRunner = defaultRunner,
  timeoutMs: number = VERIFY_TIMEOUT_MS,
): Promise<VerifyOutcome[]> {
  const outcomes: VerifyOutcome[] = []
  for (const key of keys) {
    assertVerifyKey(key)
    const cmd = buildVerifyCommand(key)
    const t0 = Date.now()
    try {
      await runner(cmd, projectDir, timeoutMs)
      outcomes.push({ key, status: 'pass', durationMs: Date.now() - t0 })
    } catch (err) {
      const e = err as { code?: unknown; killed?: unknown }
      if (e.killed === true) {
        outcomes.push({ key, status: 'timeout', durationMs: Date.now() - t0 })
      } else if (typeof e.code === 'number') {
        outcomes.push({ key, status: 'fail', exitCode: e.code, durationMs: Date.now() - t0 })
      } else {
        outcomes.push({ key, status: 'error', durationMs: Date.now() - t0 })
      }
    }
  }
  return outcomes
}
