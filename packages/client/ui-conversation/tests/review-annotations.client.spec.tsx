// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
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

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const SID = SessionId('sess-ann-wp1')

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
  }
}

describe('ReviewAnnotationsService & ReviewAnnotationsDock (v1.2 + v1.4 WP4)', () => {
  it('stores, updates, persists, and formats all anchor types including region across multiple files', () => {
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
      targetPath: '/work/slides.pptx',
      targetLabel: 'slides.pptx',
      targetKind: 'office',
      anchor: {
        kind: 'region',
        page: 4,
        totalPages: 12,
        rect: { x: 0.52, y: 0.1, w: 0.42, h: 0.25 },
        areaHint: '右上角',
        labelIndex: 1,
      },
      comment: '放大柱状图图例字号',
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

    expect(service.list(SID)).toHaveLength(6)
    expect(service.update(SID, a1.id, '把第 3 页改成双轴折线图')).toBe(true)

    // Ephemeral PNG snapshot stays purely in memory and never touches sessionStorage.
    service.putSnapshot({
      sessionId: SID,
      key: '/work/slides.pptx#page-4',
      targetPath: '/work/slides.pptx',
      page: 4,
      annotationIds: [service.list(SID)[1]!.id],
      blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
      filename: 'slides-p4-annotated.png',
    })
    const serialized = storage.getItem(`reins.review-annotations.v1.${SID}`) ?? ''
    expect(serialized).not.toContain('slides-p4-annotated.png')
    expect(service.listSnapshots(SID)).toHaveLength(1)

    // Reloading from sessionStorage preserves all entries and defaults status cleanly.
    const reloaded = createReviewAnnotationsService(storage)
    expect(reloaded.list(SID)).toHaveLength(6)
    expect(reloaded.list(SID)[0]?.comment).toBe('把第 3 页改成双轴折线图')
    expect(reloaded.list(SID)[0]?.status).toBe('draft')

    expect(formatReviewAnchor({ kind: 'page', page: 3, totalPages: 12 }, 'zh')).toBe('第 3/12 页')
    expect(formatReviewAnchor({ kind: 'sheet', sheet: 'Q4汇总', range: 'B2:D10' }, 'zh')).toBe('Q4汇总!B2:D10')
    expect(formatReviewAnchor({ kind: 'diff-line', side: 'new', line: 42 }, 'en')).toBe('L42 (new)')
    expect(formatReviewAnchor({
      kind: 'region',
      page: 4,
      rect: { x: 0.52, y: 0.1, w: 0.42, h: 0.25 },
      areaHint: '右上角',
      labelIndex: 1,
    }, 'zh')).toBe('第 4 页 #1 [右上角 · 52%-94%, 10%-35%]')

    const prompt = formatReviewAnnotationsPrompt(reloaded.list(SID), 'zh')
    expect(prompt).toContain('### slides.pptx (`/work/slides.pptx`)')
    expect(prompt).toContain('**[第 3/12 页]** 把第 3 页改成双轴折线图')
    expect(prompt).toContain('**[第 4/12 页 #1 [右上角 · 52%-94%, 10%-35%]]** 放大柱状图图例字号')
    expect(prompt).toContain('**[Q4汇总!B2:D10]** 核对华东区毛利率公式')
    expect(prompt).toContain('### Q4 方案')
    expect(prompt).toContain('**[L42 (新) `return total / count`]** count 为 0 时需要兜底')
    expect(prompt).toContain('**[顶部 KPI 卡片]** 字体再放大 2px 方便投屏')

    const merged = composeDraftWithAnnotations('先看这里：', reloaded.list(SID), 'zh')
    expect(merged.startsWith('先看这里：\n\n')).toBe(true)

    const clearedPlan = reloaded.clear(SID, item => item.targetKind === 'plan')
    expect(clearedPlan).toHaveLength(1)
    expect(reloaded.list(SID)).toHaveLength(5)
  })

  it('hydrates legacy v1.2 sessionStorage items without status as draft and supports draft -> sent -> resolved / reopen lifecycle', () => {
    const storage = makeMemoryStorage()
    storage.setItem(`reins.review-annotations.v1.${SID}`, JSON.stringify([{
      id: 'legacy-1',
      sessionId: SID,
      targetPath: '/work/memo.md',
      targetLabel: 'memo.md',
      targetKind: 'markdown',
      anchor: { kind: 'text-selection', quote: 'Old quote' },
      comment: 'Refine wording',
      createdAt: 1000,
    }]))

    const service = createReviewAnnotationsService(storage)
    expect(service.list(SID)[0]?.status).toBe('draft')

    const sent = service.markSent(SID, ['legacy-1'])
    expect(sent).toHaveLength(1)
    expect(sent[0]?.status).toBe('sent')
    expect(sent[0]?.sentRound).toBe(1)

    const reopened = service.reopenAsDraft(SID, 'legacy-1', 'Still too verbose, shorten by half')
    expect(reopened).toBeDefined()
    expect(reopened?.status).toBe('draft')
    expect(reopened?.comment).toBe('Still too verbose, shorten by half')
    expect(service.list(SID).find(i => i.id === 'legacy-1')?.status).toBe('resolved')

    const round2 = service.markSent(SID, [reopened!.id])
    expect(round2[0]?.sentRound).toBe(2)
    expect(service.resolveAllSent(SID)).toBe(1)
    expect(service.list(SID).every(i => i.status === 'resolved')).toBe(true)
  })

  it('renders ReviewAnnotationsDock with attach-images toggle, vision downgrade notice, and pending-review follow-up loop', () => {
    const service = createReviewAnnotationsService(makeMemoryStorage())
    const regionItem = service.add(SID, {
      targetPath: '/work/deck.pptx',
      targetLabel: 'deck.pptx',
      targetKind: 'office',
      anchor: {
        kind: 'region',
        page: 2,
        rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 },
        areaHint: 'Top left',
        labelIndex: 1,
      },
      comment: 'Fix overlapping subtitle',
    })
    const sendAnnotations = vi.fn((items: readonly ReviewAnnotationItem[]) => {
      service.markSent(SID, items.map(i => i.id))
    })
    const focusAnnotation = vi.fn()
    const store = service.storeFor(SID)
    const t: ReviewAnnotationsDockProps['t'] = (key, params) => `${key}${params ? JSON.stringify(params) : ''}`

    function DockHarness({ vision }: { readonly vision: boolean }) {
      const useAnnotations: ReviewAnnotationsDockProps['useAnnotations'] = selector =>
        selector(useSyncExternalStore(l => store.subscribe(l), () => store.getSnapshot()))
      const props: ReviewAnnotationsDockProps = {
        sessionId: SID,
        useAnnotations,
        useModelSupportsImages: ((sel: (v: boolean) => unknown) => sel(vision)) as never,
        updateAnnotation: (id: string, text: string) => { service.update(SID, id, text) },
        removeAnnotation: (id: string) => { service.remove(SID, id) },
        clearAnnotations: () => { service.clear(SID, item => item.status === 'draft') },
        resolveAnnotation: (id: string) => { service.resolve(SID, id) },
        resolveAllSent: () => { service.resolveAllSent(SID) },
        reopenAnnotation: (id: string, text?: string) => { service.reopenAsDraft(SID, id, text) },
        focusAnnotation,
        sendAnnotations,
        t,
      } as never
      return <ReviewAnnotationsDock {...props} />
    }

    // Non-vision model displays subtle fallback notice and sends with attachImages: false.
    const view = render(<DockHarness vision={false} />)
    expect(view.container.querySelector('[data-annotations-vision-fallback]')).not.toBeNull()
    const checkbox = view.container.querySelector('[data-attach-images-toggle]') as HTMLInputElement
    expect(checkbox.disabled).toBe(true)

    // Vision model enables toggle and submits with attachImages: true -> transitions to pending-review strip.
    view.rerender(<DockHarness vision={true} />)
    expect(view.container.querySelector('[data-annotations-vision-fallback]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'annotations.sendAll' }))
    expect(sendAnnotations).toHaveBeenCalledWith(
      [expect.objectContaining({ id: regionItem.id })],
      true,
      { attachImages: true },
    )

    // Pending review strip appears after send; expanding allows locate, follow-up reopen, and resolve.
    const pendingStrip = view.container.querySelector('[data-review-pending-strip]')!
    expect(pendingStrip).not.toBeNull()
    fireEvent.click(pendingStrip.querySelector('button')!)
    const locateBtn = view.container.querySelector('[data-review-pending-list] button')!
    fireEvent.click(locateBtn)
    expect(focusAnnotation).toHaveBeenCalledWith(regionItem.id)

    fireEvent.click(screen.getByRole('button', { name: 'annotations.followUp' }))
    const followInput = screen.getByLabelText('annotations.followUp')
    fireEvent.change(followInput, { target: { value: 'Also align icon with title' } })
    fireEvent.keyDown(followInput, { key: 'Enter' })

    expect(service.list(SID).filter(i => i.status === 'draft')).toHaveLength(1)
    expect(service.list(SID).find(i => i.status === 'draft')?.comment).toBe('Also align icon with title')
  })
})
