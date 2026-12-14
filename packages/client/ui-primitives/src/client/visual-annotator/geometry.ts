/**
 * Pure normalized geometry primitives, nine-grid spatial descriptions, and offscreen canvas mark rendering
 * shared by document-preview region annotations and pasted-screenshot lightweight annotation.
 */

/** Axis-aligned rectangle normalized to `[0, 1]` coordinates relative to its host surface. */
export interface NormalizedRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Drawing tool supported by the interactive geometric annotation canvas. */
export type VisualAnnotatorTool = 'rect' | 'arrow' | 'mosaic'

/** Normalized vector or pixel-redaction mark rendered over an image or rendered PDF page. */
export type VisualMark =
  | { readonly id: string; readonly kind: 'rect'; readonly rect: NormalizedRect; readonly color?: string }
  | { readonly id: string; readonly kind: 'arrow'; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly color?: string }
  | { readonly id: string; readonly kind: 'mosaic'; readonly rect: NormalizedRect; readonly blockSize?: number }
  | { readonly id: string; readonly kind: 'region-badge'; readonly rect: NormalizedRect; readonly labelIndex: number; readonly dashed?: boolean; readonly color?: string }

/** Rendering options for {@link renderMarksToCanvas}. */
export interface RenderMarksOptions {
  /** Maximum length of the output canvas long edge in pixels (default `1600`). */
  readonly maxLongEdge?: number
  /** Default stroke color for red boxes, arrows, and region badges (default `'#e53935'`). */
  readonly strokeColor?: string
}

/** Rendered offscreen canvas and encoded PNG blob returned by {@link renderMarksToCanvas}. */
export interface RenderedMarksOutput {
  readonly canvas: HTMLCanvasElement
  readonly blob: Blob
  readonly width: number
  readonly height: number
}

const DEFAULT_STROKE = '#e53935'
const DEFAULT_MAX_LONG_EDGE = 1600
const DEFAULT_MOSAIC_BLOCK = 12

/**
 * Clamp a numeric coordinate into the closed unit interval `[0, 1]`.
 * @param value - Candidate normalized coordinate.
 * @returns Clamped value within `[0, 1]`.
 */
export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

/**
 * Normalize two arbitrary normalized corner coordinates into a non-negative {@link NormalizedRect}.
 * @param x1 - Drag start X in `[0, 1]`.
 * @param y1 - Drag start Y in `[0, 1]`.
 * @param x2 - Drag end X in `[0, 1]`.
 * @param y2 - Drag end Y in `[0, 1]`.
 * @returns Normalized rectangle with `x, y, w, h` clamped inside `[0, 1]`.
 */
export function normalizeRectFromPoints(x1: number, y1: number, x2: number, y2: number): NormalizedRect {
  const left = clampUnit(Math.min(x1, x2))
  const top = clampUnit(Math.min(y1, y2))
  const right = clampUnit(Math.max(x1, x2))
  const bottom = clampUnit(Math.max(y1, y2))
  return {
    x: Math.round(left * 1000) / 1000,
    y: Math.round(top * 1000) / 1000,
    w: Math.round(Math.max(0, right - left) * 1000) / 1000,
    h: Math.round(Math.max(0, bottom - top) * 1000) / 1000,
  }
}

const NINE_GRID_ZH: readonly (readonly [string, string, string])[] = [
  ['左上角', '顶部居中', '右上角'],
  ['左侧中部', '画面中央', '右侧中部'],
  ['左下角', '底部居中', '右下角'],
]

const NINE_GRID_EN: readonly (readonly [string, string, string])[] = [
  ['Top left', 'Top center', 'Top right'],
  ['Middle left', 'Center', 'Middle right'],
  ['Bottom left', 'Bottom center', 'Bottom right'],
]

/**
 * Map a normalized rectangle's center point to a human-readable nine-grid spatial label.
 * @param rect - Normalized region rectangle.
 * @param lang - Active language tag (`zh` uses Chinese, others use English).
 * @returns Nine-grid area label such as `右上角` or `Top right`.
 */
export function describeNineGridArea(rect: NormalizedRect, lang = 'zh'): string {
  const cx = clampUnit(rect.x + rect.w / 2)
  const cy = clampUnit(rect.y + rect.h / 2)
  const col = cx < 1 / 3 ? 0 : cx > 2 / 3 ? 2 : 1
  const row = cy < 1 / 3 ? 0 : cy > 2 / 3 ? 2 : 1
  const grid = lang.toLowerCase().startsWith('zh') ? NINE_GRID_ZH : NINE_GRID_EN
  return (grid[row] as readonly [string, string, string])[col]
}

function sourceDimensions(source: HTMLCanvasElement | HTMLImageElement): { readonly width: number; readonly height: number } {
  if ('naturalWidth' in source) {
    return {
      width: source.naturalWidth || source.width || 1,
      height: source.naturalHeight || source.height || 1,
    }
  }
  return {
    width: source.width || 1,
    height: source.height || 1,
  }
}

function applyMosaic(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  blockSize: number,
): void {
  const rx = Math.max(0, Math.floor(x))
  const ry = Math.max(0, Math.floor(y))
  const rw = Math.max(1, Math.floor(w))
  const rh = Math.max(1, Math.floor(h))
  const block = Math.max(4, Math.round(blockSize))

  if (typeof ctx.getImageData !== 'function') {
    ctx.fillStyle = '#333333'
    ctx.fillRect(rx, ry, rw, rh)
    return
  }

  let imageData: ImageData
  try {
    imageData = ctx.getImageData(rx, ry, rw, rh)
  } catch (error: unknown) {
    // Tainted or mock canvas falls back to opaque redaction block.
    void error
    ctx.fillStyle = '#333333'
    ctx.fillRect(rx, ry, rw, rh)
    return
  }

  const { data, width, height } = imageData
  for (let by = 0; by < height; by += block) {
    for (let bx = 0; bx < width; bx += block) {
      const bw = Math.min(block, width - bx)
      const bh = Math.min(block, height - by)
      let r = 0
      let g = 0
      let b = 0
      let count = 0
      for (let py = by; py < by + bh; py += 1) {
        for (let px = bx; px < bx + bw; px += 1) {
          const offset = (py * width + px) * 4
          r += data[offset] ?? 0
          g += data[offset + 1] ?? 0
          b += data[offset + 2] ?? 0
          count += 1
        }
      }
      if (count > 0) {
        ctx.fillStyle = `rgb(${String(Math.round(r / count))}, ${String(Math.round(g / count))}, ${String(Math.round(b / count))})`
        ctx.fillRect(rx + bx, ry + by, bw, bh)
      }
    }
  }
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  lineWidth: number,
): void {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  const headLength = Math.max(12, lineWidth * 4.5)
  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = lineWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(x1, y1)
  ctx.lineTo(x2, y2)
  ctx.stroke()

  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - headLength * Math.cos(angle - Math.PI / 6), y2 - headLength * Math.sin(angle - Math.PI / 6))
  ctx.lineTo(x2 - headLength * Math.cos(angle + Math.PI / 6), y2 - headLength * Math.sin(angle + Math.PI / 6))
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

function drawRegionBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  labelIndex: number,
  color: string,
  lineWidth: number,
  dashed: boolean,
): void {
  ctx.save()
  ctx.strokeStyle = color
  ctx.lineWidth = lineWidth
  if (dashed && typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([lineWidth * 2.5, lineWidth * 2])
  }
  ctx.strokeRect(x, y, w, h)
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([])

  const label = `#${String(labelIndex)}`
  const fontSize = Math.max(13, Math.round(lineWidth * 4.5))
  const padX = Math.max(6, Math.round(fontSize * 0.45))
  const pillH = Math.round(fontSize * 1.45)
  ctx.font = `600 ${String(fontSize)}px -apple-system, BlinkMacSystemFont, sans-serif`
  const textWidth = typeof ctx.measureText === 'function' ? ctx.measureText(label).width : label.length * fontSize * 0.65
  const pillW = Math.ceil(textWidth + padX * 2)
  const pillX = Math.max(0, x)
  const pillY = y >= pillH + 2 ? y - pillH : Math.max(0, y)

  ctx.fillStyle = color
  ctx.fillRect(pillX, pillY, pillW, pillH)
  ctx.fillStyle = '#ffffff'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, pillX + padX, pillY + pillH / 2)
  ctx.restore()
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => {
        resolve(blob ?? new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
      }, 'image/png')
      return
    }
    resolve(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
  })
}

/**
 * Composite normalized visual marks (mosaic redactions, red boxes, arrows, numbered region badges)
 * onto an offscreen canvas scaled to `maxLongEdge` and export as a PNG `Blob`.
 * @param source - Rendered `<canvas>` or loaded `<img>` providing base pixels.
 * @param marks - Ordered marks drawn on top of the image.
 * @param options - Maximum output long edge and default stroke color.
 * @returns Composited offscreen canvas, PNG `Blob`, and output pixel dimensions.
 */
export async function renderMarksToCanvas(
  source: HTMLCanvasElement | HTMLImageElement,
  marks: readonly VisualMark[],
  options: RenderMarksOptions = {},
): Promise<RenderedMarksOutput> {
  const maxLongEdge = options.maxLongEdge ?? DEFAULT_MAX_LONG_EDGE
  const defaultColor = options.strokeColor ?? DEFAULT_STROKE
  const dims = sourceDimensions(source)
  const longEdge = Math.max(dims.width, dims.height)
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1
  const width = Math.max(1, Math.round(dims.width * scale))
  const height = Math.max(1, Math.round(dims.height * scale))

  const doc = source.ownerDocument
  const canvas = doc.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx !== null) {
    ctx.drawImage(source, 0, 0, width, height)
    const lineWidth = Math.max(2.5, Math.round(Math.max(width, height) / 360))
    for (const mark of marks) {
      if (mark.kind === 'mosaic') {
        applyMosaic(
          ctx,
          mark.rect.x * width,
          mark.rect.y * height,
          mark.rect.w * width,
          mark.rect.h * height,
          mark.blockSize ?? Math.max(DEFAULT_MOSAIC_BLOCK, Math.round(Math.max(width, height) / 80)),
        )
      } else if (mark.kind === 'rect') {
        ctx.save()
        ctx.strokeStyle = mark.color ?? defaultColor
        ctx.lineWidth = lineWidth
        ctx.strokeRect(mark.rect.x * width, mark.rect.y * height, mark.rect.w * width, mark.rect.h * height)
        ctx.restore()
      } else if (mark.kind === 'arrow') {
        drawArrow(
          ctx,
          mark.x1 * width,
          mark.y1 * height,
          mark.x2 * width,
          mark.y2 * height,
          mark.color ?? defaultColor,
          lineWidth,
        )
      } else {
        drawRegionBadge(
          ctx,
          mark.rect.x * width,
          mark.rect.y * height,
          mark.rect.w * width,
          mark.rect.h * height,
          mark.labelIndex,
          mark.color ?? defaultColor,
          lineWidth,
          mark.dashed === true,
        )
      }
    }
  }

  const blob = await canvasToPngBlob(canvas)
  return { canvas, blob, width, height }
}
