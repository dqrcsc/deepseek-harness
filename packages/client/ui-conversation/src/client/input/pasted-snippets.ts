/**
 * Long-text paste folding helpers for the composer: keeps large pasted SQL, CSV,
 * logs, or meeting transcripts compact as editable chips and expands them back
 * into plain text on submit.
 */

/** Minimum newline count that collapses a pasted plain-text block into a chip. */
export const LONG_PASTE_LINE_THRESHOLD = 12

/** Minimum character count that collapses a pasted plain-text block into a chip. */
export const LONG_PASTE_CHAR_THRESHOLD = 1_200

/** One collapsed long plain-text paste attached to the active composer draft. */
export interface PastedTextSnippet {
  readonly id: string
  readonly text: string
  readonly lines: number
  readonly bytes: number
  readonly preview: string
}

/**
 * Decide whether a pasted plain-text payload should fold into a compact chip.
 * @param text - plain text read from the clipboard.
 * @returns true when the text crosses the line or character folding threshold.
 */
export function shouldCollapsePastedText(text: string): boolean {
  if (text.trim() === '') return false
  if (text.length >= LONG_PASTE_CHAR_THRESHOLD) return true
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1
      if (lines >= LONG_PASTE_LINE_THRESHOLD) return true
    }
  }
  return false
}

/**
 * Summarize a pasted plain-text block for chip display.
 * @param text - pasted plain text.
 * @param id - stable snippet identity.
 * @returns normalized snippet metadata.
 */
export function createPastedTextSnippet(text: string, id: string): PastedTextSnippet {
  const normalized = text.replace(/\r\n?/gu, '\n')
  const lines = normalized === '' ? 0 : normalized.split('\n').length
  const bytes = new TextEncoder().encode(normalized).byteLength
  const firstNonEmpty = normalized.split('\n').map(line => line.trim()).find(line => line.length > 0) ?? ''
  const preview = firstNonEmpty.length > 48 ? `${firstNonEmpty.slice(0, 48)}…` : firstNonEmpty
  return { id, text: normalized, lines, bytes, preview }
}

/**
 * Format a byte length into a concise human-readable label (`840 B` or `2.4 KB`).
 * @param bytes - UTF-8 byte count.
 * @returns compact size label.
 */
export function formatSnippetBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * Join collapsed pasted snippets with the user's typed draft text in paste order.
 * @param snippets - ordered pasted snippets.
 * @param draft - current inline composer draft text.
 * @returns merged plain-text prompt ready for submission.
 */
export function composePastedSnippetsText(snippets: readonly PastedTextSnippet[], draft: string): string {
  const parts = snippets.map(item => item.text).filter(text => text.trim().length > 0)
  if (draft.trim().length > 0) parts.push(draft)
  return parts.join('\n\n')
}
