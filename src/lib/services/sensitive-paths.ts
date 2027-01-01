/**
 * Contract v1 §1.2 b: 敏感路径定义
 *
 * 越界修改敏感路径 → 任务硬失败,下游不启动。
 * 其他越界 → 软警告(由 execution.ts 处理)。
 *
 * 这套黑名单的设计原则:
 * - 改动会破坏全局依赖、配置、构建状态的文件
 * - 不应由"内容任务"误改的文件(`.env` 是部署边界,不是代码内容)
 * - 改坏后回滚成本高的文件(锁文件、schema)
 *
 * 如果架构师本来就拆了一个"改 package.json"的任务,只要它把该路径
 * 写进 declaredFiles,就不会被判越界。这是给"未声明的偷偷改"设的卡口。
 */

const SENSITIVE_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'tsconfig.json',
  '.gitignore',
])

const SENSITIVE_SUFFIX_PATHS = [
  'prisma/schema.prisma',
]

const SENSITIVE_PATTERNS = [
  /(^|\/)(?:node_modules|\.next|\.git|\.agenthub)(\/|$)/,
  /(^|\/)next\.config\.[a-z]+$/,        // next.config.js / next.config.mjs / next.config.ts
  /(^|\/)tsconfig\.[^/]+\.json$/,       // tsconfig.build.json / frontend/tsconfig.app.json 等
  /(^|\/)vite\.config\.[a-z]+$/,
  /(^|\/)vitest\.config\.[a-z]+$/,
  /(^|\/)webpack\.config\.[a-z]+$/,
  // 任意目录层级的 .env / .env.* 都是部署边界（normalize 已统一小写）
  /(^|\/)\.env(\..*)?$/,
]

/**
 * 标准化路径用于匹配:统一斜杠、去前导 `./`、去结尾 `/`、统一小写（Windows 大小写无关）。
 */
function normalize(p: string): string {
  return p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '').toLowerCase()
}

/**
 * 判断一个文件路径是否敏感(改动应硬失败)。
 *
 * @param filePath - 相对 workDir 的文件路径(git ls-files / git diff --name-only 的输出格式)
 */
export function isSensitivePath(filePath: string): boolean {
  const p = normalize(filePath)
  if (!p) return false

  const base = p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p
  if (SENSITIVE_BASENAMES.has(base)) return true
  for (const suffix of SENSITIVE_SUFFIX_PATHS) {
    if (p === suffix || p.endsWith(`/${suffix}`)) return true
  }
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(p)) return true
  }
  return false
}

/**
 * 从一组越界文件中筛出敏感越界。
 */
export function pickSensitive(undeclared: string[]): string[] {
  return undeclared.filter(isSensitivePath)
}

const SECRET_READ_ENV_TEMPLATE_RE = /(^|\/)\.env\.(?:example|sample|template)$/
const SECRET_READ_PATTERNS = [
  /(^|\/)\.env(\..*)?$/,
  /(^|\/)(?:\.git|\.agenthub)(\/|$)/,
  /\.(?:db|db-wal|db-shm|sqlite|sqlite3|pem|key|p12|pfx)$/,
  /(^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,
  /(^|\/)(?:credentials|secrets?)(?:\.[^/]+)?\.json$/,
]

/**
 * 判断一个路径是否属于禁止通过 MCP `read_artifact` 读取的机密/内部文件
 * （如 `.env`、数据库、私钥、`.git`/`.agenthub`），而允许读取合法的工程配置文件
 * （如 `package.json`、`tsconfig.json`、`prisma/schema.prisma`、`.gitignore`）。
 */
export function isSecretReadPath(filePath: string): boolean {
  const p = normalize(filePath)
  if (!p) return false
  if (SECRET_READ_ENV_TEMPLATE_RE.test(p)) return false
  return SECRET_READ_PATTERNS.some(pattern => pattern.test(p))
}
