import { readdirSync } from 'fs'
import { join, resolve } from 'path'
import { isListDirSafe } from './path-safety'

const SKIPPED_DIRS = new Set(['node_modules', '.git', '.next', '.agenthub'])
export const MAX_LIST_DIR_ENTRIES = 500

/**
 * 递归列举目录树，不跟进符号链接/junction（含其子孙），跳过高频大目录并限制总条数。
 * 返回形如 "[D] src" / "[F] src/app.ts" 的行数组（路径相对 rootDir）。
 */
export function listDirTree(rootDir: string, maxEntries: number = MAX_LIST_DIR_ENTRIES): string[] {
  const out: string[] = []
  let truncated = false
  const walk = (rel: string): void => {
    if (truncated) return
    const entries = readdirSync(rel ? join(rootDir, rel) : rootDir, { withFileTypes: true })
    for (const d of entries) {
      if (d.isSymbolicLink()) continue
      if (d.isDirectory() && SKIPPED_DIRS.has(d.name.toLowerCase())) continue
      if (out.length >= maxEntries) {
        truncated = true
        return
      }
      const relPath = rel ? join(rel, d.name) : d.name
      out.push(`${d.isDirectory() ? '[D] ' : '[F] '}${relPath}`)
      if (d.isDirectory()) walk(relPath)
    }
  }
  walk('')
  if (truncated) {
    out.push(`[...已截断，超过 ${maxEntries} 项]`)
  }
  return out
}

/**
 * list_files 工具主体：校验目录后递归列举。
 * 从 mcp-server/index.ts 提取，供测试与 MCP server 共用。
 */
export function listProjectFiles(dir: string | undefined, workDir: string): string {
  if (!isListDirSafe(dir, workDir)) return '错误：路径超出项目目录'
  try {
    return listDirTree(resolve(workDir, dir || '.')).join('\n') || '(空目录)'
  } catch (err) {
    return `列出失败: ${err}`
  }
}
