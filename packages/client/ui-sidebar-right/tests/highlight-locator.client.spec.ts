// @vitest-environment jsdom
/** WP2 pure DOM locator tests: duplicate-word context disambiguation, heading fallback, fuzzy match, and PDF metadata. */
import { describe, expect, it } from 'vitest'
import { extractTextSelectionAnchor, locateTextAnchor } from '../src/client/annotations/highlight-locator.ts'

describe('highlight-locator', () => {
  it('captures prefix, suffix, occurrence, and nearest heading and disambiguates duplicate phrases', () => {
    const host = document.createElement('div')
    host.innerHTML = `
      <h2>Background</h2>
      <p>Alpha baseline metric growth rate stays flat in Q1.</p>
      <h2>Forecast</h2>
      <p>Beta target metric growth rate climbs sharply in Q4.</p>
    `
    document.body.appendChild(host)
    try {
      const paragraphs = host.querySelectorAll('p')
      const secondText = paragraphs[1]!.firstChild as Text
      const start = secondText.data.indexOf('growth rate')
      const range = document.createRange()
      range.setStart(secondText, start)
      range.setEnd(secondText, start + 'growth rate'.length)

      const anchor = extractTextSelectionAnchor(host, range)
      expect(anchor).toBeDefined()
      expect(anchor?.quote).toBe('growth rate')
      expect(anchor?.section).toBe('Forecast')
      expect(anchor?.occurrence).toBe(1)
      expect(anchor?.prefix).toContain('Beta target metric')
      expect(anchor?.suffix).toContain('climbs sharply')

      // Even after prepending another paragraph with the same phrase, prefix+suffix locates the exact second instance.
      const prepended = document.createElement('p')
      prepended.textContent = 'Gamma intro growth rate note.'
      host.prepend(prepended)

      const relocated = locateTextAnchor(host, anchor!)
      expect(relocated).toBeDefined()
      expect(relocated?.toString()).toBe('growth rate')
      expect(relocated?.startContainer).toBe(secondText)
    } finally {
      host.remove()
    }
  })

  it('falls back to normalized-whitespace fuzzy match after minor reformatting and returns undefined when deleted', () => {
    const host = document.createElement('div')
    host.innerHTML = '<p>Revenue   reached\n  120M this quarter.</p>'
    document.body.appendChild(host)
    try {
      const matched = locateTextAnchor(host, {
        kind: 'text-selection',
        quote: 'Revenue reached 120M',
      })
      expect(matched).toBeDefined()
      expect(matched?.toString().replace(/\s+/g, ' ')).toBe('Revenue reached 120M')

      const missing = locateTextAnchor(host, {
        kind: 'text-selection',
        quote: 'Completely removed sentence',
      })
      expect(missing).toBeUndefined()
    } finally {
      host.remove()
    }
  })

  it('captures PDF page and totalPages when selecting inside a [data-pdf-page] text layer', () => {
    const host = document.createElement('div')
    host.setAttribute('data-pdf-total-pages', '12')
    host.innerHTML = '<div data-pdf-page="4"><div data-pdf-text=""><span>Slide 4 Key KPI Summary</span></div></div>'
    document.body.appendChild(host)
    try {
      const spanText = host.querySelector('span')!.firstChild as Text
      const range = document.createRange()
      range.setStart(spanText, 8)
      range.setEnd(spanText, 19)
      const anchor = extractTextSelectionAnchor(host, range)
      expect(anchor).toMatchObject({
        kind: 'text-selection',
        quote: 'Key KPI Sum',
        page: 4,
        totalPages: 12,
      })
    } finally {
      host.remove()
    }
  })
})
