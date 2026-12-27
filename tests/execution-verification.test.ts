import { describe, expect, it } from 'vitest'
import {
  evaluateSystemVerification,
  parseVerifyFailureTargets,
  parseVerifyResult,
  selectVerificationResetTargets,
  verificationPassed,
  VERIFY_RESULT_FAIL,
  VERIFY_RESULT_PASS,
  VERIFY_TARGETS_PREFIX,
} from '../src/lib/execution/verification'

function verifyTask(result: string | null, status = 'completed') {
  return {
    id: 'verify-1',
    description: '[系统验证任务] 验证产出物是否真实可用',
    status,
    result,
  }
}

describe('VERIFY_RESULT marker contract', () => {
  it('accepts only the exact final-line marker', () => {
    expect(parseVerifyResult(`${VERIFY_RESULT_PASS}`).status).toBe('pass')
    expect(parseVerifyResult(`${VERIFY_RESULT_FAIL}`).status).toBe('fail')
    expect(parseVerifyResult(`检查完成\n${VERIFY_RESULT_PASS}\n\n`).status).toBe('pass')
    expect(parseVerifyResult(`  检查完成  \n  ${VERIFY_RESULT_PASS}  `).status).toBe('pass')
  })

  it('takes the last marker when repeated with the same value', () => {
    const parsed = parseVerifyResult(`${VERIFY_RESULT_PASS}\n${VERIFY_RESULT_PASS}`)
    expect(parsed.status).toBe('pass')
    expect(parsed.marker).toBe(VERIFY_RESULT_PASS)
  })

  it('fails closed on conflicting markers even when the last line is PASS', () => {
    const parsed = parseVerifyResult(`${VERIFY_RESULT_FAIL}\n${VERIFY_RESULT_PASS}`)
    expect(parsed.status).toBe('fail')
    expect(parsed.reason).toBe('conflict')
  })

  it('fails closed when the marker is missing or malformed', () => {
    expect(parseVerifyResult('验证通过')).toMatchObject({ status: 'fail', reason: 'missing' })
    expect(parseVerifyResult(`${VERIFY_RESULT_PASS}\n结论：验证通过`)).toMatchObject({
      status: 'fail',
      reason: 'missing',
    })
    expect(parseVerifyResult('VERIFY_RESULT: MAYBE')).toMatchObject({
      status: 'fail',
      reason: 'malformed',
    })
    expect(parseVerifyResult('verify_result: PASS')).toMatchObject({
      status: 'fail',
      reason: 'malformed',
    })
    expect(parseVerifyResult('**VERIFY_RESULT: PASS**')).toMatchObject({
      status: 'fail',
      reason: 'malformed',
    })
    expect(parseVerifyResult('')).toMatchObject({ status: 'fail', reason: 'missing' })
    expect(parseVerifyResult(null)).toMatchObject({ status: 'fail', reason: 'missing' })
  })

  it('ignores body prose and per-item conclusions', () => {
    const misleading = [
      '单项语法验证通过，样式通过。',
      '正文里提到 VERIFY_RESULT: FAIL 不算标记。',
      '最终结论曾经是不通过，但已修复。',
      VERIFY_RESULT_PASS,
    ].join('\n')
    expect(parseVerifyResult(misleading).status).toBe('pass')
    expect(verificationPassed(misleading)).toBe(true)

    const failed = [
      '单项语法验证通过。',
      '最终结论：失败，页面不可用。',
      VERIFY_RESULT_FAIL,
    ].join('\n')
    expect(parseVerifyResult(failed).status).toBe('fail')
    expect(verificationPassed(failed)).toBe(false)
  })

  it('records the raw marker and a summary without marker lines', () => {
    const parsed = parseVerifyResult(`index.html 未引用 styles.css\n${VERIFY_RESULT_FAIL}`)
    expect(parsed.marker).toBe(VERIFY_RESULT_FAIL)
    expect(parsed.summary).toContain('index.html 未引用 styles.css')
    expect(parsed.summary).not.toContain('VERIFY_RESULT')
  })
})

describe('system verification gate', () => {
  it('blocks a completed verification task whose result failed', () => {
    const gate = evaluateSystemVerification([verifyTask(`页面不可用\n${VERIFY_RESULT_FAIL}`)])
    expect(gate.ok).toBe(false)
    expect(gate.failedTaskIds).toEqual(['verify-1'])
    expect(gate.decisions[0]).toMatchObject({
      status: 'fail',
      marker: VERIFY_RESULT_FAIL,
    })
  })

  it('identifies verification tasks by stable id even after the description is edited', () => {
    const edited = {
      ...verifyTask(VERIFY_RESULT_FAIL),
      description: '重新检查页面是否能运行',
    }
    const gate = evaluateSystemVerification([edited])
    expect(gate.ok).toBe(false)
    expect(gate.failedTaskIds).toEqual(['verify-1'])
  })

  it('waits for a verification task that did not run yet', () => {
    const gate = evaluateSystemVerification([verifyTask(VERIFY_RESULT_PASS, 'blocked')])
    expect(gate.status).toBe('waiting')
    expect(gate.ok).toBe(false)
    expect(gate.failedTaskIds).toEqual([])
    expect(gate.waitingTaskIds).toEqual(['verify-1'])
    expect(gate.decisions[0]).toMatchObject({ reason: 'not_completed', waiting: true })
  })

  it('fails a verification task that itself failed', () => {
    const gate = evaluateSystemVerification([verifyTask(null, 'failed')])
    expect(gate.status).toBe('fail')
    expect(gate.failedTaskIds).toEqual(['verify-1'])
  })

  it('allows sessions without a system verification task', () => {
    expect(evaluateSystemVerification([
      { id: 't1', description: '普通代码任务', status: 'completed', result: 'ok' },
    ])).toEqual({
      status: 'pass',
      ok: true,
      failedTaskIds: [],
      waitingTaskIds: [],
      decisions: [],
    })
  })

  it('allows a completed verification task that explicitly passed', () => {
    const gate = evaluateSystemVerification([verifyTask(`检查完毕\n${VERIFY_RESULT_PASS}`)])
    expect(gate.ok).toBe(true)
    expect(gate.decisions[0]).toMatchObject({ status: 'pass', marker: VERIFY_RESULT_PASS })
  })

  it('treats the old natural-language conclusion as missing, not pass', () => {
    const gate = evaluateSystemVerification([verifyTask('最终结论：验证通过')])
    expect(gate.ok).toBe(false)
    expect(gate.decisions[0].reason).toBe('missing')
  })
})

describe('targeted verification failure rollback selection', () => {
  const fullStackTasks = [
    { id: 'be-core', description: '后端核心引擎', declaredFiles: ['backend/app/recommender.py'], dependencies: [] },
    { id: 'be-api', description: '后端 FastAPI 接口', declaredFiles: ['backend/app/main.py'], dependencies: ['be-core'] },
    { id: 'fe-base', description: '前端基础脚手架', declaredFiles: ['frontend/src/App.tsx'], dependencies: [] },
    { id: 'fe-ui', description: '前端对比页与接口适配', declaredFiles: ['frontend/src/api/compare.ts', 'frontend/src/components/ComparePanel.tsx'], dependencies: ['fe-base'] },
    { id: 'e2e', description: '端到端联调测试与文档', declaredFiles: ['tests/test_e2e.py', 'README.md'], dependencies: ['be-api', 'fe-ui'] },
  ]

  it('parses VERIFY_TARGETS structured JSON and preserves VERIFY_RESULT contract', () => {
    const report = [
      '前后端 CompareResponse 字段不一致：前端读取 items，后端返回 rows/best_index。',
      `${VERIFY_TARGETS_PREFIX} {"failedTasks":[{"taskId":"fe-ui","reason":"将 CompareResponse 适配为 rows/best_index","files":["frontend/src/api/compare.ts"]}]}`,
      VERIFY_RESULT_FAIL,
    ].join('\n')

    expect(parseVerifyResult(report).status).toBe('fail')
    const targets = parseVerifyFailureTargets(report)
    expect(targets).toEqual([
      {
        taskId: 'fe-ui',
        reason: '将 CompareResponse 适配为 rows/best_index',
        files: ['frontend/src/api/compare.ts'],
      },
    ])
  })

  it('selects only mismatched root tasks plus downstream dependents when structured targets are given', () => {
    const report = [
      'CompareResponse mismatch',
      `${VERIFY_TARGETS_PREFIX} {"failedTasks":[{"taskId":"fe-ui","reason":"对齐 rows/best_index 字段"}]}`,
      VERIFY_RESULT_FAIL,
    ].join('\n')

    const selection = selectVerificationResetTargets(report, fullStackTasks)
    expect(selection.strategy).toBe('structured_targets')
    expect(selection.rootTargetIds).toEqual(['fe-ui'])
    expect(selection.cascadedIds).toEqual(['e2e'])
    expect(selection.targetIds).toEqual(['fe-ui', 'e2e'])
    expect(selection.reasonByTaskId['fe-ui']).toContain('对齐 rows/best_index 字段')
  })

  it('ignores PASS lines and matches failing file mentions to narrow rollback without structured targets', () => {
    const report = [
      '- backend/app/main.py: PASS (pytest 31 passed)',
      '- frontend/src/api/compare.ts: FAIL - expects items but backend returns rows/best_index',
      VERIFY_RESULT_FAIL,
    ].join('\n')

    const selection = selectVerificationResetTargets(report, fullStackTasks)
    expect(selection.strategy).toBe('file_mention')
    expect(selection.rootTargetIds).toEqual(['fe-ui'])
    expect(selection.cascadedIds).toEqual(['e2e'])
    expect(selection.targetIds).toEqual(['fe-ui', 'e2e'])
  })

  it('falls back to resetting all upstream tasks when failure report cannot be narrowed safely', () => {
    const report = `整体运行崩溃，原因不明\n${VERIFY_RESULT_FAIL}`
    const selection = selectVerificationResetTargets(report, fullStackTasks)
    expect(selection.strategy).toBe('fallback_all')
    expect(selection.targetIds).toEqual(['be-core', 'be-api', 'fe-base', 'fe-ui', 'e2e'])
  })
})
