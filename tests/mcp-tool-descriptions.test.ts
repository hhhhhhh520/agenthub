import { readFileSync } from 'fs'
import { describe, it, expect } from 'vitest'

const source = readFileSync(new URL('../src/mcp-server/index.ts', import.meta.url), 'utf8')

describe('MCP tool descriptions', () => {
  it('uses project-root-relative paths instead of retired agent subdirectories', () => {
    for (const legacy of [
      'frontend/(前端)',
      'backend/(后端)',
      'test/(测试)',
      'architect/(架构)',
      'product/(产品)',
    ]) {
      expect(source).not.toContain(legacy)
    }
    expect(source).toContain('路径相对于项目根目录')
  })

  it('warns agents not to read secrets through read_artifact', () => {
    expect(source).toContain('不要读取 .env')
  })
})
