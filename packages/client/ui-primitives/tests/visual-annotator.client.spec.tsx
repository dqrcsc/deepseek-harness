// @vitest-environment jsdom
/** WP3.1 visual annotator primitives: normalized geometry, nine-grid areas, undo/reset, and offscreen PNG rendering. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  describeNineGridArea,
  normalizeRectFromPoints,
  renderMarksToCanvas,
  type VisualMark,
} from '../src/client/visual-annotator/geometry.ts'
import { VisualAnnotatorModal, type VisualAnnotatorLabels } from '../src/client/visual-annotator/VisualAnnotatorModal.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const LABELS: VisualAnnotatorLabels = {
  title: 'Annotate screenshot',
  toolRect: 'Box',
  toolArrow: 'Arrow',
  toolMosaic: 'Mosaic',
  undo: 'Undo',
  reset: 'Reset',
  cancel: 'Cancel',
  apply: 'Apply',
  hint: 'Drag to draw',
}

describe('visual-annotator geometry and modal', () => {
  it('normalizes dragged points and maps nine-grid spatial hints accurately in zh and en', () => {
    const rect = normalizeRectFromPoints(0.95, 0.35, 0.55, 0.05)
    expect(rect).toEqual({ x: 0.55, y: 0.05, w: 0.4, h: 0.3 })
    expect(describeNineGridArea(rect, 'zh')).toBe('右上角')
    expect(describeNineGridArea(rect, 'en')).toBe('Top right')
    expect(describeNineGridArea({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, 'zh')).toBe('画面中央')
    expect(describeNineGridArea({ x: 0.02, y: 0.72, w: 0.2, h: 0.2 }, 'en')).toBe('Bottom left')
  })

  it('composites rect, arrow, mosaic, and region-badge marks onto a scaled PNG blob', async () => {
    const source = document.createElement('canvas')
    source.width = 3200
    source.height = 1800

    const drawCalls: string[] = []
    const fakeCtx = {
      drawImage: vi.fn(() => { drawCalls.push('drawImage') }),
      strokeRect: vi.fn(() => { drawCalls.push('strokeRect') }),
      fillRect: vi.fn(() => { drawCalls.push('fillRect') }),
      fillText: vi.fn(() => { drawCalls.push('fillText') }),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(() => { drawCalls.push('stroke') }),
      fill: vi.fn(() => { drawCalls.push('fill') }),
      save: vi.fn(),
      restore: vi.fn(),
      setLineDash: vi.fn(),
      measureText: vi.fn(() => ({ width: 20 })),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4).fill(120),
      })),
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })

    const marks: VisualMark[] = [
      { id: 'm1', kind: 'mosaic', rect: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 } },
      { id: 'm2', kind: 'rect', rect: { x: 0.2, y: 0.2, w: 0.3, h: 0.2 } },
      { id: 'm3', kind: 'arrow', x1: 0.1, y1: 0.8, x2: 0.4, y2: 0.5 },
      { id: 'm4', kind: 'region-badge', rect: { x: 0.5, y: 0.1, w: 0.4, h: 0.3 }, labelIndex: 1 },
    ]
    const output = await renderMarksToCanvas(source, marks, { maxLongEdge: 1600 })
    expect(output.width).toBe(1600)
    expect(output.height).toBe(900)
    expect(output.blob.type).toBe('image/png')
    expect(drawCalls).toContain('drawImage')
    expect(drawCalls).toContain('strokeRect')
    expect(drawCalls).toContain('fillText')
  })

  it('draws a mark in VisualAnnotatorModal, supports undo, and exports an -annotated.png File on apply', async () => {
    const fakeCtx = {
      drawImage: vi.fn(),
      strokeRect: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      setLineDash: vi.fn(),
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
    })
    const onApply = vi.fn()
    const onClose = vi.fn()

    render(
      <VisualAnnotatorModal
        open={true}
        src="blob:mock-screenshot"
        filename="capture.jpg"
        labels={LABELS}
        onClose={onClose}
        onApply={onApply}
      />,
    )

    const stage = document.body.querySelector('[data-visual-annotator-stage]') as HTMLElement
    stage.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
    })
    const svg = document.body.querySelector('[data-visual-annotator-svg]')!
    fireEvent.pointerDown(svg, { button: 0, clientX: 20, clientY: 10 })
    fireEvent.pointerMove(svg, { clientX: 120, clientY: 60 })
    fireEvent.pointerUp(svg, { clientX: 120, clientY: 60 })
    expect(document.body.querySelectorAll('[data-visual-mark]')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(document.body.querySelectorAll('[data-visual-mark]')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Mosaic' }))
    fireEvent.pointerDown(svg, { button: 0, clientX: 40, clientY: 20 })
    fireEvent.pointerMove(svg, { clientX: 140, clientY: 80 })
    fireEvent.pointerUp(svg, { clientX: 140, clientY: 80 })
    expect(document.body.querySelectorAll('[data-visual-mark]')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    await vi.waitFor(() => { expect(onApply).toHaveBeenCalledOnce() })
    const file = onApply.mock.calls[0]![0] as File
    expect(file.name).toBe('capture-annotated.png')
    expect(file.type).toBe('image/png')
    expect(onClose).toHaveBeenCalledOnce()
  })
})
