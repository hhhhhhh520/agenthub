import { describe, it, expect } from 'vitest'
import { dependencyClosure, type U14TaskRow } from '../src/lib/execution/u14-pipeline'

function row(id: string, deps: string[]): U14TaskRow {
  return {
    id, description: id, status: 'completed', dependencies: JSON.stringify(deps),
    declaredFiles: '[]', assignedAgentId: null, cliSessionId: null,
    correctionCount: 0, trace: '[]', result: null, outputSchema: null,
  }
}

describe('U14 dependency closure order', () => {
  it('returns ancestors before descendants', () => {
    const tasks = [row('A', []), row('B', ['A']), row('C', ['B'])]
    expect(dependencyClosure(['B'], tasks)).toEqual(['A', 'B'])
  })

  it('includes the full transitive chain for C', () => {
    const tasks = [row('A', []), row('B', ['A']), row('C', ['B'])]
    expect(dependencyClosure(['C'], tasks)).toEqual(['A', 'B', 'C'])
  })
})
