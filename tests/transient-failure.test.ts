import { describe, expect, it } from 'vitest'
import {
  buildTransientInterruptionNote,
  classifyTransientRuntimeFailure,
  lastTraceErrorMessage,
} from '@/lib/execution/transient-failure'

describe('transient runtime failure classifier', () => {
  it('matches only explicit runtime interruptions', () => {
    expect(classifyTransientRuntimeFailure('ACP 无输出超过 180000ms')?.kind).toBe('acp_idle_timeout')
    expect(classifyTransientRuntimeFailure('ACP 无输出超过 360000ms（lastUpdate=chunk:thinking, idle=360000ms）')?.kind).toBe('acp_idle_timeout')
    expect(classifyTransientRuntimeFailure('[withTimeout] 超时 1800s')?.kind).toBe('task_timeout')
    expect(classifyTransientRuntimeFailure('ACP 进程退出 code=1 signal=null')?.kind).toBe('acp_process_exit')
  })

  it('never classifies boundary/contract/capability/stop-loss/exhaustion failures as transient', () => {
    const nonTransient = [
      '[敏感路径越界] .env',
      '任务 abc 契约校验失败：[HASH_MISMATCH] contract tampered',
      '任务 abc 能力校验拒绝派发：CAPABILITY_MISMATCH missing Write',
      'Proof of Done 未通过：同因止损：连续命中相同失败指纹 [cmd:pytest:exit=5]',
      '纠偏重试已达上限(3次)，任务停止并标记失败',
      'ACP 无输出超过 180000ms（工作区不可用，未自动增量续跑）',
      'ACP 无输出超过 180000ms（但触发原因包含敏感路径越界，不得当瞬时失败恢复）',
      '',
    ]
    for (const reason of nonTransient) {
      expect(classifyTransientRuntimeFailure(reason)).toBeNull()
    }
  })

  it('finds the last error trace message and builds the incremental continuation note', () => {
    const trace = JSON.stringify([
      { event: 'error', message: 'old error' },
      { event: 'correction', message: 'fixed' },
      { event: 'error', message: 'ACP 无输出超过 180000ms' },
      { event: 'proof', message: 'PASS' },
    ])
    expect(lastTraceErrorMessage(trace)).toBe('ACP 无输出超过 180000ms')
    expect(lastTraceErrorMessage('not json')).toBe('')
    const failure = classifyTransientRuntimeFailure('ACP 无输出超过 180000ms')!
    const note = buildTransientInterruptionNote('ACP 无输出超过 180000ms', failure)
    expect(note).toContain('上次因运行超时/断流中断')
    expect(note).toContain('只补完剩余项并立刻通过验收命令收工')
    expect(note).toContain('不要推倒重写')
  })
})
