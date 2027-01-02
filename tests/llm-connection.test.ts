import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { testLLMConnection } from '@/lib/llm-connection'

let server: Server
let serverOrigin: string

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-key') {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end(`invalid key: ${req.headers.authorization}`)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-test',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      }))
      return
    }
    if (req.url === '/anthropic/messages' && req.method === 'POST') {
      if (req.headers['x-api-key'] !== 'anth-key' || req.headers['anthropic-version'] !== '2023-06-01') {
        res.writeHead(401).end('unauthorized')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'msg-test',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'OK' }],
      }))
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  serverOrigin = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
})

describe('testLLMConnection', () => {
  it('真实请求 OpenAI 兼容端点并返回模型文本', async () => {
    await expect(testLLMConnection({
      apiKey: 'test-key',
      model: 'gpt-test',
      baseUrl: `${serverOrigin}/v1`,
    })).resolves.toBe('OK')
  })

  it('真实请求 Anthropic 兼容端点并返回模型文本', async () => {
    await expect(testLLMConnection({
      apiKey: 'anth-key',
      model: 'claude-sonnet-4-20250514',
      baseUrl: `${serverOrigin}/anthropic`,
    })).resolves.toBe('OK')
  })

  it('脱敏 401 错误体中回显的 apiKey', async () => {
    await expect(testLLMConnection({
      apiKey: 'secret-leaked-key',
      model: 'gpt-test',
      baseUrl: `${serverOrigin}/v1`,
    })).rejects.toThrow(/HTTP 401/)
    try {
      await testLLMConnection({
        apiKey: 'secret-leaked-key',
        model: 'gpt-test',
        baseUrl: `${serverOrigin}/v1`,
      })
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-leaked-key')
    }
  })

  it('拒绝非 https 且非回环的 baseUrl', async () => {
    await expect(testLLMConnection({
      apiKey: 'test-key',
      model: 'gpt-test',
      baseUrl: 'http://example.com/v1',
    })).rejects.toThrow(/不安全/)
  })
})
