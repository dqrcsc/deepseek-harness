/**
 * Same-page offscreen annotated PNG composition for visual region annotations on PPT/PDF slides and images.
 * Merges multiple numbered boxes on the same page into one bounded PNG (max 1600px long edge).
 */
import {
  renderMarksToCanvas,
  type NormalizedRect,
  type VisualMark,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { renderPdfPage, type PdfDocument } from '../pdf/document.ts'

/** Minimal region annotation descriptor needed to draw numbered boxes onto a page or image snapshot. */
export interface RegionAnnotationBadge {
  readonly id: string
  readonly rect: NormalizedRect
  readonly labelIndex: number
  readonly status: 'draft' | 'sent' | 'resolved'
}

/** Composed annotated PNG ready to be stored in the session's ephemeral memory snapshot pool. */
export interface ComposedRegionSnapshot {
  readonly blob: Blob
  readonly filename: string
  readonly annotationIds: readonly string[]
  readonly width: number
  readonly height: number
}

/**
 * Composite all active (`draft`) region boxes on one rendered canvas or image into a single annotated PNG.
 * @param params.source - Rendered `<canvas>` or loaded `<img>` carrying base pixels.
 * @param params.items - Region boxes belonging to this page or image.
 * @param params.filename - Output PNG filename attached when sending to a multimodal model.
 * @param params.maxLongEdge - Maximum long-edge pixels (default `1600`).
 * @returns Composed PNG snapshot, or `undefined` when no `draft` regions exist.
 */
export async function composeRegionPageSnapshot(params: {
  readonly source: HTMLCanvasElement | HTMLImageElement
  readonly items: readonly RegionAnnotationBadge[]
  readonly filename: string
  readonly maxLongEdge?: number
}): Promise<ComposedRegionSnapshot | undefined> {
  const drafts = params.items.filter(item => item.status === 'draft')
  if (drafts.length === 0) return undefined
  const marks: VisualMark[] = drafts.map((item, idx) => ({
    id: item.id,
    kind: 'region-badge',
    rect: item.rect,
    labelIndex: item.labelIndex > 0 ? item.labelIndex : idx + 1,
    dashed: false,
  }))
  const rendered = await renderMarksToCanvas(params.source, marks, {
    ...(params.maxLongEdge === undefined ? {} : { maxLongEdge: params.maxLongEdge }),
  })
  return {
    blob: rendered.blob,
    filename: params.filename,
    annotationIds: drafts.map(item => item.id),
    width: rendered.width,
    height: rendered.height,
  }
}

/**
 * Composite all `draft` regions on one PDF page, offscreen-rendering the page via `renderPdfPage`
 * if its canvas has scrolled out of view and has not been painted yet.
 * @param params.document - Loaded PDF.js document proxy.
 * @param params.pageNumber - 1-based page number to compose.
 * @param params.renderedCanvas - Live DOM canvas when currently painted, otherwise `null`.
 * @param params.items - Region boxes on this page.
 * @param params.filename - Output PNG filename.
 * @param params.signal - Abort signal cancelling offscreen fallback rendering.
 * @returns Composed PNG snapshot, or `undefined` when no `draft` regions exist.
 */
export async function composePdfPageSnapshot(params: {
  readonly document: PdfDocument
  readonly pageNumber: number
  readonly renderedCanvas: HTMLCanvasElement | null
  readonly items: readonly RegionAnnotationBadge[]
  readonly filename: string
  readonly signal: AbortSignal
}): Promise<ComposedRegionSnapshot | undefined> {
  const drafts = params.items.filter(item => item.status === 'draft')
  if (drafts.length === 0) return undefined

  if (params.renderedCanvas !== null && params.renderedCanvas.width > 0 && params.renderedCanvas.height > 0) {
    return composeRegionPageSnapshot({
      source: params.renderedCanvas,
      items: drafts,
      filename: params.filename,
    })
  }

  const offscreen = document.createElement('canvas')
  try {
    await renderPdfPage(params.document, params.pageNumber, offscreen, params.signal, 1.5)
    return await composeRegionPageSnapshot({
      source: offscreen,
      items: drafts,
      filename: params.filename,
    })
  } finally {
    offscreen.width = 0
    offscreen.height = 0
  }
}
