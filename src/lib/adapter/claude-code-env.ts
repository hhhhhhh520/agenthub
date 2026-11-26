/**
 * Claude provider settings env + historical managed-config cleanup.
 *
 * The ACP transport uses `claudeSettingsEnv()` to pass provider routing per
 * session via `_meta.claudeCode.options.settings.env`; it never writes files.
 * `claudeConfigDir()` / `sweepAgentClaudeConfigDirs()` remain only to clean up
 * directories created by the removed Claude CLI adapter (ISSUE-027); new
 * sessions do not create them.
 *
 * Security: directory names contain only a hash, and sweep only deletes
 * 12-hex directories carrying the old `.agenthub-managed` sentinel.
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface ClaudeProviderConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
}

export interface ClaudeCfgOptions {
  /** 测试注入根目录；默认 ~/.agenthub（评审拍板：home 目录天然在 git 外） */
  root?: string
}

/** 历史哨兵文件名：旧 CLI adapter 写入，sweep 只删含哨兵的 12-hex 目录 */
export const SENTINEL_FILE = '.agenthub-managed'

/** 与 process-registry buildConfigHash/model 清洗同款：括号后缀不参与身份 */
function cleanModel(model?: string): string {
  return (model || '').replace(/\[.*?\]/g, '')
}

function defaultRoot(): string {
  return process.env.AGENTHUB_CLAUDE_CFG_ROOT || join(homedir(), '.agenthub', 'claude-cfg')
}

/**
 * baseUrl 投递终点校验（攻击者审查 🟡）：settings.json 是 ANTHROPIC_AUTH_TOKEN（明文凭据）的
 * 权威投递终点——拒绝把鉴权头发往非 https / 非回环目标（http 明文可被链路窃听）。
 * 回环 http 放行以兼容本地协议桥（p5 local-anthropic-bridge 场景）。
 */
function assertSafeBaseUrl(baseUrl: string): void {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error(`AGENTHUB: agent baseUrl 无法解析为 URL，拒绝写入受管配置: ${JSON.stringify(baseUrl.slice(0, 60))}`)
  }
  if (url.protocol === 'https:') return
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1'
  if (url.protocol === 'http:' && loopback) return
  throw new Error(`AGENTHUB: agent baseUrl 必须为 https 或 http 回环地址（明文凭据保护），实际: ${url.protocol}//${url.hostname}`)
}

/** settings.json env 块内容；baseUrl/apiKey 任一缺失 → null（保留旧路径） */
export function claudeSettingsEnv(cfg: ClaudeProviderConfig): Record<string, string> | null {
  if (!cfg.baseUrl || !cfg.apiKey) return null
  assertSafeBaseUrl(cfg.baseUrl)
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: cfg.baseUrl,
    ANTHROPIC_AUTH_TOKEN: cfg.apiKey,
  }
  const model = cleanModel(cfg.model)
  if (model) {
    env.ANTHROPIC_MODEL = model
    env.ANTHROPIC_SMALL_FAST_MODEL = model
  }
  return env
}

/** 配置 → 受管配置目录路径（纯派生，无 fs）；baseUrl/apiKey 缺失 → null */
export function claudeConfigDir(cfg: ClaudeProviderConfig, opts?: ClaudeCfgOptions): string | null {
  if (!cfg.baseUrl || !cfg.apiKey) return null
  // JSON.stringify 三元组：裸 \n 拼接可被含换行的 baseUrl 构造碰撞（审查 🟢），序列化封死
  const hash = createHash('sha256')
    .update(JSON.stringify([cfg.baseUrl, cfg.apiKey, cleanModel(cfg.model)]))
    .digest('hex')
    .slice(0, 12)
  return join(opts?.root ?? defaultRoot(), hash)
}

/**
 * 生命周期出清（历史遗留）：删除 root 下不在 activeDirs 集合内的旧 CLI 配置目录。
 * 删除三重护栏（安全审查 🔴 + 攻击者审查 🟡）：
 * - 只考虑名字恰为 12 位 hex（本模块 hash 形态）的目录——root 被误配（AGENTHUB_CLAUDE_CFG_ROOT
 *   指向用户关键路径）时删除面收敛到 12-hex 命名空间；
 * - 且必须含本工具哨兵文件（SENTINEL_FILE）——第三方/手工创建的同形目录零删除面；
 * - 逐条 try/catch + 外层 try/catch 永不抛（best-effort，返回已删清单）。
 * 调用契约：调用方必须在「数据源查询成功」之后调用（route/instrumentation 的 try/catch
 * 保证，见 sweepWithCurrentConfigs）——此时空 active 集合 = 「确实零配置」为真，可安全
 * 出清带哨兵的残留目录（最后删除唯一带 key agent 的场景，攻击者审查 🟡）。
 * 附带出清 active 目录内 >1h 的半成品 .settings.*.tmp（写入/rename 失败或崩溃窗口遗留，
 * 内含明文 key，生命周期审查 🟡2.3）。
 */
export function sweepAgentClaudeConfigDirs(activeDirs: string[], opts?: ClaudeCfgOptions): string[] {
  const root = opts?.root ?? defaultRoot()
  const active = new Set(activeDirs.map(p => resolve(p)))
  const removed: string[] = []
  try {
    const entries = readdirSync(root, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!/^[0-9a-f]{12}$/.test(entry.name)) continue // 非 12-hex hash 形态一律不删（安全审查 🔴 护栏）
      const full = resolve(root, entry.name)
      if (active.has(full)) {
        sweepStaleTmpFiles(full)
        continue
      }
      if (!existsSync(join(full, SENTINEL_FILE))) continue // 无哨兵 = 非本工具创建，不删
      try {
        rmSync(full, { recursive: true, force: true })
        removed.push(full)
      } catch {
        /* best-effort：被占用的目录留待下次 sweep */
      }
    }
  } catch {
    return removed // root 尚未创建 = 无可清理；读失败同样按空处理
  }
  return removed
}

/** 出清目录内残留的半成品 tmp（内含明文 key）；>1h 才删，避开并发写入中的 tmp */
function sweepStaleTmpFiles(dir: string): void {
  try {
    for (const f of readdirSync(dir)) {
      if (!/^\.settings\.\d+\.\d+\.tmp$/.test(f)) continue
      const fp = join(dir, f)
      try {
        if (Date.now() - statSync(fp).mtimeMs > 60 * 60 * 1000) rmSync(fp, { force: true })
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* best-effort */
  }
}

/** CLI 合成错误文本的前缀签名（v2.1.270 实测两种死相，issues/ISSUE-027） */
export const CLI_SYNTHETIC_ERROR_PREFIXES: readonly string[] = [
  'Failed to authenticate. API Error:',
  "There's an issue with the selected model",
]

/**
 * CLI 合成错误判定（orchestrator 收口「错误文本被当 LLM 回复消费」——09-27 聊天假成功死相）。
 * 三重判据（评审 #3 长度上限 + 攻击者审查 F1 CJK 放行）：
 * - trim 后以前缀开头；
 * - 长度 <300（实测两形态 ~110/~180 字符）；
 * - **不含 CJK 字符**——CLI 合成错误是纯 ASCII 单行；讨论提示词限「200 字以内」（汉字
 *   ≈200 code units < 300），长度防线在讨论路径天然失效，skipMsg 错误文本回灌下一轮后
 *   健康 agent 以引用错误开头作答会被误拦成片传染——CJK 放行比长度更强的形态判别。
 */
const CLI_SYNTHETIC_MAX_LEN = 300
const CJK_RE = /[一-鿿]/

export function looksLikeCliSyntheticError(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t || t.length >= CLI_SYNTHETIC_MAX_LEN) return false
  if (CJK_RE.test(t)) return false // 含中文 = 人话回复，CLI 合成错误恒纯 ASCII（攻击者审查 F1）
  const lower = t.toLowerCase()
  return CLI_SYNTHETIC_ERROR_PREFIXES.some(p => lower.startsWith(p.toLowerCase()))
}
