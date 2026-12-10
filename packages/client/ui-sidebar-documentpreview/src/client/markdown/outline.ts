/**
 * Pure Markdown heading outline extractor skipping fenced code blocks and
 * normalizing inline Markdown formatting for clean TOC navigation.
 */

/** One extracted ATX heading (`#` through `####`) with its document order index. */
export interface MarkdownHeading {
  readonly index: number
  readonly level: 1 | 2 | 3 | 4
  readonly text: string
}

function cleanHeadingText(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/u, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/[*_~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Extract level 1–4 ATX headings from Markdown text while ignoring headings inside fenced code blocks.
 * @param markdown - Markdown body text (with optional frontmatter already stripped).
 * @returns ordered heading list for TOC navigation.
 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = []
  const lines = markdown.split(/\r?\n/u)
  let inFence: { readonly marker: string; readonly length: number } | null = null

  for (const rawLine of lines) {
    const trimmed = rawLine.trimStart()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/u)
    if (fenceMatch !== null) {
      const token = fenceMatch[1]
      if (token !== undefined) {
        const marker = token[0] ?? '`'
        if (inFence === null) {
          inFence = { marker, length: token.length }
        } else if (inFence.marker === marker && token.length >= inFence.length) {
          inFence = null
        }
        continue
      }
    }
    if (inFence !== null) continue

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/u)
    if (headingMatch === null) continue
    const hashes = headingMatch[1]
    const body = headingMatch[2]
    if (hashes === undefined || body === undefined) continue
    const text = cleanHeadingText(body)
    if (text === '') continue
    headings.push({
      index: headings.length,
      level: hashes.length as 1 | 2 | 3 | 4,
      text,
    })
  }
  return headings
}
