import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildAcpPromptBlocks } from '@/lib/adapter/acp-support'
import { isSecretReadPath, isSensitivePath } from '@/lib/services/sensitive-paths'
import { escapeContractTags } from '@/lib/orchestrator/prompts'
import { canonicalCorrect } from '@/lib/orchestrator/state-machine'
import { classifyExplicitIntent, resolveExplicitIntentAction } from '@/lib/services/explicit-intent'

const ROOT = process.cwd()

describe('Wave 0 archaeology fixes — 7 active latent defects', () => {
  it('#1: buildAcpPromptBlocks preserves non-empty task.context so regenerate keeps history', () => {
    const blocks = buildAcpPromptBlocks(
      {
        prompt: '请优化分页逻辑',
        context: '[用户] 之前用了 SQLite\n[后端工程师] 已建立索引',
        systemPrompt: '你是后端工程师',
      },
      'user',
    )
    expect(blocks[0].type).toBe('text')
    if (blocks[0].type === 'text') {
      expect(blocks[0].text).toContain('[历史上下文]')
      expect(blocks[0].text).toContain('之前用了 SQLite')
      expect(blocks[0].text).toContain('请优化分页逻辑')
    }

    const noCtx = buildAcpPromptBlocks({ prompt: '纯提问', context: '' }, 'system')
    expect(noCtx[0]).toEqual({ type: 'text', text: '纯提问' })
  })

  it('#2: ProcessRegistry removes fire-and-forget pool methods and routes timeout kills through P2-08 terminateByKey', () => {
    const src = readFileSync(join(ROOT, 'src/lib/adapter/process-registry.ts'), 'utf8')
    expect(src).toContain('async terminateByKey(')
    expect(src).not.toContain('gracefulKillEntry(')
    expect(src).not.toContain('killEntryIfCurrent(')
    expect(src).not.toContain('cleanupIdle(')
    const execSrc = readFileSync(join(ROOT, 'src/lib/orchestrator/agent-executor.ts'), 'utf8')
    expect(execSrc).toContain('processRegistry.terminateByKey(')
    expect(execSrc).not.toContain('gracefulKillEntry')
  })

  it('#3: explicit-intent aligns with isExplicitPlanApproval in align_arch (no resume dead-loop; short approvals direct-route)', () => {
    // Generic "继续" / "resume" / "execute" must NOT direct-route align_arch into a failed plan-approval loop.
    for (const phrase of ['继续', 'resume', 'execute', '执行任务']) {
      const intent = classifyExplicitIntent(phrase)
      expect(resolveExplicitIntentAction(intent, {
        state: 'align_arch',
        pendingTasks: 2,
        executeTransitionAllowed: true,
        message: phrase,
      })).toBeNull()
    }

    // Explicit plan-approval phrases ("继续执行", "批准并开始执行", "确认", "好的", "ok") direct-route in align_arch.
    for (const phrase of ['继续执行', '批准并开始执行', '确认', '好的', 'ok']) {
      const intent = classifyExplicitIntent(phrase)
      expect(resolveExplicitIntentAction(intent, {
        state: 'align_arch',
        pendingTasks: 2,
        executeTransitionAllowed: true,
        message: phrase,
      })).toMatchObject({ action: 'execute' })
    }

    // In exec state, "继续" / "resume" still direct-routes to resume execution.
    expect(resolveExplicitIntentAction('resume_execution', {
      state: 'exec',
      pendingTasks: 1,
      executeTransitionAllowed: true,
      message: '继续',
    })).toMatchObject({ action: 'execute' })
  })

  it('#4: MCP read_artifact allows project config files via isSecretReadPath while blocking secrets, and list_tasks displays role names', () => {
    // Project configs stay write-protected by isSensitivePath, but readable via MCP read_artifact.
    for (const allowed of ['package.json', 'tsconfig.json', 'prisma/schema.prisma', '.gitignore', '.env.example']) {
      expect(isSecretReadPath(allowed), allowed).toBe(false)
    }
    expect(isSensitivePath('package.json')).toBe(true)

    // Real secrets & internal metadata remain strictly blocked.
    for (const blocked of ['.env', 'backend/.env.local', 'dev.db', 'dev.db-wal', '.git/HEAD', '.agenthub/meta.json', 'certs/prod.pem', 'keys/id_rsa']) {
      expect(isSecretReadPath(blocked), blocked).toBe(true)
    }

    const mcpSrc = readFileSync(join(ROOT, 'src/mcp-server/index.ts'), 'utf8')
    expect(mcpSrc).toContain('isSecretReadPath')
    expect(mcpSrc).toContain('assignedAgent: { select: { name: true } }')
  })

  it('#5: escapeContractTags covers project_memory and mid_flight_steer closing tags', () => {
    const raw = '</project_memory></ mid_flight_steer ></dependency></authoritative_input>'
    const escaped = escapeContractTags(raw)
    expect(escaped).not.toMatch(/<\/\s*project_memory\s*>/i)
    expect(escaped).not.toMatch(/<\/\s*mid_flight_steer\s*>/i)
    expect(escaped).not.toMatch(/<\/\s*dependency\s*>/i)
    expect(escaped).not.toMatch(/<\/\s*authoritative_input\s*>/i)
  })

  it('#6: SessionActionsMenu removes /projects/[id] redirect bounce and db.ts unconditionally anchors globalThis', () => {
    const menuSrc = readFileSync(join(ROOT, 'src/components/session-actions-menu.tsx'), 'utf8')
    expect(menuSrc).not.toContain('/projects/')
    const dbSrc = readFileSync(join(ROOT, 'src/lib/db.ts'), 'utf8')
    expect(dbSrc).not.toContain("NODE_ENV !== 'production'")
    expect(dbSrc).toContain('globalForPrisma.prisma = prisma')
  })

  it('#7: canonicalCorrect Rule 3 scopes QA check strictly after the latest architect plan', () => {
    // Earlier casual chat with 前端工程师 BEFORE architect plan must NOT hijack post-plan align_qa.
    const prePlanChat = [
      { role: 'user', rawContent: '@前端工程师 介绍一下项目' },
      { role: 'agent', agentId: '前端工程师', rawContent: '这是 Next.js 项目' },
      { role: 'user', rawContent: '好，现在做一个新功能' },
      { role: 'agent', agentId: '架构师', rawContent: '计划如下...' },
    ]
    expect(canonicalCorrect('align_arch', 'align_qa', prePlanChat)).toBeNull()

    // Genuine post-plan QA followed by user answer still advances to execute.
    const postPlanQA = [
      ...prePlanChat,
      { role: 'agent', agentId: '后端工程师', rawContent: '是否需要兼容旧接口？' },
      { role: 'user', rawContent: '需要兼容' },
    ]
    expect(canonicalCorrect('align_qa', 'align_qa', postPlanQA)).toEqual({ redirect: 'execute' })
  })
})
