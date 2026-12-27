import { describe, expect, it } from 'vitest'
import { FILE_LOCK_RETRY_DELAYS, ReviewActionError, retryFileOperation } from '../src/lib/u14/actions'

function lockError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: file is locked`), { code })
}

describe('retryFileOperation', () => {
  it('pins the U14 retry schedule (3 retries, 100/300/900ms)', () => {
    expect(FILE_LOCK_RETRY_DELAYS).toEqual([100, 300, 900])
  })

  it('does not retry a successful operation', async () => {
    let calls = 0
    const result = await retryFileOperation('a.txt', () => {
      calls++
      return 'ok'
    }, [0, 0, 0])
    expect(result).toBe('ok')
    expect(calls).toBe(1)
  })

  it('retries transient Windows lock errors until the write succeeds', async () => {
    let calls = 0
    const result = await retryFileOperation('a.txt', () => {
      calls++
      if (calls < 3) throw lockError('EBUSY')
      return 'ok'
    }, [0, 0, 0])
    expect(result).toBe('ok')
    expect(calls).toBe(3)
  })

  it('fails closed with ACCEPT_FILE_LOCKED after three retries', async () => {
    let calls = 0
    const err = await retryFileOperation('src/locked.txt', () => {
      calls++
      throw lockError('EPERM')
    }, [0, 0, 0]).catch(error => error)

    expect(err).toBeInstanceOf(ReviewActionError)
    expect(err.code).toBe('ACCEPT_FILE_LOCKED')
    expect(err.message).toContain('src/locked.txt')
    expect(err.message).toContain('EPERM')
    expect(calls).toBe(4) // first attempt + 3 retries
  })

  it('does not retry non-lock errors', async () => {
    let calls = 0
    const err = await retryFileOperation('missing.txt', () => {
      calls++
      throw lockError('ENOENT')
    }, [0, 0, 0]).catch(error => error)

    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('ENOENT')
    expect(calls).toBe(1)
  })
})
