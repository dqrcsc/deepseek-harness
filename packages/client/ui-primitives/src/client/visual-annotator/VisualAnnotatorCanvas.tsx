/** Interactive normalized geometric annotation canvas supporting red boxes, arrows, mosaic redaction, and undo. */
import { useEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import clsx from 'clsx'
import {
  clampUnit,
  normalizeRectFromPoints,
  type VisualAnnotatorTool,
  type VisualMark,
} from './geometry.ts'
import css from './VisualAnnotator.module.css'

/** Inputs for {@link VisualAnnotatorCanvas}. */
export interface VisualAnnotatorCanvasProps {
  /** Source image URL displayed beneath the SVG annotation surface. */
  readonly src: string
  /** Accessible alt text of the image being annotated. */
  readonly alt: string
  /** Active drawing tool (`rect`, `arrow`, or `mosaic`). */
  readonly tool: VisualAnnotatorTool
  /** Current ordered list of marks drawn over the image. */
  readonly marks: readonly VisualMark[]
  /** Optional ref receiving the loaded `<img>` element for offscreen PNG export. */
  readonly imageRef?: RefObject<HTMLImageElement | null>
  /** Called whenever a mark is added or removed. */
  readonly onChange: (nextMarks: readonly VisualMark[]) => void
}

interface ActiveDrag {
  readonly startX: number
  readonly startY: number
  readonly curX: number
  readonly curY: number
  readonly startClientX: number
  readonly startClientY: number
  readonly curClientX: number
  readonly curClientY: number
}

const MIN_DRAG_PX = 8

function arrowPolygonPoints(x1: number, y1: number, x2: number, y2: number): string {
  const angle = Math.atan2(y2 - y1, x2 - x1)
  const head = 2.6
  const p1x = x2 - head * Math.cos(angle - Math.PI / 6)
  const p1y = y2 - head * Math.sin(angle - Math.PI / 6)
  const p2x = x2 - head * Math.cos(angle + Math.PI / 6)
  const p2y = y2 - head * Math.sin(angle + Math.PI / 6)
  return `${String(x2)},${String(y2)} ${String(p1x)},${String(p1y)} ${String(p2x)},${String(p2y)}`
}

/**
 * Draw red boxes, arrows, and mosaic blocks over an image in normalized `[0, 1]` coordinates.
 * Supports `Cmd/Ctrl+Z` undo and `Delete`/`Backspace` removal of the selected mark.
 * @param props - Image URL, active tool, current marks, and change callback.
 * @returns Stage container holding the image and interactive SVG drawing overlay.
 */
export function VisualAnnotatorCanvas({
  src,
  alt,
  tool,
  marks,
  imageRef,
  onChange,
}: VisualAnnotatorCanvasProps): ReactNode {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const seqRef = useRef(0)
  const [drag, setDrag] = useState<ActiveDrag | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        if (marks.length === 0) return
        event.preventDefault()
        onChange(marks.slice(0, -1))
        setSelectedId(null)
        return
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId !== null) {
        event.preventDefault()
        onChange(marks.filter(item => item.id !== selectedId))
        setSelectedId(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [marks, onChange, selectedId])

  const pointOf = (event: PointerEvent<SVGSVGElement>): { readonly x: number; readonly y: number } => {
    const box = stageRef.current?.getBoundingClientRect()
    if (box === undefined || box.width <= 0 || box.height <= 0) return { x: 0, y: 0 }
    return {
      x: clampUnit((event.clientX - box.left) / box.width),
      y: clampUnit((event.clientY - box.top) / box.height),
    }
  }

  const onPointerDown = (event: PointerEvent<SVGSVGElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    const pt = pointOf(event)
    setSelectedId(null)
    setDrag({
      startX: pt.x,
      startY: pt.y,
      curX: pt.x,
      curY: pt.y,
      startClientX: event.clientX,
      startClientY: event.clientY,
      curClientX: event.clientX,
      curClientY: event.clientY,
    })
  }

  const onPointerMove = (event: PointerEvent<SVGSVGElement>): void => {
    if (drag === null) return
    const pt = pointOf(event)
    setDrag(prev => (prev === null ? null : {
      ...prev,
      curX: pt.x,
      curY: pt.y,
      curClientX: event.clientX,
      curClientY: event.clientY,
    }))
  }

  const finishDrag = (event: PointerEvent<SVGSVGElement>): void => {
    if (drag === null) return
    const pt = pointOf(event)
    const dist = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY)
    setDrag(null)
    if (dist < MIN_DRAG_PX) return
    seqRef.current += 1
    const id = `mark-${String(Date.now())}-${String(seqRef.current)}`
    if (tool === 'arrow') {
      onChange([...marks, { id, kind: 'arrow', x1: drag.startX, y1: drag.startY, x2: pt.x, y2: pt.y }])
    } else if (tool === 'mosaic') {
      const rect = normalizeRectFromPoints(drag.startX, drag.startY, pt.x, pt.y)
      if (rect.w > 0 && rect.h > 0) onChange([...marks, { id, kind: 'mosaic', rect }])
    } else {
      const rect = normalizeRectFromPoints(drag.startX, drag.startY, pt.x, pt.y)
      if (rect.w > 0 && rect.h > 0) onChange([...marks, { id, kind: 'rect', rect }])
    }
  }

  const previewRect = drag !== null && tool !== 'arrow'
    ? normalizeRectFromPoints(drag.startX, drag.startY, drag.curX, drag.curY)
    : null

  return (
    <div ref={stageRef} className={css.canvasStage} data-visual-annotator-stage="">
      <img ref={imageRef} src={src} alt={alt} className={css.image} draggable={false} />
      <svg
        className={css.svgOverlay}
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        data-visual-annotator-svg=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={() => { setDrag(null) }}
      >
        {marks.map((mark) => {
          if (mark.kind === 'mosaic') {
            return (
              <rect
                key={mark.id}
                x={mark.rect.x * 100}
                y={mark.rect.y * 100}
                width={mark.rect.w * 100}
                height={mark.rect.h * 100}
                className={css.mosaicPreview}
                data-visual-mark={mark.id}
                onClick={(e) => { e.stopPropagation(); setSelectedId(mark.id) }}
              />
            )
          }
          if (mark.kind === 'arrow') {
            const x1 = mark.x1 * 100
            const y1 = mark.y1 * 100
            const x2 = mark.x2 * 100
            const y2 = mark.y2 * 100
            return (
              <g key={mark.id} data-visual-mark={mark.id} onClick={(e) => { e.stopPropagation(); setSelectedId(mark.id) }}>
                <line x1={x1} y1={y1} x2={x2} y2={y2} className={css.arrowLine} />
                <polygon points={arrowPolygonPoints(x1, y1, x2, y2)} className={css.arrowHead} />
              </g>
            )
          }
          return (
            <rect
              key={mark.id}
              x={mark.rect.x * 100}
              y={mark.rect.y * 100}
              width={mark.rect.w * 100}
              height={mark.rect.h * 100}
              className={clsx(css.rectShape, selectedId === mark.id && css.rectShapeSelected)}
              data-visual-mark={mark.id}
              onClick={(e) => { e.stopPropagation(); setSelectedId(mark.id) }}
            />
          )
        })}

        {previewRect !== null && previewRect.w > 0 && previewRect.h > 0 && (
          <rect
            x={previewRect.x * 100}
            y={previewRect.y * 100}
            width={previewRect.w * 100}
            height={previewRect.h * 100}
            className={tool === 'mosaic' ? css.mosaicPreview : css.rectShape}
          />
        )}

        {drag !== null && tool === 'arrow' && (
          <g>
            <line
              x1={drag.startX * 100}
              y1={drag.startY * 100}
              x2={drag.curX * 100}
              y2={drag.curY * 100}
              className={css.arrowLine}
            />
            <polygon
              points={arrowPolygonPoints(drag.startX * 100, drag.startY * 100, drag.curX * 100, drag.curY * 100)}
              className={css.arrowHead}
            />
          </g>
        )}
      </svg>
    </div>
  )
}
