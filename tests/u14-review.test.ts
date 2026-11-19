import { describe, it, expect } from 'vitest'
import {
  buildReviewEvent,
  parseReviewState,
  canAcceptTask,
  canAcceptTaskWithGraph,
  collectTransitiveDependencies,
  withReviewStatus,
  isDependencySatisfied,
} from '../src/lib/u14/review'

describe('U14 review state helpers', () => {
  it('reads the latest review event from task trace', () => {
    const trace = JSON.stringify([
      { ts: '1', event: 'start' },
      { ts: '2', event: 'review', status: 'pending', baseSha: 'b', commitSha: 'c', files: ['a.ts'] },
      { ts: '3', event: 'monitor' },
      { ts: '4', event: 'review', status: 'accepted', baseSha: 'b', commitSha: 'c', files: ['a.ts'] },
    ])
    expect(parseReviewState(trace)?.status).toBe('accepted')
  })

  it('treats completed task with a commit but no review event as pending', () => {
    expect(parseReviewState(JSON.stringify([{ event: 'success' }]), { hasWorkspace: true })?.status).toBe('pending')
  })

  it('treats legacy completed task without workspace as not_applicable', () => {
    expect(parseReviewState(JSON.stringify([{ event: 'success' }]), { hasWorkspace: false })?.status).toBe('not_applicable')
  })

  it('marks a no-file task as not_applicable instead of pending review', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'b', branch: 'task/x',
      files: [], declaredFiles: [], undeclared: [], cleanedUndeclared: [],
    })
    expect(review.status).toBe('not_applicable')
    expect(review.acceptBlockedReason).toBeUndefined()
  })

  it('treats accepted and not_applicable reviews as satisfied dependencies', () => {
    const base = { ts: '1', event: 'review' as const, status: 'pending' as const }
    expect(isDependencySatisfied({ ...base, status: 'accepted' })).toBe(true)
    expect(isDependencySatisfied({ ...base, status: 'not_applicable' })).toBe(true)
    expect(isDependencySatisfied({ ...base, status: 'pending' })).toBe(false)
    expect(isDependencySatisfied({ ...base, status: 'rejected' })).toBe(false)
    expect(isDependencySatisfied({ ...base, status: 'rolled_back' })).toBe(false)
    expect(isDependencySatisfied(null)).toBe(false)
  })

  it('blocks accept when declaredFiles is empty but the task changed files', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'c', branch: 'task/x',
      files: ['secret.ts'], declaredFiles: [], undeclared: [], cleanedUndeclared: [],
    })
    expect(review.acceptBlockedReason).toBe('no_declared_files')
    expect(canAcceptTask(review).ok).toBe(false)
  })

  it('requires transitive code dependencies behind a no-file task to be accepted', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'c', branch: 'task/b',
      files: ['b.ts'], declaredFiles: ['b.ts'], undeclared: [], cleanedUndeclared: [],
    })
    const tasks = [
      { id: 'A', dependencies: '[]' },
      { id: 'PM', dependencies: '["A"]' },
      { id: 'B', dependencies: '["PM"]' },
    ]
    expect(collectTransitiveDependencies('B', tasks)).toEqual(['A', 'PM'])
    const accepted = new Set(['PM']) // no-file PM is satisfied
    const blocked = canAcceptTaskWithGraph(review, 'B', tasks, accepted)
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toContain('A')
    accepted.add('A')
    expect(canAcceptTaskWithGraph(review, 'B', tasks, accepted).ok).toBe(true)
  })

  it('allows accept when declaredFiles is non-empty and dependencies are accepted', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'c', branch: 'task/x',
      files: ['a.ts'], declaredFiles: ['a.ts'], undeclared: [], cleanedUndeclared: [],
    })
    expect(canAcceptTask(review, ['dep-1']).ok).toBe(true)
  })

  it('blocks accept when a dependency is not accepted', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'c', branch: 'task/x',
      files: ['a.ts'], declaredFiles: ['a.ts'], undeclared: [], cleanedUndeclared: [],
    })
    const result = canAcceptTask(review, ['dep-1'], new Set<string>())
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('dep-1')
  })

  it('updates only the latest review entry when writing back a status', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'c', branch: 'task/x',
      files: ['a.ts'], declaredFiles: ['a.ts'], undeclared: [], cleanedUndeclared: [],
    })
    const trace = JSON.stringify([
      { ts: '1', event: 'success' },
      { ...review, ts: '2' },
    ])
    const updated = withReviewStatus(trace, 'accepted')
    const entries = JSON.parse(updated)
    expect(entries[1].status).toBe('accepted')
    expect(entries[0].event).toBe('success')
  })
})
