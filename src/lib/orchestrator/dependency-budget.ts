/**
 * Deterministic per-dependency prompt budgeting (Phase 2.10 P0).
 *
 * Replaces the old "slice the whole depPrefix" truncation: every dependency's
 * code skeleton is preserved in full first, then the remaining character
 * budget is split evenly across the prose summaries.
 */

export interface DependencyBlockParts {
  name: string
  schemaAttr: string
  /** Raw escaped skeleton text (without the label line). */
  skeleton?: string
  /** Raw escaped upstream result summary. */
  summary?: string
}

export interface ComposeDependencyPrefixResult {
  prefix: string
  truncated: boolean
  skeletonChars: number
  summaryChars: number
}

const TRUNCATION_NOTE = '[...部分依赖摘要已按配额截断；上游契约与字段以骨架或工作区文件为准]\n\n'
const SKELETON_LABEL = '[上游真实代码/契约签名骨架（以实际代码为准，严禁猜测字段名）]'

function skeletonSection(skeleton: string): string {
  return `${SKELETON_LABEL}\n${skeleton}`
}

function blockOverhead(parts: DependencyBlockParts): number {
  const open = `<dependency name=${JSON.stringify(parts.name)}${parts.schemaAttr}>`
  const close = '</dependency>'
  const hasSkeleton = !!parts.skeleton
  const hasSummary = !!parts.summary
  const labelOverhead = hasSkeleton ? SKELETON_LABEL.length + 1 : 0
  return open.length + close.length + 2 + labelOverhead + (hasSkeleton && hasSummary ? 2 : 0)
}

function buildBlock(parts: DependencyBlockParts): string {
  const open = `<dependency name=${JSON.stringify(parts.name)}${parts.schemaAttr}>`
  const sections: string[] = []
  if (parts.skeleton) sections.push(skeletonSection(parts.skeleton))
  if (parts.summary) sections.push(parts.summary)
  if (sections.length === 0) return ''
  return `${open}\n${sections.join('\n\n')}\n</dependency>`
}

function truncateTo(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  // Avoid splitting a UTF-16 surrogate pair (e.g. emoji) across the slice boundary.
  let end = maxChars
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
    end -= 1
  }
  return end > 0 ? text.slice(0, end) : ''
}

/**
 * Compose the `<dependency>...</dependency>` prefix so its total length stays
 * within `maxChars` (including separators and trailing newlines) when possible.
 */
export function composeDependencyPrefix(
  deps: DependencyBlockParts[],
  maxChars: number,
): ComposeDependencyPrefixResult {
  const active = deps.filter(d => !!d.skeleton || !!d.summary)
  if (active.length === 0) {
    return { prefix: '', truncated: false, skeletonChars: 0, summaryChars: 0 }
  }

  const fullBlocks = active.map(buildBlock)
  const fullPrefix = fullBlocks.join('\n\n') + '\n\n'
  const fullSkeletonChars = active.reduce((sum, d) => sum + (d.skeleton?.length ?? 0), 0)
  const fullSummaryChars = active.reduce((sum, d) => sum + (d.summary?.length ?? 0), 0)
  if (fullPrefix.length <= maxChars) {
    return {
      prefix: fullPrefix,
      truncated: false,
      skeletonChars: fullSkeletonChars,
      summaryChars: fullSummaryChars,
    }
  }

  const noteReserve = Math.min(TRUNCATION_NOTE.length, Math.max(0, maxChars))
  const blockBudget = Math.max(0, maxChars - noteReserve - 2 * (active.length - 1) - 2)
  const overheadTotal = active.reduce((sum, d) => sum + blockOverhead(d), 0)
  const contentBudget = Math.max(0, blockBudget - overheadTotal)

  const withSkeleton = active.filter(d => !!d.skeleton)
  const withSummary = active.filter(d => !!d.summary)
  const skeletonTotal = withSkeleton.reduce((sum, d) => sum + (d.skeleton?.length ?? 0), 0)

  const skeletons = new Map<DependencyBlockParts, string>()
  const summaries = new Map<DependencyBlockParts, string>()

  if (contentBudget === 0 && maxChars > 0) {
    // When many dependencies' XML wrappers exceed maxChars, still preserve as many
    // compact dependency snippets as fit rather than silently dropping every dependency.
    const MIN_SNIPPET = 40
    let remainingBudget = Math.max(0, maxChars - noteReserve - 2)
    for (const d of active) {
      const compactOverhead = blockOverhead({
        name: d.name,
        schemaAttr: d.schemaAttr,
        skeleton: d.skeleton ? 'x' : undefined,
        summary: !d.skeleton && d.summary ? 'x' : undefined,
      })
      const avail = remainingBudget - compactOverhead
      if (avail < MIN_SNIPPET) continue
      if (d.skeleton) {
        const sliced = truncateTo(d.skeleton, avail)
        if (sliced) {
          skeletons.set(d, sliced)
          remainingBudget -= compactOverhead + sliced.length + 2
        }
      } else if (d.summary) {
        const sliced = truncateTo(d.summary, avail)
        if (sliced) {
          summaries.set(d, sliced)
          remainingBudget -= compactOverhead + sliced.length + 2
        }
      }
    }
  } else if (skeletonTotal <= contentBudget) {
    for (const d of withSkeleton) skeletons.set(d, d.skeleton!)
    const remaining = contentBudget - skeletonTotal
    const perSummary = withSummary.length > 0 ? Math.floor(remaining / withSummary.length) : 0
    for (const d of withSummary) {
      const sliced = truncateTo(d.summary!, perSummary)
      if (sliced) summaries.set(d, sliced)
    }
  } else if (withSkeleton.length > 0) {
    // Extremely large skeleton set: split the remaining budget equally.
    const perSkeleton = Math.floor(contentBudget / withSkeleton.length)
    for (const d of withSkeleton) {
      const sliced = truncateTo(d.skeleton!, perSkeleton)
      if (sliced) skeletons.set(d, sliced)
    }
    // No budget left for prose summaries when skeletons alone overflow.
  }

  const rebuilt = active
    .map(d => buildBlock({
      name: d.name,
      schemaAttr: d.schemaAttr,
      skeleton: skeletons.get(d),
      summary: summaries.get(d),
    }))
    .filter(Boolean)

  const note = blockBudget >= 0 && rebuilt.length > 0 ? TRUNCATION_NOTE : ''
  const prefix = rebuilt.length > 0 ? rebuilt.join('\n\n') + '\n\n' + note : ''
  const skeletonChars = [...skeletons.values()].reduce((sum, s) => sum + s.length, 0)
  const summaryChars = [...summaries.values()].reduce((sum, s) => sum + s.length, 0)
  return { prefix, truncated: true, skeletonChars, summaryChars }
}
