import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArchitectPlanMessage } from '@/lib/plan-message-parser'
import { runCompletionQualityGates } from '@/lib/execution/quality-gates'

describe('plan-message-parser', () => {
  it('普通聊天消息返回 null 不触发确认卡', () => {
    expect(parseArchitectPlanMessage('你好，请帮我写一个登录页')).toBeNull()
    expect(parseArchitectPlanMessage('我是产品经理，已复述需求。')).toBeNull()
  })

  it('精准提取架构师计划消息、spec 覆盖并过滤内部 VERIFY_TARGETS/browser-smoke 咒语', () => {
    const raw = [
      '我是架构师。',
      '',
      '# 第一部分：架构设计说明',
      '覆盖 spec-1、spec-2、spec-6 与 spec-3，采用 Schema-First。',
      '',
      '---',
      '',
      '1. 编写 docs/api-contract.md（产出文件：docs/api-contract.md） → 后端工程师',
      '2. 实现前端对比托盘 → 前端工程师，依赖: t1',
      '3. [系统验证任务] 验证以下产出物:\n- [t1] 契约\n[真实浏览器布局与控制台验收（前端必检）] 运行 node "D:\\agenthub\\scripts\\browser-smoke.mjs" --dist frontend/dist\nVERIFY_TARGETS: {"failedTasks":[]}\n最后一行必须只输出 VERIFY_RESULT: PASS → 测试工程师，依赖: 07ba4a88, 295b8d8f',
      '',
      '回复「确认执行」批准该计划。',
      '',
      '> 计划编号：plan-17c77d880dfac51b',
    ].join('\n')

    const parsed = parseArchitectPlanMessage(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.planId).toBe('plan-17c77d880dfac51b')
    expect(parsed!.specIds).toEqual(['spec-1', 'spec-2', 'spec-3', 'spec-6'])
    expect(parsed!.businessTaskCount).toBe(2)
    expect(parsed!.verifyTaskCount).toBe(1)
    expect(parsed!.hasBrowserSmoke).toBe(true)
    expect(parsed!.roles).toEqual(['后端工程师', '前端工程师', '测试工程师'])
    expect(parsed!.architectureProse).toContain('架构设计说明')
    expect(parsed!.architectureProse).not.toContain('plan-17c77d880dfac51b')

    const verifyItem = parsed!.tasks[2]
    expect(verifyItem.isVerify).toBe(true)
    expect(verifyItem.title).toContain('双视口真实浏览器布局')
    expect(verifyItem.title).not.toContain('VERIFY_TARGETS')
    expect(verifyItem.title).not.toContain('browser-smoke.mjs')
  })

  it('精准解析 formatArchitectPlan 输出的「## 架构师方案 / **批次 N（可并行）：** / - 任务 → 角色」真实格式', () => {
    const raw = [
      '我是**架构师**。',
      '',
      '# 第一部分：架构设计说明',
      '完整覆盖 spec-1、spec-2、spec-3。',
      '',
      '---',
      '',
      '## 架构师方案',
      '',
      '### 任务拆解：',
      '',
      '**批次 1（可并行）：**',
      '- 【Schema-First 跨栈契约前置任务】仅编写 docs/api-contract.md → 后端工程师',
      '  修改文件：docs/api-contract.md',
      '  产出字段：["implemented_files","blocked_reason"]',
      '',
      '**批次 2（可并行）：**',
      '- 实现后端骨架与 SQLite 种子数据 → 后端工程师，依赖：c6673319',
      '  修改文件：app/main.py, app/db.py',
      '- 搭建前端工程骨架与类型 → 前端工程师，依赖：c6673319',
      '  修改文件：frontend/package.json',
      '',
      '**批次 3（可并行）：**',
      '- [系统验证任务] 验证以下代码任务的产出物：\n- [07ba4a88-5da8-42d6-b9b9-02d3b3852ec3] 后端骨架\n- [295b8d8f-5754-4044-909e-4287d82c9679] 前端骨架\n[真实浏览器布局与控制台验收（前端必检）] 运行 node "D:\\scripts\\browser-smoke.mjs"\nVERIFY_TARGETS: {"failedTasks":[]}\nVERIFY_RESULT: PASS → 测试工程师，依赖：07ba4a88, 295b8d8f',
      '',
      '回复「确认执行」批准该计划。',
      '',
      '> 计划编号：plan-17c77d880dfac51b',
    ].join('\n')

    const parsed = parseArchitectPlanMessage(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.batchCount).toBe(3)
    expect(parsed!.businessTaskCount).toBe(3)
    expect(parsed!.verifyTaskCount).toBe(1)
    expect(parsed!.tasks).toHaveLength(4)
    expect(parsed!.tasks[0].batch).toBe(1)
    expect(parsed!.tasks[0].role).toBe('后端工程师')
    expect(parsed!.tasks[1].batch).toBe(2)
    expect(parsed!.tasks[2].role).toBe('前端工程师')
    expect(parsed!.tasks[3].isVerify).toBe(true)
    expect(parsed!.tasks[3].title).toContain('双视口真实浏览器布局')
    expect(parsed!.tasks[3].title).not.toContain('VERIFY_TARGETS')
  })

  it('MCP structuredResultVerified=true 时跳过旧文本 [schema 警告] 不向聊天区发假告警', async () => {
    const sendEvent = vi.fn()
    const res = await runCompletionQualityGates({
      taskId: 't-mcp-1',
      taskDescription: '测试 MCP 通道不刷冗余 schema 告警',
      result: '已完成所有文件编写并通过测试，没有在正文末尾附带 JSON 块。',
      outputSchema: JSON.stringify({ implemented_files: 'string[]', blocked_reason: 'string' }),
      declaredFiles: ['app/main.py'],
      attributed: ['app/main.py'],
      batchUndeclared: [],
      changedFiles: ['app/main.py'],
      batchDeclared: ['app/main.py'],
      projectRoot: process.cwd(),
      sessionId: 's-mcp-quiet',
      sendEvent,
      applyCorrection: async () => {},
      taskForTrace: { status: 'reviewing', trace: '[]' },
      diffState: 'changed',
      allowNoChange: false,
      schemaMode: 'soft',
      proofVerified: true,
      structuredResultVerified: true,
    })

    expect(res.schemaCheck.valid).toBe(true)
    expect(res.schemaCheck.status).toBe('ok')
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('ChatArea 已接入 PlanConfirmCard 与 ContextActionBar', () => {
    const chat = readFileSync(join(process.cwd(), 'src/components/chat-area.tsx'), 'utf8')
    expect(chat).toContain('PlanConfirmCard')
    expect(chat).toContain('ContextActionBar')
    expect(chat).toContain('parseArchitectPlanMessage')
  })
})
