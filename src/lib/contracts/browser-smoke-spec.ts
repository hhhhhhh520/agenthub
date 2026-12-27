/**
 * Real-browser layout & console verification contract (Phase 2.10 P0).
 *
 * Pure L0 contract module (zero DB / subprocess / upper-layer dependencies).
 * Defines viewport geometry/console evaluation rules shared with
 * `scripts/browser-smoke.mjs` so jsdom-invisible layout regressions (e.g.
 * fixed trays sliding off-viewport after CSS animations end, mobile horizontal
 * overflow, or `/favicon.ico` 404 console errors) are caught deterministically.
 */

export interface BrowserSmokeViewport {
  name: string
  width: number
  height: number
}

export interface BrowserSmokeElementRect {
  tag: string
  selector: string
  text?: string
  role?: string
  position?: string
  interactive: boolean
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface BrowserSmokeFailedRequest {
  url: string
  status: number
}

export interface BrowserSmokeViewportSnapshot {
  viewport: BrowserSmokeViewport
  step?: string
  scrollWidth: number
  innerWidth: number
  rootTextLength: number
  elements: BrowserSmokeElementRect[]
  pageErrors: string[]
  consoleErrors: string[]
  failedRequests: BrowserSmokeFailedRequest[]
}

export type BrowserSmokeFindingCode =
  | 'EMPTY_ROOT'
  | 'HORIZONTAL_OVERFLOW'
  | 'ELEMENT_OUT_OF_VIEWPORT'
  | 'PAGE_ERROR'
  | 'CONSOLE_ERROR'
  | 'HTTP_ERROR'

export interface BrowserSmokeFinding {
  severity: 'error'
  code: BrowserSmokeFindingCode
  viewport: string
  step?: string
  selector?: string
  message: string
}

export interface BrowserSmokeEvaluation {
  ok: boolean
  findings: BrowserSmokeFinding[]
}

export interface EvaluateBrowserSmokeOptions {
  /** Allow `/favicon.ico` 404 without failing (default: false — strict). */
  allowFavicon404?: boolean
  /** Sub-pixel rounding tolerance in CSS px (default: 1). */
  tolerancePx?: number
}

export const DEFAULT_BROWSER_SMOKE_VIEWPORTS: readonly BrowserSmokeViewport[] = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
]

const FAVICON_RE = /\/favicon\.ico(?:[?#]|$)/i
const FRONTEND_UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|html|css|scss|less)$|(?:^|\/)(?:frontend|client|web)\/.*\.(?:ts|js)$/i

function isFaviconUrl(url: string): boolean {
  return FAVICON_RE.test(url)
}

/**
 * Evaluate a captured browser viewport snapshot for layout, interactivity
 * reachability, uncaught page exceptions, console errors, and HTTP 4xx/5xx.
 */
export function evaluateBrowserSmokeSnapshot(
  snapshot: BrowserSmokeViewportSnapshot,
  opts?: EvaluateBrowserSmokeOptions,
): BrowserSmokeEvaluation {
  const allowFavicon404 = opts?.allowFavicon404 ?? false
  const tol = opts?.tolerancePx ?? 1
  const findings: BrowserSmokeFinding[] = []
  const vpLabel = `${snapshot.viewport.name}(${snapshot.viewport.width}x${snapshot.viewport.height})`
  const step = snapshot.step

  if (snapshot.rootTextLength <= 0 && snapshot.elements.length === 0) {
    findings.push({
      severity: 'error',
      code: 'EMPTY_ROOT',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: '页面渲染内容为空（rootTextLength=0 且无可见元素）',
    })
  }

  if (snapshot.scrollWidth > snapshot.innerWidth + tol) {
    findings.push({
      severity: 'error',
      code: 'HORIZONTAL_OVERFLOW',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: `页面出现横向溢出：scrollWidth=${Math.round(snapshot.scrollWidth)}px > innerWidth=${Math.round(snapshot.innerWidth)}px`,
    })
  }

  for (const el of snapshot.elements) {
    if (el.width <= 0 || el.height <= 0) continue
    const isFloatingOverlay = el.position === 'fixed' || el.position === 'sticky'
    if (!el.interactive && !isFloatingOverlay) continue

    const leftClip = el.left < -tol
    const rightClip = el.right > snapshot.innerWidth + tol
    if (leftClip || rightClip) {
      const label = el.text?.trim() ? `${el.selector} ("${el.text.trim().slice(0, 40)}")` : el.selector
      const roleNote = el.interactive ? '交互控件' : `${el.position} 悬浮容器`
      findings.push({
        severity: 'error',
        code: 'ELEMENT_OUT_OF_VIEWPORT',
        viewport: vpLabel,
        ...(step ? { step } : {}),
        selector: el.selector,
        message: `${roleNote} ${label} 超出视口水平边界：x=${Math.round(el.left)}..${Math.round(el.right)}（视口 0..${Math.round(snapshot.innerWidth)}）`,
      })
    }
  }

  for (const err of snapshot.pageErrors) {
    findings.push({
      severity: 'error',
      code: 'PAGE_ERROR',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: `页面未捕获异常：${err}`,
    })
  }

  for (const req of snapshot.failedRequests) {
    if (req.status < 400) continue
    if (allowFavicon404 && req.status === 404 && isFaviconUrl(req.url)) continue
    findings.push({
      severity: 'error',
      code: 'HTTP_ERROR',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: `静态资源或接口请求失败：HTTP ${req.status} ${req.url}`,
    })
  }

  for (const msg of snapshot.consoleErrors) {
    if (allowFavicon404 && isFaviconUrl(msg) && /404/.test(msg)) continue
    findings.push({
      severity: 'error',
      code: 'CONSOLE_ERROR',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: `浏览器控制台报错：${msg}`,
    })
  }

  return { ok: findings.length === 0, findings }
}

/**
 * Determine whether the code task set includes frontend UI files that warrant
 * real-browser layout & console verification during `verify-*`.
 */
export function hasFrontendUiDeliverables(
  codeTasks: Array<{ description?: string; declaredFiles: string[] }>,
): boolean {
  return codeTasks.some(t =>
    t.declaredFiles.some(f => FRONTEND_UI_FILE_RE.test(f.replace(/\\/g, '/'))),
  )
}

/**
 * Build real-browser verification instructions injected into `verify-*` task
 * descriptions whenever frontend UI deliverables exist.
 */
export function buildBrowserSmokeVerifyGuidance(
  codeTasks: Array<{ description?: string; declaredFiles: string[] }>,
  scriptPath = 'scripts/browser-smoke.mjs',
): string {
  if (!hasFrontendUiDeliverables(codeTasks)) return ''
  return [
    `[真实浏览器布局与控制台验收（前端必检）] 仅通过 jsdom 单测与构建不足以证明页面布局可用。请对构建后的前端产物执行真实无头浏览器检查（例如运行 \`node "${scriptPath}" --dist <前端dist目录>\`，或在启动本地服务后传 \`--url <URL>\`，对浮层/对比托盘/弹窗等关键触发按钮传 \`--click <CSS选择器>\`），覆盖桌面 1440x900 与移动端 390x844 且等待 CSS 动画结束后再测几何位置：`,
    `  1) 页面首屏渲染非空且无横向溢出（scrollWidth <= innerWidth）；`,
    `  2) 所有可见按钮、交互控件及 fixed/sticky 悬浮容器完全落在视口水平范围内，可真实点击；`,
    `  3) 浏览器控制台 0 未捕获异常、0 console.error、0 4xx/5xx 资源错误（含 /favicon.ico 404）。`,
    `  若上述任一真实浏览器检查失败，必须输出 VERIFY_RESULT: FAIL，并在 VERIFY_TARGETS 中精准指向对应前端/样式任务 ID 与文件。`,
  ].join('\n')
}
