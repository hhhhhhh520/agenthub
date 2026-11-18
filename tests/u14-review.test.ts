import { describe, it, expect } from 'vitest'
import { buildReviewEvent, parseReviewState, canAcceptTask, withReviewStatus } from '../src/lib/u14/review'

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

  it('blocks accept when declaredFiles is empty but the task changed files', () => {
    const review = buildReviewEvent({
      baseSha: 'b', commitSha: 'c', branch: 'task/x',
      files: ['secret.ts'], declaredFiles: [], undeclared: [], cleanedUndeclared: [],
    })
    expect(review.acceptBlockedReason).toBe('no_declared_files')
    expect(canAcceptTask(review).ok).toBe(false)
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
