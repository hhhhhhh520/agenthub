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
  it('returns ancestors before descendants regardless of query order', () => {
    const tasks = [row('C', ['B']), row('B', ['A']), row('A', [])]
    expect(dependencyClosure(['B'], tasks)).toEqual(['A', 'B'])
    expect(dependencyClosure(['C'], tasks)).toEqual(['A', 'B', 'C'])
  })
})
