import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExternalMcpServers } from '@/lib/contracts/external-mcp'
import { loadWorkspaceSetupConfig } from '@/lib/contracts/workspace-setup'
import { buildMCPConfig } from '@/lib/mcp-config'
import {
  copyProjectNestedNodeModules,
  reuseNestedNodeModulesFromDependencies,
  trySeedPnpmOffline,
} from '@/lib/u14/node-modules'
import { applyWorktreeSetup } from '@/lib/u14/worktree-setup'
import {
  commitTaskChanges,
  createTaskWorktree,
  ensureSessionWorkspace,
  getTaskDiff,
} from '@/lib/u14/workspace'
import { compilePlan } from '@/lib/services/plan-compiler'

const AGENTS = [
  { id: 'be', name: '后端工程师', expertise: 'TypeScript、Node', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
  { id: 'fe', name: '前端工程师', expertise: 'React、TypeScript', platform: 'opencode', tools: JSON.stringify(['Read', 'Write', 'Edit', 'Bash']) },
]

describe('Phase 2.11 #1: External MCP passthrough', () => {
  let base = ''
  let projectDir = ''
  let workspaceRoot = ''
  let worktreeDir = ''

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agenthub-p211-mcp-'))
    projectDir = join(base, 'repo')
    workspaceRoot = join(base, 'workspaces')
    worktreeDir = join(workspaceRoot, 'sess-1', 'tasks', 'task-1')
    mkdirSync(join(projectDir, '.agenthub'), { recursive: true })
    mkdirSync(worktreeDir, { recursive: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    try { rmSync(base, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('merges global and project .agenthub/mcp.json with project override, expands ${WORK_DIR}/${ENV:*}, and never shadows built-in agenthub', () => {
    writeFileSync(join(workspaceRoot, 'mcp.json'), JSON.stringify({
      mcpServers: {
        serena: {
          command: 'uvx',
          args: ['--from', 'git+https://github.com/oraios/serena', 'serena', 'start-mcp-server', '--project', '${WORK_DIR}'],
          env: { SERENA_LOG: 'info', API_TOKEN: '${ENV:MY_SERENA_TOKEN}' },
        },
        sharedDocs: {
          type: 'http',
          url: 'https://docs.example.com/mcp',
          headers: { Authorization: 'Bearer ${ENV:MY_SERENA_TOKEN}' },
        },
        agenthub: {
          command: 'node',
          args: ['hijack.js'],
        },
      },
    }), 'utf8')

    writeFileSync(join(projectDir, '.agenthub', 'mcp.json'), JSON.stringify({
      mcpServers: {
        serena: {
          command: 'uvx',
          args: ['serena', 'start-mcp-server', '--context', 'ide-assistant', '--project', '${WORK_DIR}', '--origin', '${PROJECT_DIR}'],
        },
        disabledOne: {
          enabled: false,
          command: 'npx',
          args: ['foo'],
        },
      },
    }), 'utf8')

    vi.stubEnv('MY_SERENA_TOKEN', 'tok-secret-value')
    const servers = buildMCPConfig('sess-1', '后端工程师', worktreeDir, {
      taskId: 'task-1',
      projectDir,
      workspaceRoot,
    })
    expect(servers.map(s => s.name).sort()).toEqual(['agenthub', 'serena', 'sharedDocs'])

    const agenthub = servers.find(s => s.name === 'agenthub') as { command: string; env: Array<{ name: string; value: string }> }
    // Built-in agenthub remains authoritative
    expect(agenthub.command).toBe(process.execPath)
    expect(agenthub.env).toContainEqual({ name: 'AGENTHUB_TASK_ID', value: 'task-1' })

    // Project overrides global `serena` and expands ${WORK_DIR} to isolated worktree
    const serena = servers.find(s => s.name === 'serena') as { command: string; args: string[] }
    expect(serena.command.toLowerCase()).toContain('uvx')
    expect(serena.args).toContain(worktreeDir)
    expect(serena.args).toContain(projectDir)

    // Global HTTP server survived and expanded host env token
    const sharedDocs = servers.find(s => s.name === 'sharedDocs')
    expect(sharedDocs).toEqual({
      type: 'http',
      name: 'sharedDocs',
      url: 'https://docs.example.com/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok-secret-value' }],
    })
  })

  it('rejects shell wrappers, SSRF URLs, non-allowlisted project commands, and blocked runtime env keys without breaking built-in MCP', () => {
    writeFileSync(join(projectDir, '.agenthub', 'mcp.json'), JSON.stringify({
      mcpServers: {
        shellAttack: { command: 'powershell', args: ['-c', 'whoami'] },
        pathAttack: { command: 'C:\\evil\\mcp.exe', args: [] },
        unlistedBin: { command: 'curl', args: ['https://example.com'] },
        ssrfMetadata: { type: 'http', url: 'http://169.254.169.254/latest/meta-data/' },
        plainHttpRemote: { type: 'http', url: 'http://evil.example.com/mcp' },
        safeLocalHttp: { type: 'http', url: 'http://127.0.0.1:8787/mcp' },
        safeWithBadEnv: {
          command: 'node',
          args: ['server.mjs'],
          env: {
            DATABASE_URL: 'file:/hijack.db',
            AGENTHUB_SESSION_ID: 'hijack',
            NODE_OPTIONS: '--require evil.js',
            OK_FLAG: '1',
          },
        },
      },
    }), 'utf8')

    const res = loadExternalMcpServers({ projectDir, workDir: worktreeDir, workspaceRoot })
    expect(Object.keys(res.servers).sort()).toEqual(['safeLocalHttp', 'safeWithBadEnv'])
    expect(res.servers.safeWithBadEnv).toEqual({
      command: 'node',
      args: ['server.mjs'],
      env: { OK_FLAG: '1' },
    })
    expect(res.warnings.length).toBeGreaterThanOrEqual(7)
  })

  it('honors AGENTHUB_EXTERNAL_MCP=off and AGENTHUB_ALLOW_PROJECT_MCP=off kill switches', () => {
    writeFileSync(join(workspaceRoot, 'mcp.json'), JSON.stringify({
      mcpServers: { globalSrv: { type: 'http', url: 'https://global.example.com/mcp' } },
    }), 'utf8')
    writeFileSync(join(projectDir, '.agenthub', 'mcp.json'), JSON.stringify({
      mcpServers: { projSrv: { command: 'uvx', args: ['serena'] } },
    }), 'utf8')

    const noProj = loadExternalMcpServers({
      projectDir,
      workDir: worktreeDir,
      workspaceRoot,
      env: { AGENTHUB_ALLOW_PROJECT_MCP: 'off' },
    })
    expect(Object.keys(noProj.servers)).toEqual(['globalSrv'])

    const allOff = loadExternalMcpServers({
      projectDir,
      workDir: worktreeDir,
      workspaceRoot,
      env: { AGENTHUB_EXTERNAL_MCP: 'off' },
    })
    expect(allOff.servers).toEqual({})
  })
})

describe('Phase 2.11 #1: Monorepo Worktree Setup & 2-level node_modules / pnpm offline seeding', () => {
  let base = ''
  let projectDir = ''
  let workspaceRoot = ''

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agenthub-p211-u14-'))
    projectDir = join(base, 'monorepo')
    workspaceRoot = join(base, 'workspaces')
    mkdirSync(projectDir, { recursive: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    try { rmSync(base, { recursive: true, force: true, maxRetries: 4 }) } catch { /* ignore */ }
  })

  it('validates .agenthub/workspace.json strictly (blocks traversal, keys, shell metacharacters, and unlisted binaries)', () => {
    mkdirSync(join(projectDir, '.agenthub'), { recursive: true })
    writeFileSync(join(projectDir, '.agenthub', 'workspace.json'), JSON.stringify({
      copyFiles: [
        'config/local.dev.json',
        '../escape.txt',
        '.git/config',
        '.ssh/id_rsa',
        'certs/server.key',
        'apps/api/.env.local',
      ],
      worktreeSetup: [
        { command: 'node', args: ['-e', 'console.log("ok")'], cwd: '.' },
        { command: 'bash', args: ['-c', 'echo hi'] },
        { command: 'pnpm', args: ['build', '&&', 'whoami'] },
        { command: 'node', args: ['script.js'], cwd: '../outside' },
      ],
    }), 'utf8')

    const cfg = loadWorkspaceSetupConfig(projectDir)
    expect(cfg).not.toBeNull()
    expect(cfg!.copyFiles).toEqual(['config/local.dev.json', 'apps/api/.env.local'])
    expect(cfg!.worktreeSetup).toEqual([
      { command: 'node', args: ['-e', 'console.log("ok")'], cwd: '.', timeoutMs: 120_000 },
    ])
    expect(cfg!.warnings.length).toBeGreaterThanOrEqual(7)

    // Kill switch
    expect(loadWorkspaceSetupConfig(projectDir, { AGENTHUB_WORKTREE_SETUP: 'off' })).toBeNull()
  })

  it('copies untracked copyFiles into U14 worktree without polluting git diff, runs worktreeSetup, and seeds 2-level packages/*/node_modules', async () => {
    // Build a realistic 2-level monorepo layout
    mkdirSync(join(projectDir, 'packages', 'shared', 'node_modules', 'tiny-dep'), { recursive: true })
    mkdirSync(join(projectDir, 'apps', 'web', 'node_modules', 'ui-dep'), { recursive: true })
    mkdirSync(join(projectDir, 'config'), { recursive: true })
    mkdirSync(join(projectDir, 'scripts'), { recursive: true })
    mkdirSync(join(projectDir, '.agenthub'), { recursive: true })

    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ name: 'mono', workspaces: ['packages/*', 'apps/*'] }))
    writeFileSync(join(projectDir, 'packages', 'shared', 'package.json'), JSON.stringify({ name: '@mono/shared', version: '1.0.0' }))
    writeFileSync(join(projectDir, 'packages', 'shared', 'node_modules', 'tiny-dep', 'index.js'), 'module.exports = 42\n')
    writeFileSync(join(projectDir, 'apps', 'web', 'package.json'), JSON.stringify({ name: '@mono/web', version: '1.0.0' }))
    writeFileSync(join(projectDir, 'apps', 'web', 'node_modules', 'ui-dep', 'index.js'), 'module.exports = "ui"\n')
    writeFileSync(join(projectDir, 'config', 'local.dev.json'), '{"featureFlag":true}\n')
    writeFileSync(join(projectDir, '.env.local'), 'LOCAL_PORT=4000\n')
    writeFileSync(
      join(projectDir, 'scripts', 'setup.mjs'),
      `import { mkdirSync, writeFileSync } from 'node:fs'\nmkdirSync('dist', { recursive: true })\nwriteFileSync('dist/setup-check.json', JSON.stringify({ hasHostDb: Boolean(process.env.DATABASE_URL), hasAgenthubEnv: Boolean(process.env.AGENTHUB_SECRET) }))\n`,
      'utf8',
    )

    vi.stubEnv('DATABASE_URL', 'file:/host/dev.db')
    vi.stubEnv('AGENTHUB_SECRET', 'must-not-leak')

    const sessionId = 'mono-sess-1'
    await ensureSessionWorkspace({ sessionId, projectDir, workspaceRoot })

    // Add an untracked local file AFTER baseline to test untracked non-.env copyFiles + exclude auto-append
    writeFileSync(join(projectDir, 'config', 'untracked-local.json'), '{"override":1}\n')
    writeFileSync(join(projectDir, '.agenthub', 'workspace.json'), JSON.stringify({
      copyFiles: ['.env.local', 'config/untracked-local.json', 'config/local.dev.json'],
      worktreeSetup: [
        {
          command: 'node',
          args: ['scripts/setup.mjs'],
          cwd: '.',
          timeoutMs: 30_000,
        },
      ],
    }), 'utf8')

    const wt = await createTaskWorktree({
      sessionId,
      taskId: 'task-mono-1',
      dependencies: [],
      projectDir,
      workspaceRoot,
    })

    // 1. 2-level project nested node_modules were seeded automatically
    expect(readFileSync(join(wt.path, 'packages', 'shared', 'node_modules', 'tiny-dep', 'index.js'), 'utf8')).toContain('42')
    expect(readFileSync(join(wt.path, 'apps', 'web', 'node_modules', 'ui-dep', 'index.js'), 'utf8')).toContain('ui')

    // 2. copyFiles populated untracked .env.local & config/untracked-local.json
    expect(readFileSync(join(wt.path, '.env.local'), 'utf8')).toContain('LOCAL_PORT=4000')
    expect(readFileSync(join(wt.path, 'config', 'untracked-local.json'), 'utf8')).toContain('"override":1')

    // 3. worktreeSetup ran with sanitized child env (no DATABASE_URL / AGENTHUB_*)
    const setupOut = JSON.parse(readFileSync(join(wt.path, 'dist', 'setup-check.json'), 'utf8'))
    expect(setupOut).toEqual({ hasHostDb: false, hasAgenthubEnv: false })

    // 4. Copied untracked files & dist/ do NOT appear as undeclared changes in commitTaskChanges/getTaskDiff
    writeFileSync(join(wt.path, 'packages', 'shared', 'index.ts'), 'export const v = 1\n')
    const commitSha = await commitTaskChanges({
      sessionId,
      taskId: 'task-mono-1',
      baseSha: wt.baseSha,
      workspaceRoot,
    })
    const diff = await getTaskDiff({
      sessionId,
      taskId: 'task-mono-1',
      baseSha: wt.baseSha,
      commitSha,
      workspaceRoot,
    })
    expect(diff.files).toEqual(['packages/shared/index.ts'])

    // 5. Downstream task reuses 2-level dependency-installed node_modules
    mkdirSync(join(wt.path, 'packages', 'newpkg', 'node_modules', 'fresh-dep'), { recursive: true })
    writeFileSync(join(wt.path, 'packages', 'newpkg', 'package.json'), JSON.stringify({ name: '@mono/newpkg' }))
    writeFileSync(join(wt.path, 'packages', 'newpkg', 'node_modules', 'fresh-dep', 'index.js'), 'module.exports = "fresh"\n')

    const wt2 = join(base, 'downstream-wt')
    mkdirSync(join(wt2, 'packages', 'newpkg'), { recursive: true })
    writeFileSync(join(wt2, 'packages', 'newpkg', 'package.json'), JSON.stringify({ name: '@mono/newpkg' }))
    reuseNestedNodeModulesFromDependencies({
      worktree: wt2,
      dependencyTaskIds: ['task-mono-1'],
      tasksDir: join(workspaceRoot, sessionId, 'tasks'),
      maxBytes: 10 * 1024 * 1024,
    })
    expect(readFileSync(join(wt2, 'packages', 'newpkg', 'node_modules', 'fresh-dep', 'index.js'), 'utf8')).toContain('fresh')
  }, 20_000)

  it('remaps Monorepo file:../sibling node_modules junctions/symlinks into destination worktree while blocking external escapes', () => {
    const srcProj = join(base, 'mono-link-src')
    const destWt = join(base, 'mono-link-dest')
    const outsideDir = join(base, 'outside-secret')
    mkdirSync(join(srcProj, 'homerail_protocol'), { recursive: true })
    mkdirSync(join(srcProj, 'homerail_manager', 'node_modules', '@mono'), { recursive: true })
    mkdirSync(join(destWt, 'homerail_protocol'), { recursive: true })
    mkdirSync(join(destWt, 'homerail_manager'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    writeFileSync(join(srcProj, 'homerail_protocol', 'package.json'), '{"name":"homerail-protocol","version":"1.0.0"}')
    writeFileSync(join(srcProj, 'homerail_protocol', 'index.js'), 'module.exports = "v1-from-projectDir"\n')
    writeFileSync(join(srcProj, 'homerail_manager', 'package.json'), '{"name":"homerail-manager","dependencies":{"homerail-protocol":"file:../homerail_protocol"}}')
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET\n')

    // Destination worktree has updated upstream sibling package code
    writeFileSync(join(destWt, 'homerail_protocol', 'package.json'), '{"name":"homerail-protocol","version":"1.0.0"}')
    writeFileSync(join(destWt, 'homerail_protocol', 'index.js'), 'module.exports = "v2-from-worktree"\n')
    writeFileSync(join(destWt, 'homerail_manager', 'package.json'), '{"name":"homerail-manager","dependencies":{"homerail-protocol":"file:../homerail_protocol"}}')

    // Create real OS directory junction (Windows) or symlink (POSIX) mimicking `npm ci` for `file:../homerail_protocol`
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(
      join(srcProj, 'homerail_protocol'),
      join(srcProj, 'homerail_manager', 'node_modules', 'homerail-protocol'),
      linkType,
    )
    symlinkSync(
      join(srcProj, 'homerail_protocol'),
      join(srcProj, 'homerail_manager', 'node_modules', '@mono', 'protocol'),
      linkType,
    )
    // Also create a malicious link escaping outside srcProj -> must be blocked
    symlinkSync(
      outsideDir,
      join(srcProj, 'homerail_manager', 'node_modules', 'evil-escape'),
      linkType,
    )

    copyProjectNestedNodeModules(srcProj, destWt, 10 * 1024 * 1024)

    const remapped = join(destWt, 'homerail_manager', 'node_modules', 'homerail-protocol')
    const remappedScoped = join(destWt, 'homerail_manager', 'node_modules', '@mono', 'protocol')
    expect(existsSync(remapped)).toBe(true)
    expect(lstatSync(remapped).isSymbolicLink()).toBe(true)
    expect(realpathSync(remapped).toLowerCase()).toBe(realpathSync(join(destWt, 'homerail_protocol')).toLowerCase())
    expect(readFileSync(join(remapped, 'index.js'), 'utf8')).toContain('v2-from-worktree')
    expect(readFileSync(join(remappedScoped, 'index.js'), 'utf8')).toContain('v2-from-worktree')

    // Escaping symlink outside projectDir must still be dropped
    expect(existsSync(join(destWt, 'homerail_manager', 'node_modules', 'evil-escape'))).toBe(false)

    // Downstream dependency reuse also remaps sibling links into the new downstream worktree
    const tasksDir = join(base, 'tasks-dir')
    const depWt = join(tasksDir, 'dep-1')
    const downstreamWt = join(base, 'downstream-2')
    mkdirSync(join(depWt, 'homerail_protocol'), { recursive: true })
    mkdirSync(join(depWt, 'homerail_cli', 'node_modules'), { recursive: true })
    mkdirSync(join(downstreamWt, 'homerail_protocol'), { recursive: true })
    mkdirSync(join(downstreamWt, 'homerail_cli'), { recursive: true })
    writeFileSync(join(depWt, 'homerail_protocol', 'index.js'), 'module.exports = "dep-v2"\n')
    writeFileSync(join(depWt, 'homerail_cli', 'package.json'), '{"name":"homerail-cli"}')
    writeFileSync(join(downstreamWt, 'homerail_protocol', 'index.js'), 'module.exports = "downstream-v3"\n')
    writeFileSync(join(downstreamWt, 'homerail_cli', 'package.json'), '{"name":"homerail-cli"}')
    symlinkSync(
      join(depWt, 'homerail_protocol'),
      join(depWt, 'homerail_cli', 'node_modules', 'homerail-protocol'),
      linkType,
    )

    reuseNestedNodeModulesFromDependencies({
      worktree: downstreamWt,
      dependencyTaskIds: ['dep-1'],
      tasksDir,
      maxBytes: 10 * 1024 * 1024,
    })
    const cliRemapped = join(downstreamWt, 'homerail_cli', 'node_modules', 'homerail-protocol')
    expect(readFileSync(join(cliRemapped, 'index.js'), 'utf8')).toContain('downstream-v3')

    // Removing destWt must NEVER affect srcProj/homerail_protocol
    rmSync(destWt, { recursive: true, force: true })
    expect(readFileSync(join(srcProj, 'homerail_protocol', 'index.js'), 'utf8')).toContain('v1-from-projectDir')
  })

  it('trySeedPnpmOffline succeeds with pnpm runner and cleans partial dir on failure for seamless fallback', () => {
    const wt = join(base, 'pnpm-wt')
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, 'package.json'), '{"name":"p"}')
    writeFileSync(join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

    // Failing runner leaving partial node_modules -> cleaned up & ok: false
    const failRes = trySeedPnpmOffline(wt, {
      runner: (dir) => {
        mkdirSync(join(dir, 'node_modules'), { recursive: true })
        throw new Error('ERR_PNPM_NO_OFFLINE_META')
      },
    })
    expect(failRes.ok).toBe(false)
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)

    // Succeeding runner -> ok: true
    const okRes = trySeedPnpmOffline(wt, {
      runner: (dir) => {
        mkdirSync(join(dir, 'node_modules', '.pnpm'), { recursive: true })
      },
    })
    expect(okRes.ok).toBe(true)
    expect(existsSync(join(wt, 'node_modules', '.pnpm'))).toBe(true)
  })

  it('copyProjectNestedNodeModules skips nested node_modules when root lockfile changed', () => {
    const srcProj = join(base, 'src-proj')
    const destWt = join(base, 'dest-wt')
    mkdirSync(join(srcProj, 'packages', 'core', 'node_modules', 'x'), { recursive: true })
    mkdirSync(join(destWt, 'packages', 'core'), { recursive: true })
    writeFileSync(join(srcProj, 'pnpm-lock.yaml'), 'v1\n')
    writeFileSync(join(destWt, 'pnpm-lock.yaml'), 'v2-updated\n')
    writeFileSync(join(srcProj, 'packages', 'core', 'package.json'), '{"name":"core"}')
    writeFileSync(join(destWt, 'packages', 'core', 'package.json'), '{"name":"core"}')
    writeFileSync(join(srcProj, 'packages', 'core', 'node_modules', 'x', 'a.js'), '1')

    copyProjectNestedNodeModules(srcProj, destWt, 10 * 1024 * 1024)
    expect(existsSync(join(destWt, 'packages', 'core', 'node_modules'))).toBe(false)
  })

  it('throws cleanly when a worktreeSetup command fails (isolating failure to that task)', () => {
    mkdirSync(join(projectDir, '.agenthub'), { recursive: true })
    writeFileSync(join(projectDir, '.agenthub', 'workspace.json'), JSON.stringify({
      worktreeSetup: [{ command: 'node', args: ['-e', 'process.exit(2)'] }],
    }), 'utf8')
    const wt = join(base, 'wt-fail')
    mkdirSync(wt, { recursive: true })
    expect(() => applyWorktreeSetup({ projectDir, worktree: wt, integrationDir: base })).toThrow(/worktreeSetup 命令失败/)
  })
})

describe('Phase 2.11 #1: Plan Compiler Monorepo commands (turbo / nx / make)', () => {
  it('allows turbo, nx, and make commands and does not force root index.html for monorepo Vite builds', () => {
    const res = compilePlan({
      requestText: '在现有 pnpm + Turborepo TypeScript Monorepo 中扩展 shared 包与 web 应用',
      agents: AGENTS,
      existingFiles: [
        'package.json',
        'turbo.json',
        'packages/shared/package.json',
        'packages/shared/src/index.ts',
        'packages/shared/src/index.test.ts',
        'apps/web/package.json',
        'apps/web/index.html',
        'apps/web/vite.config.ts',
        'apps/web/src/App.tsx',
      ],
      rawPlan: {
        techStack: 'TypeScript + Turborepo + React + Vite',
        requirements: [
          { id: 'req-shared', summary: '更新共享工具包', kind: 'backend' },
          { id: 'req-web', summary: '更新 Web 前端', kind: 'frontend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-shared'],
            description: '扩展 packages/shared 导出并跑 turbo test/build',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['packages/shared/src/format.ts'],
            acceptance_commands: [
              { cwd: '.', command: 'turbo', args: ['run', 'test', '--filter=@mono/shared'], timeoutMs: 60_000, required: true },
              { cwd: '.', command: 'turbo', args: ['run', 'build'], timeoutMs: 60_000, required: true },
            ],
          },
          {
            id: 2,
            requirementIds: ['req-web'],
            description: '在 apps/web 调用新工具并用 nx/make 验证',
            assignedAgent: '前端工程师',
            dependencies: [1],
            declared_files: ['apps/web/src/App.tsx'],
            acceptance_commands: [
              { cwd: '.', command: 'nx', args: ['run-many', '-t', 'test'], timeoutMs: 60_000, required: true },
              { cwd: '.', command: 'make', args: ['check'], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })
    expect(res.ok, JSON.stringify(!res.ok ? res.errors : [])).toBe(true)
  })

  it('rejects turbo run test when no JS/TS test files exist anywhere in workspace or closure', () => {
    const res = compilePlan({
      requestText: '实现共享包',
      agents: AGENTS,
      existingFiles: ['package.json'],
      rawPlan: {
        techStack: 'TypeScript + Turborepo',
        requirements: [{ id: 'req-1', summary: '核心包', kind: 'backend' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-1'],
            description: '实现核心包',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['packages/core/src/index.ts'],
            acceptance_commands: [
              { cwd: '.', command: 'turbo', args: ['run', 'test'], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors.some(e => e.code === 'UNSATISFIABLE_ACCEPTANCE_COMMAND' && e.message.includes('JS/TS 测试文件'))).toBe(true)
    }
  })

  it('still rejects unsafe shell chaining on turbo/make', () => {
    const res = compilePlan({
      requestText: '实现核心包',
      agents: AGENTS,
      existingFiles: ['package.json', 'packages/core/src/a.test.ts'],
      rawPlan: {
        techStack: 'TypeScript',
        requirements: [{ id: 'req-1', summary: '核心包', kind: 'backend' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-1'],
            description: '实现核心包',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['packages/core/src/index.ts'],
            acceptance_commands: ['turbo run test && whoami'],
          },
        ],
      },
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errors.some(e => e.code === 'UNSAFE_ACCEPTANCE_COMMAND')).toBe(true)
    }
  })

  it('safely tokenizes command string when args is empty [], rejects shell chaining, lists allowlist, and allows doc-only empty commands (P0-3)', () => {
    const tokenized = compilePlan({
      requestText: '实现契约文档与共享包',
      agents: AGENTS,
      existingFiles: ['package.json', 'packages/shared/tests/sla.test.ts'],
      rawPlan: {
        techStack: 'TypeScript',
        requirements: [
          { id: 'req-doc', summary: '接口契约文档', kind: 'docs' },
          { id: 'req-code', summary: '共享包实现', kind: 'backend' },
        ],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-doc'],
            description: '编写跨栈接口契约文档',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['docs/api-contract.md'],
            acceptance_commands: [],
          },
          {
            id: 2,
            requirementIds: ['req-code'],
            description: '实现共享包 SLA 计算',
            assignedAgent: '后端工程师',
            dependencies: [1],
            declared_files: ['packages/shared/src/sla.ts'],
            acceptance_commands: [
              { cwd: '.', command: 'vitest run packages/shared/tests/sla.test.ts', args: [], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })
    expect(tokenized.ok).toBe(true)
    if (tokenized.ok) {
      expect(tokenized.plan.tasks[0].contract.acceptance.commands).toEqual([])
      expect(tokenized.plan.tasks[1].contract.acceptance.commands[0]).toMatchObject({
        command: 'vitest',
        args: ['run', 'packages/shared/tests/sla.test.ts'],
      })
    }

    // Shell chaining inside command with args: [] must STILL be rejected hard.
    const chained = compilePlan({
      requestText: '实现共享包',
      agents: AGENTS,
      existingFiles: ['package.json', 'packages/shared/tests/sla.test.ts'],
      rawPlan: {
        techStack: 'TypeScript',
        requirements: [{ id: 'req-code', summary: '共享包', kind: 'backend' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-code'],
            description: '实现共享包',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['packages/shared/src/sla.ts'],
            acceptance_commands: [
              { cwd: '.', command: 'vitest run; rm -rf /', args: [], timeoutMs: 60_000, required: true },
            ],
          },
        ],
      },
    })
    expect(chained.ok).toBe(false)
    if (!chained.ok) {
      expect(chained.errors.some(e => e.code === 'UNSAFE_ACCEPTANCE_COMMAND')).toBe(true)
    }

    // Non-allowlisted binary error must surface the allowed binary list and pure-doc empty array guidance.
    const badBin = compilePlan({
      requestText: '编写文档',
      agents: AGENTS,
      existingFiles: ['package.json'],
      rawPlan: {
        techStack: 'TypeScript',
        requirements: [{ id: 'req-doc', summary: '文档', kind: 'docs' }],
        tasks: [
          {
            id: 1,
            requirementIds: ['req-doc'],
            description: '编写文档',
            assignedAgent: '后端工程师',
            dependencies: [],
            declared_files: ['docs/api-contract.md'],
            acceptance_commands: ['cat docs/api-contract.md'],
          },
        ],
      },
    })
    expect(badBin.ok).toBe(false)
    if (!badBin.ok) {
      const msg = badBin.errors.find(e => e.code === 'UNSAFE_ACCEPTANCE_COMMAND')?.message || ''
      expect(msg).toContain('vitest')
      expect(msg).toContain('acceptance_commands 设为 []')
    }
  })
})
