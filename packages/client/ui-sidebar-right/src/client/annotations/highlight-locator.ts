/**
 * Pure DOM text-anchor extraction and resilient 4-tier relocation for Codex-style inline review highlights.
 * Never mutates React-managed DOM nodes.
 */
import type { ReviewAnnotationAnchor } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** Extracted text-selection anchor subtype. */
export type TextSelectionAnchor = Extract<ReviewAnnotationAnchor, { readonly kind: 'text-selection' }>

/** Viewport-space rectangle snapshot used for selection locking and non-destructive highlight overlays. */
export interface OverlayRect {
  readonly top: number
  readonly left: number
  readonly width: number
  readonly height: number
}

interface TextSegment {
  readonly node: Text
  readonly start: number
  readonly end: number
}

interface IndexedText {
  readonly fullText: string
  readonly segments: readonly TextSegment[]
}

const CONTEXT_WINDOW = 32
const MAX_QUOTE_LEN = 240

function collectTextSegments(container: HTMLElement): IndexedText {
  const segments: TextSegment[] = []
  let fullText = ''
  const doc = container.ownerDocument
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (parent !== null && parent.closest('[data-reins-annotation-overlay]') !== null) {
        return NodeFilter.FILTER_REJECT
      }
      return node.nodeValue !== null && node.nodeValue.length > 0
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP
    },
  })
  let current = walker.nextNode()
  while (current !== null) {
    const textNode = current as Text
    const value = textNode.nodeValue ?? ''
    const start = fullText.length
    fullText += value
    segments.push({ node: textNode, start, end: fullText.length })
    current = walker.nextNode()
  }
  return { fullText, segments }
}

function offsetInContainer(indexed: IndexedText, targetNode: Node, targetOffset: number): number | undefined {
  if (targetNode.nodeType === Node.TEXT_NODE) {
    for (const seg of indexed.segments) {
      if (seg.node === targetNode) {
        return seg.start + Math.max(0, Math.min(targetOffset, seg.end - seg.start))
      }
    }
    return undefined
  }
  // Element node boundary: map child index to the start of the first text node at/after that child.
  const child = targetNode.childNodes[targetOffset]
  for (const seg of indexed.segments) {
    if (child !== undefined && (seg.node === child || child.contains(seg.node))) {
      return seg.start
    }
    if (child === undefined && targetNode.contains(seg.node)) {
      continue
    }
  }
  if (child === undefined) {
    let lastEnd: number | undefined
    for (const seg of indexed.segments) {
      if (targetNode.contains(seg.node)) lastEnd = seg.end
    }
    return lastEnd
  }
  return undefined
}

function buildRangeFromOffsets(container: HTMLElement, indexed: IndexedText, start: number, end: number): Range | undefined {
  if (start < 0 || end <= start || end > indexed.fullText.length) return undefined
  let startSeg: TextSegment | undefined
  let endSeg: TextSegment | undefined
  for (const seg of indexed.segments) {
    if (startSeg === undefined && start >= seg.start && start < seg.end) startSeg = seg
    if (end > seg.start && end <= seg.end) {
      endSeg = seg
      break
    }
  }
  if (startSeg === undefined || endSeg === undefined) return undefined
  const range = container.ownerDocument.createRange()
  range.setStart(startSeg.node, start - startSeg.start)
  range.setEnd(endSeg.node, end - endSeg.start)
  return range
}

function findNearestHeading(container: HTMLElement, node: Node): string | undefined {
  const headings = [...container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')]
  let nearest: string | undefined
  for (const heading of headings) {
    if (heading.contains(node)) return heading.textContent.trim() || undefined
    const position = heading.compareDocumentPosition(node)
    if ((position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      const text = heading.textContent.trim()
      if (text) nearest = text
    }
  }
  return nearest
}

function findPdfPageMeta(node: Node): { readonly page: number; readonly totalPages?: number } | undefined {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
  const pageHost = el?.closest<HTMLElement>('[data-pdf-page]')
  if (pageHost === null || pageHost === undefined) return undefined
  const page = Number.parseInt(pageHost.getAttribute('data-pdf-page') ?? '', 10)
  if (!Number.isSafeInteger(page) || page < 1) return undefined
  const previewHost = pageHost.closest<HTMLElement>('[data-pdf-total-pages]')
  const totalAttr = previewHost?.getAttribute('data-pdf-total-pages')
  const totalPages = totalAttr !== null && totalAttr !== undefined ? Number.parseInt(totalAttr, 10) : Number.NaN
  return {
    page,
    ...(Number.isSafeInteger(totalPages) && totalPages >= 1 ? { totalPages } : {}),
  }
}

function findAllIndices(haystack: string, needle: string): number[] {
  if (needle === '') return []
  const indices: number[] = []
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) break
    indices.push(idx)
    from = idx + 1
  }
  return indices
}

function findNormalizedSpan(fullText: string, quote: string): { readonly start: number; readonly end: number } | undefined {
  const target = quote.replace(/\s+/g, ' ').trim()
  if (target === '') return undefined
  const chars: string[] = []
  const map: number[] = []
  let prevSpace = true
  for (let i = 0; i < fullText.length; i += 1) {
    const ch = fullText[i] as string
    if (/\s/.test(ch)) {
      if (!prevSpace) {
        chars.push(' ')
        map.push(i)
        prevSpace = true
      }
    } else {
      chars.push(ch)
      map.push(i)
      prevSpace = false
    }
  }
  const normalized = chars.join('').trimEnd()
  const idx = normalized.indexOf(target)
  if (idx === -1) return undefined
  const start = map[idx]
  const lastNormIdx = idx + target.length - 1
  const end = (map[lastNormIdx] ?? 0) + 1
  return start === undefined || end <= start ? undefined : { start, end }
}

/**
 * Extract a resilient contextual text-selection anchor from a live DOM `Range` inside `container`.
 * Captures `quote`, up to 32-character `prefix`/`suffix`, zero-based `occurrence`, nearest heading `section`,
 * and PDF/Office `page` / `totalPages` when selected inside a PDF text layer.
 * @param container - Preview body element containing the selectable text.
 * @param range - Non-collapsed DOM selection range.
 * @returns Structured text-selection anchor, or `undefined` when outside `container` or empty.
 */
export function extractTextSelectionAnchor(container: HTMLElement, range: Range): TextSelectionAnchor | undefined {
  if (range.collapsed) return undefined
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return undefined
  const rawQuote = range.toString().trim()
  if (rawQuote === '') return undefined
  const quote = rawQuote.length <= MAX_QUOTE_LEN ? rawQuote : rawQuote.slice(0, MAX_QUOTE_LEN)
  const indexed = collectTextSegments(container)
  const startOffset = offsetInContainer(indexed, range.startContainer, range.startOffset)
  const endOffset = offsetInContainer(indexed, range.endContainer, range.endOffset)

  let prefix: string | undefined
  let suffix: string | undefined
  let occurrence: number | undefined
  if (startOffset !== undefined && endOffset !== undefined && endOffset > startOffset) {
    const rawPrefix = indexed.fullText.slice(Math.max(0, startOffset - CONTEXT_WINDOW), startOffset).replace(/\s+/g, ' ').trim()
    const rawSuffix = indexed.fullText.slice(endOffset, Math.min(indexed.fullText.length, endOffset + CONTEXT_WINDOW)).replace(/\s+/g, ' ').trim()
    if (rawPrefix !== '') prefix = rawPrefix.slice(-CONTEXT_WINDOW)
    if (rawSuffix !== '') suffix = rawSuffix.slice(0, CONTEXT_WINDOW)
    const exactQuote = indexed.fullText.slice(startOffset, endOffset).trim()
    const matches = findAllIndices(indexed.fullText, exactQuote)
    const matchPos = matches.findIndex(idx => Math.abs(idx - startOffset) <= 2)
    if (matchPos >= 0) occurrence = matchPos
  }

  const section = findNearestHeading(container, range.startContainer)
  const pdfMeta = findPdfPageMeta(range.startContainer)

  return {
    kind: 'text-selection',
    quote,
    ...(section === undefined ? {} : { section }),
    ...(prefix === undefined ? {} : { prefix }),
    ...(suffix === undefined ? {} : { suffix }),
    ...(occurrence === undefined ? {} : { occurrence }),
    ...(pdfMeta === undefined ? {} : pdfMeta),
  }
}

/**
 * Relocate a previously captured text-selection anchor inside `container` using 4-tier priority matching:
 * 1. Exact `prefix + quote + suffix` context match
 * 2. Same nearest heading `section` match
 * 3. `occurrence`-th exact occurrence
 * 4. First normalized-whitespace fuzzy match
 * @param container - Preview body element to search without modifying DOM nodes.
 * @param anchor - Saved text-selection anchor.
 * @returns Live DOM `Range` when matched, or `undefined` when unanchored.
 */
export function locateTextAnchor(container: HTMLElement, anchor: TextSelectionAnchor): Range | undefined {
  const quote = anchor.quote.trim()
  if (quote === '') return undefined
  const scopeRoot = anchor.page !== undefined
    ? (container.querySelector<HTMLElement>(`[data-pdf-page="${String(anchor.page)}"]`) ?? container)
    : container
  const indexed = collectTextSegments(scopeRoot)
  if (indexed.fullText === '') return undefined

  const candidates = findAllIndices(indexed.fullText, quote)

  if (candidates.length > 0) {
    // Tier 1: prefix + quote + suffix scoring.
    if (anchor.prefix !== undefined || anchor.suffix !== undefined) {
      let bestIdx: number | undefined
      let bestScore = 0
      for (const idx of candidates) {
        let score = 0
        if (anchor.prefix !== undefined) {
          const before = indexed.fullText.slice(Math.max(0, idx - CONTEXT_WINDOW * 2), idx).replace(/\s+/g, ' ').trim()
          if (before.endsWith(anchor.prefix)) score += 2
          else if (anchor.prefix.length >= 6 && before.includes(anchor.prefix.slice(-6))) score += 1
        }
        if (anchor.suffix !== undefined) {
          const after = indexed.fullText.slice(idx + quote.length, idx + quote.length + CONTEXT_WINDOW * 2).replace(/\s+/g, ' ').trim()
          if (after.startsWith(anchor.suffix)) score += 2
          else if (anchor.suffix.length >= 6 && after.includes(anchor.suffix.slice(0, 6))) score += 1
        }
        if (score > bestScore) {
          bestScore = score
          bestIdx = idx
        }
      }
      if (bestIdx !== undefined && bestScore > 0) {
        return buildRangeFromOffsets(scopeRoot, indexed, bestIdx, bestIdx + quote.length)
      }
    }

    // Tier 2: matching section heading.
    if (anchor.section !== undefined) {
      for (const idx of candidates) {
        const range = buildRangeFromOffsets(scopeRoot, indexed, idx, idx + quote.length)
        if (range !== undefined && findNearestHeading(scopeRoot, range.startContainer) === anchor.section) {
          return range
        }
      }
    }

    // Tier 3: exact occurrence index.
    if (anchor.occurrence !== undefined && candidates[anchor.occurrence] !== undefined) {
      const idx = candidates[anchor.occurrence] as number
      return buildRangeFromOffsets(scopeRoot, indexed, idx, idx + quote.length)
    }

    // Tier 3b: first exact match.
    const first = candidates[0] as number
    return buildRangeFromOffsets(scopeRoot, indexed, first, first + quote.length)
  }

  // Tier 4: whitespace-normalized fuzzy match.
  const fuzzy = findNormalizedSpan(indexed.fullText, quote)
  if (fuzzy !== undefined) {
    return buildRangeFromOffsets(scopeRoot, indexed, fuzzy.start, fuzzy.end)
  }
  return undefined
}

/**
 * Measure non-empty viewport client rectangles of a DOM `Range`.
 * @param range - DOM Range to measure.
 * @returns Filtered list of non-degenerate client rectangles.
 */
export function measureClientRects(range: Range): OverlayRect[] {
  const raw = typeof range.getClientRects === 'function' ? [...range.getClientRects()] : []
  const rects: OverlayRect[] = []
  for (const r of raw) {
    if (r.width > 0.5 && r.height > 0.5) {
      rects.push({ top: r.top, left: r.left, width: r.width, height: r.height })
    }
  }
  if (rects.length === 0 && typeof range.getBoundingClientRect === 'function') {
    const box = range.getBoundingClientRect()
    if (box.width > 0 || box.height > 0) {
      rects.push({ top: box.top, left: box.left, width: Math.max(4, box.width), height: Math.max(14, box.height) })
    }
  }
  return rects
}
