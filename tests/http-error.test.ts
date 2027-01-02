import { describe, expect, it } from 'vitest'
import { assertOkResponse, readHttpError } from '@/lib/http-error'

describe('assertOkResponse', () => {
  it('2xx 原样返回', async () => {
    const res = new Response('ok', { status: 200 })
    await expect(assertOkResponse(res, '失败')).resolves.toBe(res)
  })

  it('非 2xx 优先透出服务端 error', async () => {
    const res = new Response(JSON.stringify({ error: '数据库不可用' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
    await expect(assertOkResponse(res, '保存失败')).rejects.toThrow('数据库不可用')
  })

  it('非 JSON 错误体使用 fallback + 状态码', async () => {
    const res = new Response('nope', { status: 502 })
    await expect(assertOkResponse(res, '保存失败')).rejects.toThrow('保存失败 (502)')
  })

  it('不消费原响应体，调用方之后仍可 json()', async () => {
    const res = new Response(JSON.stringify({ value: 1 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    await assertOkResponse(res, '失败')
    await expect(res.json()).resolves.toEqual({ value: 1 })
  })

  it('readHttpError 优先取 message/error 并在非 JSON 时附状态码', async () => {
    const withMessage = new Response(JSON.stringify({ message: '会话忙', error: 'LOCKED' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    })
    await expect(readHttpError(withMessage, '操作失败')).resolves.toBe('会话忙')

    const plain = new Response('Bad Gateway', { status: 502 })
    await expect(readHttpError(plain, '操作失败')).resolves.toBe('操作失败 (502)')
  })
})
