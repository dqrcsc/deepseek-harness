// @vitest-environment jsdom
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  composeDraftWithAnnotations,
  createReviewAnnotationsService,
  formatReviewAnchor,
  formatReviewAnnotationsPrompt,
  type ReviewAnnotationItem,
} from '../src/client/annotations/store.ts'
import {
  ReviewAnnotationsDock,
  type ReviewAnnotationsDockProps,
} from '../src/client/annotations/ReviewAnnotationsDock.tsx'

afterEach(() => { cleanup() })

const SID = SessionId('sess-ann-wp1')

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
  }
}

describe('WP1 ReviewAnnotationsService & ReviewAnnotationsDock', () => {
  it('stores, updates, persists, and formats all five anchor types across multiple files', () => {
    const storage = makeMemoryStorage()
    const service = createReviewAnnotationsService(storage)

    const a1 = service.add(SID, {
      targetPath: '/work/slides.pptx',
      targetLabel: 'slides.pptx',
      targetKind: 'office',
      anchor: { kind: 'page', page: 3, totalPages: 12 },
      comment: '把第 3 页图表改成折线图',
    })
    service.add(SID, {
      targetPath: '/work/sales.xlsx',
      targetLabel: 'sales.xlsx',
      targetKind: 'excel',
      anchor: { kind: 'sheet', sheet: 'Q4汇总', range: 'B2:D10' },
      comment: '核对华东区毛利率公式',
    })
    service.add(SID, {
      targetPath: '/work/plan.md',
      targetLabel: 'Q4 方案',
      targetKind: 'plan',
      anchor: { kind: 'text-selection', quote: '阶段二直接切换全量流量', section: '上线节奏' },
      comment: '建议改为先灰度 10%',
    })
    service.add(SID, {
      targetPath: 'src/report.ts',
      targetLabel: 'src/report.ts',
      targetKind: 'diff',
      anchor: { kind: 'diff-line', side: 'new', line: 42, snippet: 'return total / count' },
      comment: 'count 为 0 时需要兜底',
    })
    service.add(SID, {
      targetPath: '/work/dashboard.html',
      targetLabel: 'dashboard.html',
      targetKind: 'html',
      anchor: { kind: 'document', area: '顶部 KPI 卡片' },
      comment: '字体再放大 2px 方便投屏',
    })

    expect(service.list(SID)).toHaveLength(5)
    expect(service.update(SID, a1.id, '把第 3 页改成双轴折线图')).toBe(true)

    // Reloading from sessionStorage preserves all entries.
    const reloaded = createReviewAnnotationsService(storage)
    expect(reloaded.list(SID)).toHaveLength(5)
    expect(reloaded.list(SID)[0]?.comment).toBe('把第 3 页改成双轴折线图')

    expect(formatReviewAnchor({ kind: 'page', page: 3, totalPages: 12 }, 'zh')).toBe('第 3/12 页')
    expect(formatReviewAnchor({ kind: 'sheet', sheet: 'Q4汇总', range: 'B2:D10' }, 'zh')).toBe('Q4汇总!B2:D10')
    expect(formatReviewAnchor({ kind: 'diff-line', side: 'new', line: 42 }, 'en')).toBe('L42 (new)')

    const prompt = formatReviewAnnotationsPrompt(reloaded.list(SID), 'zh')
    expect(prompt).toContain('### slides.pptx (`/work/slides.pptx`)')
    expect(prompt).toContain('**[第 3/12 页]** 把第 3 页改成双轴折线图')
    expect(prompt).toContain('**[Q4汇总!B2:D10]** 核对华东区毛利率公式')
    expect(prompt).toContain('### Q4 方案')
    expect(prompt).toContain('**[L42 (新) `return total / count`]** count 为 0 时需要兜底')
    expect(prompt).toContain('**[顶部 KPI 卡片]** 字体再放大 2px 方便投屏')

    const merged = composeDraftWithAnnotations('先看这里：', reloaded.list(SID), 'zh')
    expect(merged.startsWith('先看这里：\n\n')).toBe(true)

    const clearedPlan = reloaded.clear(SID, item => item.targetKind === 'plan')
    expect(clearedPlan).toHaveLength(1)
    expect(reloaded.list(SID)).toHaveLength(4)
  })

  it('renders ReviewAnnotationsDock and dispatches insert / send actions', () => {
    const service = createReviewAnnotationsService(makeMemoryStorage())
    service.add(SID, {
      targetPath: '/work/report.html',
      targetLabel: 'report.html',
      targetKind: 'html',
      anchor: { kind: 'document', area: '结论区' },
      comment: '补充同比增幅说明',
    })
    const sendAnnotations = vi.fn()
    const removeAnnotation = vi.fn((id: string) => { service.remove(SID, id) })
    const store = service.storeFor(SID)
    const useAnnotations: ReviewAnnotationsDockProps['useAnnotations'] = selector => selector(store.getSnapshot())
    const t: ReviewAnnotationsDockProps['t'] = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`

    const props: ReviewAnnotationsDockProps = {
      sessionId: SID,
      useAnnotations,
      updateAnnotation: (id: string, text: string) => { service.update(SID, id, text) },
      removeAnnotation,
      clearAnnotations: () => { service.clear(SID) },
      sendAnnotations,
      t,
    } as never
    render(<ReviewAnnotationsDock {...props} />)

    expect(screen.getByText(/annotations\.dockSummary/)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'annotations.sendAll' }))
    expect(sendAnnotations).toHaveBeenCalledTimes(1)
    const call = sendAnnotations.mock.calls[0] as [readonly ReviewAnnotationItem[], boolean]
    expect(call[0]).toHaveLength(1)
    expect(call[1]).toBe(true)
  })
})
