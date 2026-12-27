import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prisma } from '@/lib/db'
import {
  buildTeamConfigBundle,
  parseTeamConfigBundle,
  sanitizeAgentForTeamExport,
} from '@/lib/contracts/team-config'
import { GET as teamConfigGet, POST as teamConfigPost } from '@/app/api/team/config/route'

describe('team-config L0 contract & repo share API', () => {
  let rootDir: string
  let projectDir: string
  const createdSessionIds: string[] = []
  const createdAgentNames: string[] = []

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'agenthub-team-cfg-'))
    projectDir = join(rootDir, 'repo')
    mkdirSync(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const sid of createdSessionIds.splice(0)) {
      await prisma.sessionMember.deleteMany({ where: { sessionId: sid } }).catch(() => {})
      await prisma.session.deleteMany({ where: { id: sid } }).catch(() => {})
    }
    for (const name of createdAgentNames.splice(0)) {
      await prisma.agent.deleteMany({ where: { name } }).catch(() => {})
    }
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('structurally strips apiKey, baseUrl, id and validates untrusted bundles strictly', () => {
    const sanitized = sanitizeAgentForTeamExport({
      id: 'secret-id',
      name: 'Rust 专家',
      expertise: 'Rust/Tokio',
      systemPrompt: '编写高性能 Rust 代码',
      platform: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      apiKey: 'sk-super-secret-value-1234567890',
      baseUrl: 'https://internal.corp.local/v1',
      capabilities: JSON.stringify(['Rust', 'Async']),
      tools: JSON.stringify(['Read', 'Write', 'Bash']),
    })

    expect(sanitized).toEqual({
      name: 'Rust 专家',
      expertise: 'Rust/Tokio',
      systemPrompt: '编写高性能 Rust 代码',
      platform: 'opencode',
      model: 'opencode-go/deepseek-v4.1-flash',
      capabilities: ['Rust', 'Async'],
      tools: ['Read', 'Write', 'Bash'],
    })
    expect('apiKey' in sanitized).toBe(false)
    expect('baseUrl' in sanitized).toBe(false)
    expect('id' in sanitized).toBe(false)

    // Reject path traversal skill name
    const badSkill = parseTeamConfigBundle({
      version: 1,
      agents: [],
      skills: [{ name: '../escape', content: 'bad' }],
    })
    expect(badSkill.ok).toBe(false)

    // Reject unsupported version
    expect(parseTeamConfigBundle({ version: 2, agents: [] }).ok).toBe(false)

    const bundle = buildTeamConfigBundle({
      agents: [sanitized],
      projectDir,
      name: 'Team Demo',
    })
    expect(JSON.stringify(bundle)).not.toContain('sk-super-secret')
  })

  it('exports to .agenthub/team-config.json without secrets and imports preserving existing local apiKey/baseUrl + invalidating cliSessionId', async () => {
    const suffix = Date.now().toString(36)
    const existingName = `TeamTestExisting-${suffix}`
    const importedName = `TeamTestNew-${suffix}`
    createdAgentNames.push(existingName, importedName)

    const existingAgent = await prisma.agent.create({
      data: {
        name: existingName,
        expertise: 'Old expertise',
        systemPrompt: 'Old prompt',
        platform: 'claude-code',
        model: 'local-model',
        baseUrl: 'https://my-private-proxy.example/v1',
        apiKey: 'sk-private-key-must-never-leak-or-overwrite',
        capabilities: JSON.stringify(['API']),
        tools: JSON.stringify(['Read']),
        isPreset: false,
      },
    })

    const sessionId = `sess-team-${suffix}`
    createdSessionIds.push(sessionId)
    await prisma.session.create({
      data: { id: sessionId, title: 'Team Repo', type: 'group', projectDir },
    })
    await prisma.sessionMember.create({
      data: {
        sessionId,
        agentId: existingAgent.id,
        cliSessionId: 'acp:v1:claude-code:scope:old-session',
      },
    })

    // Seed project .agenthub/MEMORY.md and a skill before export
    mkdirSync(join(projectDir, '.agenthub', 'skills'), { recursive: true })
    writeFileSync(join(projectDir, '.agenthub', 'MEMORY.md'), '# Repo Rules\nUse pnpm.\n', 'utf8')
    writeFileSync(join(projectDir, '.agenthub', 'skills', 'code-style.md'), 'Always write tests.\n', 'utf8')

    // 1. Export to project .agenthub/team-config.json
    const expRes = await teamConfigPost(new Request('http://localhost/api/team/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'export_to_project', sessionId }),
    }))
    expect(expRes.status).toBe(200)
    const cfgPath = join(projectDir, '.agenthub', 'team-config.json')
    expect(existsSync(cfgPath)).toBe(true)
    const diskText = readFileSync(cfgPath, 'utf8')
    expect(diskText).toContain(existingName)
    expect(diskText).toContain('code-style')
    expect(diskText).not.toContain('sk-private-key-must-never-leak')
    expect(diskText).not.toContain('my-private-proxy.example')

    // 2. GET preview sees projectFileExists = true
    const getRes = await teamConfigGet(new Request(`http://localhost/api/team/config?sessionId=${sessionId}`))
    expect(getRes.status).toBe(200)
    const getJson = await getRes.json()
    expect(getJson.projectFileExists).toBe(true)

    // 3. Import a bundle that updates existingName prompt & creates importedName + new skill
    const impRes = await teamConfigPost(new Request('http://localhost/api/team/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'import_bundle',
        sessionId,
        syncProjectFiles: true,
        bundle: {
          version: 1,
          agents: [
            {
              name: existingName,
              expertise: 'Updated expertise',
              systemPrompt: 'Updated team prompt',
              platform: 'claude-code',
              model: 'other-model',
              capabilities: ['API', 'DB'],
              tools: ['Read', 'Write'],
            },
            {
              name: importedName,
              expertise: 'QA Reviewer',
              systemPrompt: 'Review diffs carefully',
              platform: 'opencode',
              capabilities: ['QA'],
              tools: ['Read', 'Glob'],
            },
          ],
          skills: [{ name: 'release-check', content: 'Run vitest before PR.' }],
        },
      }),
    }))
    expect(impRes.status).toBe(200)
    const impJson = await impRes.json()
    expect(impJson.updated).toContain(existingName)
    expect(impJson.created).toContain(importedName)
    expect(impJson.writtenSkills).toContain('release-check')

    // Verify local secrets & model (when overwriteModel=false) were preserved, while prompt updated & cliSessionId invalidated
    const refreshed = await prisma.agent.findUnique({ where: { id: existingAgent.id } })
    expect(refreshed?.apiKey).toBe('sk-private-key-must-never-leak-or-overwrite')
    expect(refreshed?.baseUrl).toBe('https://my-private-proxy.example/v1')
    expect(refreshed?.model).toBe('local-model')
    expect(refreshed?.systemPrompt).toBe('Updated team prompt')

    const memberAfter = await prisma.sessionMember.findFirst({ where: { sessionId, agentId: existingAgent.id } })
    expect(memberAfter?.cliSessionId).toBeNull()

    const newlyCreated = await prisma.agent.findUnique({ where: { name: importedName } })
    expect(newlyCreated?.apiKey).toBe('')
    expect(newlyCreated?.baseUrl).toBe('')
    expect(existsSync(join(projectDir, '.agenthub', 'skills', 'release-check.md'))).toBe(true)
  })
})
