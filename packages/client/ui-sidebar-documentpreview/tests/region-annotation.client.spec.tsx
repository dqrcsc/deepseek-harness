// @vitest-environment jsdom
/** WP3.2 visual region annotations: box dragging, same-page multi-box merged snapshot, and HTML viewport fallback. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RegionOverlay } from '../src/client/annotations/RegionOverlay.tsx'
import { composeRegionPageSnapshot } from '../src/client/annotations/snapshot-composer.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SESSION_ID = brandString<SessionId>('sess-region')

describe('WP3.2 RegionOverlay and snapshot-composer', () => {
  it('merges multiple draft region boxes on the same page into one numbered PNG snapshot', async () => {
    const source = document.createElement('canvas')
    source.width = 1600
    source.height = 900
    const labelsDrawn: string[] = []
    const fakeCtx = {
      drawImage: vi.fn(),
      strokeRect: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn((text: string) => { labelsDrawn.push(text) }),
      save: vi.fn(),
      restore: vi.fn(),
      setLineDash: vi.fn(),
      measureText: vi.fn(() => ({ width: 24 })),
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })

    const composed = await composeRegionPageSnapshot({
      source,
      filename: 'deck.pptx-p4-annotated.png',
      items: [
        { id: 'a1', rect: { x: 0.5, y: 0.1, w: 0.4, h: 0.3 }, labelIndex: 1, status: 'draft' },
        { id: 'a2', rect: { x: 0.1, y: 0.6, w: 0.3, h: 0.25 }, labelIndex: 2, status: 'draft' },
        { id: 'a3', rect: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }, labelIndex: 3, status: 'sent' },
      ],
    })
    expect(composed).toBeDefined()
    expect(composed?.annotationIds).toEqual(['a1', 'a2'])
    expect(labelsDrawn).toEqual(['#1', '#2'])
    expect(composed?.blob.type).toBe('image/png')
  })

  it('draws a normalized region box, emits direct reins:add-annotation with nine-grid hint, and publishes merged snapshot', async () => {
    const fakeCanvas = document.createElement('canvas')
    fakeCanvas.width = 800
    fakeCanvas.height = 600
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      strokeRect: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      setLineDash: vi.fn(),
      measureText: vi.fn(() => ({ width: 18 })),
    } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })

    const addEvents: unknown[] = []
    const snapEvents: unknown[] = []
    const onAdd = (e: Event): void => { addEvents.push((e as CustomEvent).detail) }
    const onSnap = (e: Event): void => { snapEvents.push((e as CustomEvent).detail) }
    window.addEventListener('reins:add-annotation', onAdd)
    window.addEventListener('reins:review-snapshot-put', onSnap)

    try {
      const view = render(
        <RegionOverlay
          sessionId={SESSION_ID}
          targetPath="/ws/deck.pptx"
          targetLabel="deck.pptx"
          targetKind="office"
          resourceAddress="dsh-resource://file/session/sess-region/deck.pptx"
          page={4}
          totalPages={12}
          active={true}
          getSnapshotSource={() => fakeCanvas}
          labels={{ placeholder: 'Region note', save: 'Save', cancel: 'Cancel' }}
        />,
      )
      const overlay = view.container.querySelector('[data-region-overlay="office"]') as HTMLElement
      overlay.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
      })

      fireEvent.pointerDown(overlay, { button: 0, clientX: 120, clientY: 10 })
      fireEvent.pointerMove(overlay, { clientX: 190, clientY: 40 })
      fireEvent.pointerUp(overlay, { clientX: 190, clientY: 40 })

      const textarea = view.container.querySelector('[data-region-composer] textarea')!
      fireEvent.change(textarea, { target: { value: 'Enlarge KPI chart legend' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))

      expect(addEvents).toHaveLength(1)
      expect(addEvents[0]).toMatchObject({
        sessionId: SESSION_ID,
        targetPath: '/ws/deck.pptx',
        targetKind: 'office',
        comment: 'Enlarge KPI chart legend',
        anchor: {
          kind: 'region',
          page: 4,
          totalPages: 12,
          rect: { x: 0.6, y: 0.1, w: 0.35, h: 0.3 },
          labelIndex: 1,
        },
      })

      // Simulate AnnotationBar syncing the newly saved region back to RegionOverlay -> renders #1 box and publishes merged PNG.
      act(() => {
        window.dispatchEvent(new CustomEvent('reins:review-annotations-sync', {
          detail: {
            sessionId: SESSION_ID,
            targetPath: '/ws/deck.pptx',
            items: [{
              id: 'ann-r1',
              status: 'draft',
              targetPath: '/ws/deck.pptx',
              anchor: { kind: 'region', page: 4, rect: { x: 0.6, y: 0.1, w: 0.35, h: 0.3 }, labelIndex: 1 },
            }],
          },
        }))
      })

      expect(view.container.querySelector('[data-region-box="ann-r1"]')).not.toBeNull()
      await vi.waitFor(() => { expect(snapEvents).toHaveLength(1) })
      expect(snapEvents[0]).toMatchObject({
        sessionId: SESSION_ID,
        key: '/ws/deck.pptx#page-4',
        page: 4,
        annotationIds: ['ann-r1'],
      })
    } finally {
      window.removeEventListener('reins:add-annotation', onAdd)
      window.removeEventListener('reins:review-snapshot-put', onSnap)
    }
  })

  it('omits image snapshots for HTML overlays while attaching viewport preset metadata', () => {
    const addEvents: unknown[] = []
    const snapEvents: unknown[] = []
    const onAdd = (e: Event): void => { addEvents.push((e as CustomEvent).detail) }
    const onSnap = (e: Event): void => { snapEvents.push((e as CustomEvent).detail) }
    window.addEventListener('reins:add-annotation', onAdd)
    window.addEventListener('reins:review-snapshot-put', onSnap)

    try {
      const view = render(
        <RegionOverlay
          sessionId={SESSION_ID}
          targetPath="/ws/report.html"
          targetLabel="report.html"
          targetKind="html"
          resourceAddress="dsh-resource://file/session/sess-region/report.html"
          viewport="mobile"
          active={true}
          labels={{ placeholder: 'HTML note', save: 'Save', cancel: 'Cancel' }}
        />,
      )
      const overlay = view.container.querySelector('[data-region-overlay="html"]') as HTMLElement
      overlay.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}),
      })
      fireEvent.pointerDown(overlay, { button: 0, clientX: 10, clientY: 140 })
      fireEvent.pointerMove(overlay, { clientX: 90, clientY: 190 })
      fireEvent.pointerUp(overlay, { clientX: 90, clientY: 190 })
      const textarea = view.container.querySelector('[data-region-composer] textarea')!
      fireEvent.change(textarea, { target: { value: 'Fix mobile card overflow' } })
      fireEvent.keyDown(textarea, { key: 'Enter' })

      expect(addEvents[0]).toMatchObject({
        targetKind: 'html',
        anchor: { kind: 'region', viewport: 'mobile' },
      })
      expect(snapEvents).toHaveLength(0)
    } finally {
      window.removeEventListener('reins:add-annotation', onAdd)
      window.removeEventListener('reins:review-snapshot-put', onSnap)
    }
  })
})
