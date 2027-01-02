import { execFileSync } from 'child_process'
import { existsSync, readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { buildSanitizedChildEnv } from './contracts/child-env'
import type { AgentPlatform } from './adapter/types'

export type CLIPlatform = AgentPlatform

export interface DetectedCliPlatform {
  platform: CLIPlatform
  /** Best executable path for this platform (may be a shim when no native exe is found). */
  executable: string
  version: string
  acpAvailable: boolean
}

const IS_WIN = process.platform === 'win32'

function runVersion(executable: string, args: string[] = ['--version']): string {
  try {
    const out = execFileSync(executable, args, {
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: buildSanitizedChildEnv(),
    }).toString().trim()
    return out.split(/\r?\n/)[0] || ''
  } catch {
    return ''
  }
}

const WIN_EXE_EXTS = ['.exe', '.cmd', '.bat', '.com'] as const

function which(name: string): string | null {
  try {
    const out = execFileSync(IS_WIN ? 'where.exe' : 'which', [name], {
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: buildSanitizedChildEnv(),
    }).toString().trim()
    const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    if (lines.length === 0) return null
    if (IS_WIN) {
      for (const ext of WIN_EXE_EXTS) {
        const match = lines.find(line => line.toLowerCase().endsWith(ext))
        if (match) return match
      }
    }
    return lines[0]
  } catch {
    return null
  }
}

function acpHome(): string {
  if (process.env.AGENTHUB_ACP_HOME) return process.env.AGENTHUB_ACP_HOME
  const homeDefault = join(homedir(), '.agenthub-acp')
  if (!IS_WIN) return homeDefault
  // Preserve D:\agenthub-acp on Windows setups that already use it; otherwise
  // fall back cleanly to ~/.agenthub-acp when it exists on single-drive Windows hosts.
  const legacyWinDefault = 'D:\\agenthub-acp'
  if (existsSync(legacyWinDefault) || !existsSync(homeDefault)) return legacyWinDefault
  return homeDefault
}

export function acpAgentEntryPath(platform: 'claude-code' | 'codex'): string {
  const pkg = platform === 'claude-code' ? 'claude-agent-acp' : 'codex-acp'
  return join(acpHome(), 'node_modules', '@agentclientprotocol', pkg, 'dist', 'index.js')
}

export function resolveOpenCodeExecutable(): string | null {
  const configured = process.env.AGENTHUB_OPENCODE_PATH
  if (configured && existsSync(configured)) return configured
  const fromPath = which('opencode.exe') || which('opencode')
  if (fromPath) return fromPath
  const local = join(homedir(), '.opencode', 'bin', IS_WIN ? 'opencode.exe' : 'opencode')
  return existsSync(local) ? local : null
}

export function resolveClaudeExecutable(): string | null {
  const configured = process.env.AGENTHUB_CLAUDE_EXECUTABLE || process.env.CLAUDE_CODE_EXECUTABLE
  if (configured && existsSync(configured)) return configured
  const candidates = IS_WIN
    ? [
        join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
        join(homedir(), '.npm-global', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      ]
    : [
        join(homedir(), '.local', 'bin', 'claude'),
        join(homedir(), '.npm-global', 'bin', 'claude'),
        '/opt/homebrew/bin/claude',
        '/usr/local/bin/claude',
        join(homedir(), '.npm-global', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude'),
      ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return which(IS_WIN ? 'claude.exe' : 'claude') || which('claude')
}

function newestCodexDesktop(): string | null {
  if (!IS_WIN) {
    const macCandidates = [
      '/Applications/Codex.app/Contents/Resources/codex',
      join(homedir(), 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
    ]
    for (const candidate of macCandidates) {
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  const roots = [
    join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin'),
  ].filter(Boolean)
  const found: Array<{ path: string; mtime: number }> = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    let entries: string[]
    try { entries = readdirSync(root) } catch { continue }
    for (const entry of entries) {
      const exe = join(root, entry, IS_WIN ? 'codex.exe' : 'codex')
      try {
        if (existsSync(exe) && statSync(exe).isFile()) found.push({ path: exe, mtime: statSync(exe).mtimeMs })
      } catch { /* skip unreadable */ }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime)
  return found[0]?.path || null
}

export function resolveCodexExecutable(): string | null {
  const configured = process.env.AGENTHUB_CODEX_PATH || process.env.CODEX_PATH
  if (configured && existsSync(configured)) return configured
  return which(IS_WIN ? 'codex.exe' : 'codex') || newestCodexDesktop()
}

function claudeAcpAvailable(): boolean {
  return existsSync(acpAgentEntryPath('claude-code')) && !!resolveClaudeExecutable()
}

function codexAcpAvailable(): boolean {
  return existsSync(acpAgentEntryPath('codex')) && !!resolveCodexExecutable()
}

/** Detect all three assistants independently. */
export function detectCLIPlatforms(): DetectedCliPlatform[] {
  const result: DetectedCliPlatform[] = []

  const claudeExe = resolveClaudeExecutable()
  const claudeVersion = claudeExe ? runVersion(claudeExe) : runVersion('claude')
  if (claudeExe || claudeVersion) {
    result.push({
      platform: 'claude-code',
      executable: claudeExe || 'claude',
      version: claudeVersion,
      acpAvailable: claudeAcpAvailable(),
    })
  }

  const opencodeExe = resolveOpenCodeExecutable()
  const opencodeVersion = opencodeExe ? runVersion(opencodeExe) : ''
  if (opencodeExe) {
    result.push({
      platform: 'opencode',
      executable: opencodeExe,
      version: opencodeVersion,
      acpAvailable: true,
    })
  }

  const codexExe = resolveCodexExecutable()
  const codexVersion = codexExe ? runVersion(codexExe) : ''
  if (codexExe || codexVersion) {
    result.push({
      platform: 'codex',
      executable: codexExe || 'codex',
      version: codexVersion,
      acpAvailable: codexAcpAvailable(),
    })
  }

  return result
}

/**
 * Backward-compatible single-platform detection.
 * Priority stays Claude → OpenCode → Codex so existing setups do not change.
 */
export function detectCLIPlatform(): CLIPlatform | null {
  const platforms = detectCLIPlatforms()
  for (const platform of ['claude-code', 'opencode', 'codex'] as const) {
    if (platforms.some(p => p.platform === platform)) return platform
  }
  return null
}
