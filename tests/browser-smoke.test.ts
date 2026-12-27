import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  buildBrowserSmokeVerifyGuidance,
  evaluateBrowserSmokeSnapshot,
  hasFrontendUiDeliverables,
} from '@/lib/contracts/browser-smoke-spec'
import { buildVerifyDescription } from '@/lib/services/alignment/plan-protocol'

const SCRIPT_PATH = resolve(process.cwd(), 'scripts', 'browser-smoke.mjs')

function hasLocalBrowserBinary(): boolean {
  const candidates = process.platform === 'win32'
    ? [
        process.env.AGENTHUB_BROWSER_PATH || '',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : [
        process.env.AGENTHUB_BROWSER_PATH || '',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/microsoft-edge',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
      ]
  return candidates.some(p => p && existsSync(p))
}

describe('Phase 2.10 (2.3) — Real-browser layout & console smoke verification', () => {
  it('detects off-viewport fixed tray, off-viewport button, horizontal overflow, and favicon 404 in pure snapshot evaluation', () => {
    const res = evaluateBrowserSmokeSnapshot({
      viewport: { name: 'desktop', width: 1440, height: 900 },
      step: 'click:#select-compare',
      scrollWidth: 1640,
      innerWidth: 1440,
      rootTextLength: 120,
      elements: [
        {
          tag: 'div',
          selector: 'div.compare-tray',
          text: '已选 2 款 开始对比',
          position: 'fixed',
          interactive: false,
          left: 720,
          top: 820,
          right: 1640,
          bottom: 880,
          width: 920,
          height: 60,
        },
        {
          tag: 'button',
          selector: 'button#start-compare',
          text: '开始对比',
          position: 'static',
          interactive: true,
          left: 1513,
          top: 830,
          right: 1621,
          bottom: 870,
          width: 108,
          height: 40,
        },
      ],
      pageErrors: [],
      consoleErrors: ['Failed to load resource: the server responded with a status of 404 (Not Found)'],
      failedRequests: [{ url: 'http://127.0.0.1:15173/favicon.ico', status: 404 }],
    })

    expect(res.ok).toBe(false)
    const codes = res.findings.map(f => f.code)
    expect(codes).toContain('HORIZONTAL_OVERFLOW')
    expect(codes).toContain('ELEMENT_OUT_OF_VIEWPORT')
    expect(codes).toContain('HTTP_ERROR')
    expect(codes).toContain('CONSOLE_ERROR')
  })

  it('passes when all interactive buttons and fixed trays sit within viewport and console/network are clean', () => {
    const res = evaluateBrowserSmokeSnapshot({
      viewport: { name: 'desktop', width: 1440, height: 900 },
      scrollWidth: 1440,
      innerWidth: 1440,
      rootTextLength: 120,
      elements: [
        {
          tag: 'div',
          selector: 'div.compare-tray',
          position: 'fixed',
          interactive: false,
          left: 260,
          top: 820,
          right: 1180,
          bottom: 880,
          width: 920,
          height: 60,
        },
        {
          tag: 'button',
          selector: 'button#start-compare',
          text: '开始对比',
          position: 'static',
          interactive: true,
          left: 1050,
          top: 830,
          right: 1160,
          bottom: 870,
          width: 110,
          height: 40,
        },
      ],
      pageErrors: [],
      consoleErrors: [],
      failedRequests: [],
    })
    expect(res.ok).toBe(true)
    expect(res.findings).toEqual([])
  })

  it('injects real-browser verification guidance into verify-* description only when frontend UI files exist', () => {
    const backendOnly = [{ id: 'be-1', description: '实现 API', declaredFiles: ['app/main.py', 'tests/test_api.py'] }]
    expect(hasFrontendUiDeliverables(backendOnly)).toBe(false)
    expect(buildBrowserSmokeVerifyGuidance(backendOnly)).toBe('')
    expect(buildVerifyDescription(backendOnly)).not.toContain('真实浏览器布局与控制台验收')

    const fullStack = [
      ...backendOnly,
      { id: 'fe-1', description: '实现对比托盘', declaredFiles: ['frontend/src/components/CompareTray.tsx', 'frontend/src/components/CompareTray.css'] },
    ]
    expect(hasFrontendUiDeliverables(fullStack)).toBe(true)
    const desc = buildVerifyDescription(fullStack)
    expect(desc).toContain('真实浏览器布局与控制台验收')
    expect(desc).toContain('browser-smoke.mjs')
    expect(desc).toContain('1440x900')
    expect(desc).toContain('390x844')
  })
})

describe.skipIf(!hasLocalBrowserBinary())('Phase 2.10 (2.3) — Real headless browser reproduction of B3-Go CompareTray bug', () => {
  let distDir: string
  let externalCwd: string

  beforeEach(() => {
    distDir = mkdtempSync(join(tmpdir(), 'agenthub-browser-smoke-dist-'))
    externalCwd = mkdtempSync(join(tmpdir(), 'agenthub-browser-smoke-cwd-'))
  })

  afterEach(() => {
    rmSync(distDir, { recursive: true, force: true })
    rmSync(externalCwd, { recursive: true, force: true })
  })

  it('FAILS on B3-Go CompareTray animation-end transform loss + missing favicon, then PASSES after CSS & favicon fix (invoked from external worktree cwd)', { timeout: 30_000 }, () => {
    // 1. Reproduce the exact B3-Go defect: `.compare-tray` has `left: 50%; width: 920px`
    //    and `@keyframes` translates -50% only DURING the animation; once animation ends
    //    (150ms < waitMs 350ms), resting `transform` snaps back to `none`, pushing the
    //    `#start-compare` button out past x=1440! Plus no favicon -> HTTP 404.
    const brokenHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PhonePick Broken Tray</title>
  <style>
    body { margin: 0; font-family: sans-serif; padding: 16px; }
    @keyframes compare-tray-in {
      from { opacity: 0; transform: translate(-50%, 16px); }
      to { opacity: 1; transform: translate(-50%, 0); }
    }
    .compare-tray {
      position: fixed;
      left: 50%;
      bottom: 16px;
      width: 920px;
      display: none;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      background: #111;
      color: #fff;
      box-sizing: border-box;
      animation: compare-tray-in 0.12s ease-out;
    }
    .compare-tray.open { display: flex; }
  </style>
</head>
<body>
  <main>
    <h1>PhonePick</h1>
    <button id="select-compare" type="button">加入对比</button>
  </main>
  <div class="compare-tray" id="tray">
    <span>已选 2 款手机</span>
    <button id="start-compare" type="button">开始对比</button>
  </div>
  <script>
    document.getElementById('select-compare').addEventListener('click', () => {
      document.getElementById('tray').classList.add('open');
    });
  </script>
</body>
</html>`
    writeFileSync(join(distDir, 'index.html'), brokenHtml, 'utf8')

    let brokenExit = 0
    let brokenStdout = ''
    try {
      brokenStdout = execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--dist', distDir, '--wait-ms', '300', '--click', '#select-compare'],
        { cwd: externalCwd, encoding: 'utf8', timeout: 25_000, windowsHide: true },
      )
    } catch (err) {
      const e = err as { status?: number; stdout?: string }
      brokenExit = e.status ?? 1
      brokenStdout = String(e.stdout ?? '')
    }

    expect(brokenExit).toBe(1)
    const brokenReport = JSON.parse(brokenStdout) as {
      ok: boolean
      findings: Array<{ code: string; selector?: string; message: string }>
    }
    expect(brokenReport.ok).toBe(false)
    expect(brokenReport.findings.some(f => f.code === 'ELEMENT_OUT_OF_VIEWPORT' && f.selector?.includes('compare-tray'))).toBe(true)
    expect(brokenReport.findings.some(f => f.code === 'ELEMENT_OUT_OF_VIEWPORT' && f.selector?.includes('start-compare'))).toBe(true)
    expect(brokenReport.findings.some(f => f.code === 'HTTP_ERROR' && f.message.includes('favicon.ico'))).toBe(true)

    // 2. Fix `.compare-tray` resting `transform: translateX(-50%)` + responsive `max-width` + inline SVG favicon.
    const fixedHtml = brokenHtml
      .replace(
        '<title>PhonePick Broken Tray</title>',
        '<title>PhonePick Fixed Tray</title>\n  <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22><rect width=%2216%22 height=%2216%22 fill=%22%232563eb%22/></svg>" />',
      )
      .replace(
        'width: 920px;',
        'width: min(920px, calc(100vw - 24px));\n      transform: translateX(-50%);',
      )
    writeFileSync(join(distDir, 'index.html'), fixedHtml, 'utf8')

    const fixedStdout = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--dist', distDir, '--wait-ms', '300', '--click', '#select-compare'],
      { cwd: externalCwd, encoding: 'utf8', timeout: 25_000, windowsHide: true },
    )
    const fixedReport = JSON.parse(fixedStdout) as {
      ok: boolean
      findings: unknown[]
      viewports: Array<{ viewport: { width: number; height: number } }>
    }
    expect(fixedReport.ok).toBe(true)
    expect(fixedReport.findings).toEqual([])
    expect(fixedReport.viewports.map(v => v.viewport.width)).toEqual([1440, 390])
  })
})
