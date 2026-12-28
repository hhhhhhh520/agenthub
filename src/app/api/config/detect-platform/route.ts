import { NextResponse } from 'next/server'
import { execSync } from 'child_process'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { detectCLIPlatform, detectCLIPlatforms } from '@/lib/cli-detect'
import { buildSanitizedChildEnv } from '@/lib/contracts/child-env'

function detectDefaultModel(): string {
  // 1. 从 ~/.claude/settings.json 读取 ANTHROPIC_MODEL
  try {
    const settingsPath = join(homedir(), '.claude', 'settings.json')
    if (existsSync(settingsPath)) {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      if (settings.env?.ANTHROPIC_MODEL) return settings.env.ANTHROPIC_MODEL.replace(/\[.*?\]/g, '')
    }
  } catch {}

  // 2. 从 claude config get model 获取
  try {
    const model = execSync('claude config get model', {
      timeout: 3000,
      stdio: 'pipe',
      windowsHide: true,
      env: buildSanitizedChildEnv(),
    }).toString().trim()
    if (model && !model.includes('not set')) return model.replace(/\[.*?\]/g, '')
  } catch {}

  return ''
}

async function runDetectPlatform() {
  try {
    const platforms = detectCLIPlatforms()
    const acpReady = platforms.find(p => p.acpAvailable)
    const legacy = detectCLIPlatform()
    const platform = acpReady?.platform || legacy
    const defaultModel = platform === 'claude-code' ? detectDefaultModel() : ''
    return NextResponse.json({
      platform: platform || 'claude-code',
      cliAvailable: platform !== null,
      acpAvailable: Boolean(acpReady),
      defaultModel,
      platforms,
    })
  } catch (e) {
    return NextResponse.json({
      platform: 'claude-code',
      cliAvailable: false,
      acpAvailable: false,
      defaultModel: '',
      platforms: [],
      error: e instanceof Error ? e.message : String(e),
    })
  }
}

export async function GET() {
  return runDetectPlatform()
}

export async function POST() {
  return runDetectPlatform()
}
