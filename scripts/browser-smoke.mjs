#!/usr/bin/env node
/**
 * Real-browser layout, interactivity geometry, and console smoke verifier (Phase 2.10 P0).
 *
 * Uses already-installed Playwright + system Edge/Chrome/Chromium (zero extra browser downloads).
 * Designed to catch jsdom-invisible frontend defects such as:
 *   - CSS animation-end transform loss pushing fixed trays/buttons out of viewport
 *   - Desktop/mobile horizontal overflow (scrollWidth > innerWidth)
 *   - Missing static assets (e.g. /favicon.ico 404), console.error, and uncaught pageerror
 *
 * Usage:
 *   node scripts/browser-smoke.mjs --dist frontend/dist [--api-proxy http://127.0.0.1:18000]
 *   node scripts/browser-smoke.mjs --url http://127.0.0.1:5173
 *   Options:
 *     --viewports 1440x900,390x844   Comma-separated WxH viewports
 *     --wait-ms 400                  Wait after load/click for CSS animations to settle
 *     --click <selector>             Repeatable selector to click & re-check geometry
 *     --allow-favicon-404            Do not fail on /favicon.ico 404
 *     --timeout-ms 15000             Navigation / click timeout
 */
import http from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

const FAVICON_RE = /\/favicon\.ico(?:[?#]|$)/i

function parseArgs(argv) {
  const opts = {
    url: '',
    dist: '',
    apiProxy: '',
    viewports: [
      { name: 'desktop', width: 1440, height: 900 },
      { name: 'mobile', width: 390, height: 844 },
    ],
    waitMs: 400,
    timeoutMs: 15_000,
    clicks: [],
    allowFavicon404: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--url') opts.url = argv[++i] || ''
    else if (arg === '--dist') opts.dist = argv[++i] || ''
    else if (arg === '--api-proxy') opts.apiProxy = argv[++i] || ''
    else if (arg === '--wait-ms') opts.waitMs = Math.max(0, Number.parseInt(argv[++i] || '400', 10) || 0)
    else if (arg === '--timeout-ms') opts.timeoutMs = Math.max(1000, Number.parseInt(argv[++i] || '15000', 10) || 15_000)
    else if (arg === '--click') {
      const sel = argv[++i]
      if (sel) opts.clicks.push(sel)
    } else if (arg === '--allow-favicon-404') {
      opts.allowFavicon404 = true
    } else if (arg === '--viewports') {
      const raw = argv[++i] || ''
      const parsed = raw.split(',').map((token, idx) => {
        const m = /^(\d+)x(\d+)$/i.exec(token.trim())
        if (!m) return null
        const width = Number.parseInt(m[1], 10)
        const height = Number.parseInt(m[2], 10)
        const name = width >= 1024 ? (idx === 0 ? 'desktop' : `vp-${idx}`) : (width <= 500 ? 'mobile' : `vp-${idx}`)
        return { name, width, height }
      }).filter(Boolean)
      if (parsed.length > 0) opts.viewports = parsed
    }
  }
  return opts
}

function startStaticServer(distDir, apiProxy) {
  const absRoot = resolve(distDir)
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    throw new Error(`dist directory does not exist: ${absRoot}`)
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (apiProxy && reqUrl.pathname.startsWith('/api')) {
          const target = new URL(reqUrl.pathname + reqUrl.search, apiProxy)
          const chunks = []
          for await (const c of req) chunks.push(c)
          const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined
          const headers = { ...req.headers }
          delete headers.host
          const upstream = await fetch(target, {
            method: req.method,
            headers,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
          })
          res.statusCode = upstream.status
          upstream.headers.forEach((v, k) => {
            if (k.toLowerCase() !== 'transfer-encoding') res.setHeader(k, v)
          })
          const buf = Buffer.from(await upstream.arrayBuffer())
          res.end(buf)
          return
        }

        const relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '')
        let filePath = resolve(absRoot, relPath || 'index.html')
        if (!filePath.toLowerCase().startsWith(absRoot.toLowerCase())) {
          res.statusCode = 403
          res.end('Forbidden')
          return
        }
        if (existsSync(filePath) && statSync(filePath).isDirectory()) {
          filePath = join(filePath, 'index.html')
        }
        if (!existsSync(filePath)) {
          // SPA fallback only for extensionless routes; missing assets (e.g. /favicon.ico) MUST return 404.
          if (!extname(relPath)) {
            filePath = join(absRoot, 'index.html')
          }
        }
        if (!existsSync(filePath) || !statSync(filePath).isFile()) {
          res.statusCode = 404
          res.end('Not Found')
          return
        }
        const ext = extname(filePath).toLowerCase()
        res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream')
        res.end(readFileSync(filePath))
      } catch (err) {
        res.statusCode = 500
        res.end(String(err))
      }
    })

    server.once('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolvePromise({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}

async function detectBrowserExecutable(chromium) {
  const explicit = process.env.AGENTHUB_BROWSER_PATH?.trim()
  if (explicit && existsSync(explicit)) return { executablePath: explicit, label: explicit }

  try {
    const bundled = chromium.executablePath()
    if (bundled && existsSync(bundled)) return { executablePath: bundled, label: 'playwright-chromium' }
  } catch { /* ignore */ }

  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
      : [
          '/usr/bin/microsoft-edge',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ]

  for (const path of candidates) {
    if (existsSync(path)) return { executablePath: path, label: path }
  }
  return null
}

function evaluateSnapshot(snapshot, { allowFavicon404 = false, tolerancePx = 1 } = {}) {
  const findings = []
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

  if (snapshot.scrollWidth > snapshot.innerWidth + tolerancePx) {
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
    if (el.left < -tolerancePx || el.right > snapshot.innerWidth + tolerancePx) {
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
    if (allowFavicon404 && req.status === 404 && FAVICON_RE.test(req.url)) continue
    findings.push({
      severity: 'error',
      code: 'HTTP_ERROR',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: `静态资源或接口请求失败：HTTP ${req.status} ${req.url}`,
    })
  }

  for (const msg of snapshot.consoleErrors) {
    if (allowFavicon404 && FAVICON_RE.test(msg) && /404/.test(msg)) continue
    findings.push({
      severity: 'error',
      code: 'CONSOLE_ERROR',
      viewport: vpLabel,
      ...(step ? { step } : {}),
      message: `浏览器控制台报错：${msg}`,
    })
  }

  return findings
}

async function capturePageGeometry(page) {
  return page.evaluate(() => {
    const isVisible = (el) => {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') === 0) {
        return false
      }
      const rect = el.getBoundingClientRect()
      return rect.width > 0.5 && rect.height > 0.5
    }

    const describeSelector = (el) => {
      const tag = el.tagName.toLowerCase()
      const idPart = el.id ? `#${el.id}` : ''
      const classes = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2)
        : []
      const classPart = classes.length > 0 ? `.${classes.join('.')}` : ''
      return `${tag}${idPart}${classPart}`
    }

    const interactiveSelector = 'button, a[href], [role="button"], input:not([type="hidden"]), select, textarea'
    const interactiveSet = new Set(document.querySelectorAll(interactiveSelector))
    const elements = []
    const seen = new Set()

    for (const el of document.querySelectorAll('*')) {
      if (seen.has(el)) continue
      const interactive = interactiveSet.has(el)
      const style = window.getComputedStyle(el)
      const pos = style.position
      if (!interactive && pos !== 'fixed' && pos !== 'sticky') continue
      if (!isVisible(el)) continue
      seen.add(el)
      const rect = el.getBoundingClientRect()
      elements.push({
        tag: el.tagName.toLowerCase(),
        selector: describeSelector(el),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        role: el.getAttribute('role') || undefined,
        position: pos,
        interactive,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      })
    }

    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      rootTextLength: (document.body?.innerText || '').trim().length,
      elements,
    }
  })
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.url && !opts.dist) {
    console.error(JSON.stringify({ ok: false, error: 'Must pass --url <URL> or --dist <dir>' }))
    process.exit(2)
  }

  let playwright
  try {
    playwright = await import('@playwright/test')
  } catch {
    try {
      playwright = await import('playwright')
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: `Playwright not available: ${err}` }))
      process.exit(2)
    }
  }

  const chromium = playwright.chromium
  const browserInfo = await detectBrowserExecutable(chromium)
  if (!browserInfo) {
    console.error(JSON.stringify({ ok: false, error: 'No Chromium/Edge/Chrome executable found' }))
    process.exit(2)
  }

  let staticSrv = null
  let browser = null
  try {
    const targetUrl = opts.url || (staticSrv = await startStaticServer(opts.dist, opts.apiProxy)).url
    browser = await chromium.launch({
      executablePath: browserInfo.executablePath,
      headless: true,
      args: ['--disable-gpu', '--no-sandbox'],
    })

    const allFindings = []
    const viewportSummaries = []

    for (const vp of opts.viewports) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } })
      const page = await context.newPage()
      const pageErrors = []
      const consoleErrors = []
      const failedRequests = []

      page.on('pageerror', err => pageErrors.push(err?.message || String(err)))
      page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text())
      })
      page.on('response', res => {
        if (res.status() >= 400) failedRequests.push({ url: res.url(), status: res.status() })
      })

      await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: opts.timeoutMs })
      if (opts.waitMs > 0) await page.waitForTimeout(opts.waitMs)

      // Headless Chromium/Edge may skip the implicit browser /favicon.ico probe that
      // real headed browsers always fire; check explicitly unless opted out.
      if (!opts.allowFavicon404) {
        const hasIconLink = await page.evaluate(() => Boolean(document.querySelector('link[rel*="icon"][href]')))
        if (!hasIconLink) {
          const favUrl = new URL('/favicon.ico', targetUrl).href
          const alreadyLogged = failedRequests.some(r => FAVICON_RE.test(r.url))
          if (!alreadyLogged) {
            try {
              const favRes = await page.request.get(favUrl, { timeout: Math.min(opts.timeoutMs, 5000) })
              if (favRes.status() >= 400) {
                failedRequests.push({ url: favUrl, status: favRes.status() })
              }
            } catch {
              // Ignore network abort if target closed
            }
          }
        }
      }

      const initialGeom = await capturePageGeometry(page)
      const initialFindings = evaluateSnapshot(
        { viewport: vp, step: 'initial', ...initialGeom, pageErrors, consoleErrors, failedRequests },
        { allowFavicon404: opts.allowFavicon404 },
      )
      allFindings.push(...initialFindings)

      for (const selector of opts.clicks) {
        const stepErrors = []
        const stepConsole = []
        const stepFailed = []
        const onPageErr = (err) => stepErrors.push(err?.message || String(err))
        const onConsole = (msg) => { if (msg.type() === 'error') stepConsole.push(msg.text()) }
        const onResp = (res) => { if (res.status() >= 400) stepFailed.push({ url: res.url(), status: res.status() }) }
        page.on('pageerror', onPageErr)
        page.on('console', onConsole)
        page.on('response', onResp)
        try {
          await page.locator(selector).first().click({ timeout: opts.timeoutMs })
          if (opts.waitMs > 0) await page.waitForTimeout(opts.waitMs)
          const postGeom = await capturePageGeometry(page)
          const clickFindings = evaluateSnapshot(
            { viewport: vp, step: `click:${selector}`, ...postGeom, pageErrors: stepErrors, consoleErrors: stepConsole, failedRequests: stepFailed },
            { allowFavicon404: opts.allowFavicon404 },
          )
          allFindings.push(...clickFindings)
        } catch (clickErr) {
          allFindings.push({
            severity: 'error',
            code: 'ELEMENT_OUT_OF_VIEWPORT',
            viewport: `${vp.name}(${vp.width}x${vp.height})`,
            step: `click:${selector}`,
            selector,
            message: `点击交互元素 ${selector} 失败（可能被遮挡或位于视口外）：${clickErr instanceof Error ? clickErr.message.split('\n')[0] : String(clickErr)}`,
          })
        } finally {
          page.off('pageerror', onPageErr)
          page.off('console', onConsole)
          page.off('response', onResp)
        }
      }

      viewportSummaries.push({
        viewport: vp,
        scrollWidth: initialGeom.scrollWidth,
        innerWidth: initialGeom.innerWidth,
        checkedElements: initialGeom.elements.length,
      })

      await context.close()
    }

    const report = {
      ok: allFindings.length === 0,
      target: targetUrl,
      browser: browserInfo.label,
      viewports: viewportSummaries,
      findings: allFindings,
    }
    console.log(JSON.stringify(report, null, 2))
    process.exit(report.ok ? 0 : 1)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (staticSrv) await staticSrv.close().catch(() => {})
  }
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
  process.exit(1)
})
