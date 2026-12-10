// @vitest-environment jsdom
import type { Sheet } from '@fortune-sheet/core'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  columnLetter,
  computeColumnStats,
  extractSheetColumns,
  transformSheetForAnalysis,
} from '../src/client/excel/analytics.ts'
import { HtmlBody, type HtmlBodyProps } from '../src/client/html/HtmlBody.tsx'
import { extractMarkdownHeadings } from '../src/client/markdown/outline.ts'

afterEach(() => { cleanup() })

function makeSalesSheet(): Sheet {
  return {
    name: 'Q4销售',
    celldata: [
      { r: 0, c: 0, v: { v: '区域', m: '区域' } },
      { r: 0, c: 1, v: { v: '销售额', m: '销售额' } },
      { r: 1, c: 0, v: { v: '华东', m: '华东' } },
      { r: 1, c: 1, v: { v: 120, m: '120' } },
      { r: 2, c: 0, v: { v: '华南', m: '华南' } },
      { r: 2, c: 1, v: { v: 300, m: '300' } },
      { r: 3, c: 0, v: { v: '华北', m: '华北' } },
      { r: 3, c: 1, v: { v: 80, m: '80' } },
      { r: 4, c: 0, v: { v: '西北', m: '西北' } },
      { r: 4, c: 1, v: { v: '', m: '' } },
    ],
  }
}

describe('WP4 interactive preview enhancements (Excel / HTML / Markdown)', () => {
  it('computes spreadsheet column descriptors, basic stats, keyword filter, and numeric sort', () => {
    expect(columnLetter(0)).toBe('A')
    expect(columnLetter(25)).toBe('Z')
    expect(columnLetter(26)).toBe('AA')

    const sheet = makeSalesSheet()
    const cols = extractSheetColumns(sheet)
    expect(cols).toEqual([
      { index: 0, letter: 'A', header: '区域' },
      { index: 1, letter: 'B', header: '销售额' },
    ])

    const stats = computeColumnStats(sheet, 1)
    expect(stats.totalRows).toBe(4)
    expect(stats.nonEmptyCount).toBe(3)
    expect(stats.numericCount).toBe(3)
    expect(stats.sum).toBe(500)
    expect(stats.min).toBe(80)
    expect(stats.max).toBe(300)
    expect(stats.mean).toBeCloseTo(166.6667, 3)

    const sortedDesc = transformSheetForAnalysis(sheet, { filterQuery: '', sortColumn: 1, sortDirection: 'desc' })
    const row1Val = sortedDesc.celldata?.find(c => c.r === 1 && c.c === 1)?.v?.v
    const row2Val = sortedDesc.celldata?.find(c => c.r === 2 && c.c === 1)?.v?.v
    expect(row1Val).toBe(300)
    expect(row2Val).toBe(120)

    const filtered = transformSheetForAnalysis(sheet, { filterQuery: '华东', sortColumn: null, sortDirection: 'asc' })
    expect(filtered.celldata?.filter(c => c.r > 0 && c.c === 0).map(c => c.v?.v)).toEqual(['华东'])
  })

  it('switches HTML preview viewport presets and launches new-tab presentation', () => {
    const htmlBytes = new TextEncoder().encode('<html><body><h1>Report</h1></body></html>')
    const interactiveStore = createSnapshotStore(false)
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-html')
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const controller = new AbortController()
    const t: HtmlBodyProps['t'] = key => key

    const htmlProps = {
      content: { kind: 'bytes', data: htmlBytes },
      resourceAddress: 'dsh-resource://file/session/s1/%2Freport.html',
      wrap: false,
      sessionId: 's1' as SessionId,
      readRelated: vi.fn(),
      useTabInfo: () => ({ tab: { id: 't1', signal: controller.signal } }),
      useInteractivePreview: (sel: (v: boolean) => boolean) => sel(interactiveStore.getSnapshot()),
      useResource: () => ({ value: undefined }),
      addResource: vi.fn(),
      setResources: vi.fn(),
      t,
    } as HtmlBodyProps

    render(<HtmlBody {...htmlProps} />)

    const iframe = document.querySelector('iframe[data-html-preview]') as HTMLIFrameElement
    expect(iframe.dataset.htmlViewport).toBe('desktop')

    fireEvent.click(screen.getByRole('button', { name: 'viewport.tablet' }))
    expect((document.querySelector('iframe[data-html-preview]') as HTMLIFrameElement).dataset.htmlViewport).toBe('tablet')

    fireEvent.click(screen.getByRole('button', { name: 'viewport.mobile' }))
    expect((document.querySelector('iframe[data-html-preview]') as HTMLIFrameElement).dataset.htmlViewport).toBe('mobile')

    fireEvent.click(screen.getByRole('button', { name: 'openNewTab' }))
    expect(openSpy).toHaveBeenCalledWith('blob:mock-html', '_blank', 'noopener,noreferrer')

    openSpy.mockRestore()
    createUrlSpy.mockRestore()
    revokeSpy.mockRestore()
  })

  it('extracts Markdown TOC headings while skipping fenced code blocks and cleaning inline formatting', () => {
    const md = [
      '# Q4 商业分析报告',
      '',
      '## 1. [核心结论](https://example.com)',
      '```python',
      '# 这是代码注释不是标题',
      '## 也不是标题',
      '```',
      '### 1.1 `华东区` **同比**增长',
      '#### 细节说明 ###',
    ].join('\n')

    expect(extractMarkdownHeadings(md)).toEqual([
      { index: 0, level: 1, text: 'Q4 商业分析报告' },
      { index: 1, level: 2, text: '1. 核心结论' },
      { index: 2, level: 3, text: '1.1 华东区 同比增长' },
      { index: 3, level: 4, text: '细节说明' },
    ])
  })
})
