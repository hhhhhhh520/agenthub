import { describe, expect, it } from 'vitest'
import { parseUnifiedDiff } from '@/lib/diff-parser'

describe('diff-parser', () => {
  it('按 diff --git 精确拆分为多文件并计算增删行数与双模式行号', () => {
    const rawDiff = [
      'diff --git a/frontend/src/styles.css b/frontend/src/styles.css',
      'index 1111111..2222222 100644',
      '--- a/frontend/src/styles.css',
      '+++ b/frontend/src/styles.css',
      '@@ -10,4 +10,5 @@',
      ' .compare-tray {',
      '-  width: 920px;',
      '+  transform: translateX(-50%);',
      '+  width: min(760px, calc(100vw - 24px));',
      ' }',
      'diff --git a/frontend/public/favicon.svg b/frontend/public/favicon.svg',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/frontend/public/favicon.svg',
      '@@ -0,0 +1,2 @@',
      '+<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      '+<!-- icon -->',
    ].join('\n')

    const files = parseUnifiedDiff(rawDiff, ['frontend/src/styles.css', 'frontend/public/favicon.svg', 'empty.txt'])
    expect(files).toHaveLength(3)

    const css = files[0]
    expect(css.path).toBe('frontend/src/styles.css')
    expect(css.status).toBe('modified')
    expect(css.additions).toBe(2)
    expect(css.deletions).toBe(1)
    expect(css.lines.map(l => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['hunk', null, null],
      ['ctx', 10, 10],
      ['del', 11, null],
      ['add', null, 11],
      ['add', null, 12],
      ['ctx', 12, 13],
    ])
    // Split mode pairs del(11) with add(11) on the same row, then null with add(12)
    expect(css.splitRows).toHaveLength(5)
    expect(css.splitRows[2].left?.kind).toBe('del')
    expect(css.splitRows[2].right?.kind).toBe('add')
    expect(css.splitRows[3].left).toBeNull()
    expect(css.splitRows[3].right?.newLine).toBe(12)

    const svg = files[1]
    expect(svg.status).toBe('added')
    expect(svg.additions).toBe(2)
    expect(svg.deletions).toBe(0)

    const empty = files[2]
    expect(empty.path).toBe('empty.txt')
    expect(empty.lines).toEqual([])
  })

  it('空 diff 仅返回 fallback 文件列表不报错', () => {
    const files = parseUnifiedDiff('', ['README.md'])
    expect(files).toHaveLength(1)
    expect(files[0].path).toBe('README.md')
    expect(files[0].additions).toBe(0)
  })
})
