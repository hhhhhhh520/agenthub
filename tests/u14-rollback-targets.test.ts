import { describe, it, expect } from 'vitest'
import { buildRollbackTargetRevs } from '../src/lib/u14/actions'

describe('buildRollbackTargetRevs', () => {
  it('uses the earliest affected baseline when tasks touch the same file', () => {
    const plans = [
      { id: 'A', baseSha: 'baseline', files: ['a.txt'] },
      { id: 'B', baseSha: 'edit-a', files: ['a.txt'] },
    ]
    expect(buildRollbackTargetRevs(plans, ['A', 'B'])).toEqual({ 'a.txt': 'baseline' })
  })

  it('keeps the only baseline for files touched by one task', () => {
    const plans = [
      { id: 'A', baseSha: 'baseline', files: ['a.txt'] },
      { id: 'B', baseSha: 'edit-a', files: ['b.txt'] },
    ]
    expect(buildRollbackTargetRevs(plans, ['A', 'B'])).toEqual({ 'a.txt': 'baseline', 'b.txt': 'edit-a' })
  })
})
