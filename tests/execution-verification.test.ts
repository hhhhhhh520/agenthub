import { describe, expect, it } from 'vitest'
import {
  evaluateSystemVerification,
  parseVerifyResult,
  verificationPassed,
  VERIFY_RESULT_FAIL,
  VERIFY_RESULT_PASS,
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
