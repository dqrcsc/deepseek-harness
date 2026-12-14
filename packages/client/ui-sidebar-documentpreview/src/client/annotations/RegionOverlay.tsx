/**
 * Normalized visual region-selection overlay for PPT/PDF slides, images, and HTML previews.
 * Supports explicit box-selection mode or `Alt + drag`, displays persistent numbered boxes,
 * and composes same-page merged annotated PNGs into the session's ephemeral memory pool.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  clampUnit,
  describeNineGridArea,
  normalizeRectFromPoints,
  type NormalizedRect,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { composeRegionPageSnapshot, type RegionAnnotationBadge } from './snapshot-composer.ts'
import css from './RegionOverlay.module.css'

/** Localized labels supplied by the owning previewer for {@link RegionOverlay}. */
export interface RegionOverlayLabels {
  readonly placeholder: string
  readonly save: string
  readonly cancel: string
}

/** Synced annotation subset received via `'reins:review-annotations-sync'`. */
interface SyncedRegionItem {
  readonly id: string
  readonly status: 'draft' | 'sent' | 'resolved'
  readonly targetPath: string
  readonly anchor:
    | {
      readonly kind: 'region'
      readonly page?: number
      readonly rect: NormalizedRect
      readonly labelIndex?: number
    }
    | { readonly kind: string }
}

/** Inputs for {@link RegionOverlay}. */
export interface RegionOverlayProps {
  readonly sessionId: SessionId
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: 'office' | 'pdf' | 'image' | 'html'
  readonly resourceAddress: string
  readonly page?: number
  readonly totalPages?: number
  readonly viewport?: 'desktop' | 'tablet' | 'mobile'
  /** Whether explicit box-annotation mode is enabled; `Alt + drag` works even when `false`. */
  readonly active: boolean
  /**
   * Optional pixel source resolver for composing offscreen merged PNG snapshots.
   * Omit for cross-origin sandboxed HTML iframes so they degrade cleanly to coordinate metadata.
   */
  readonly getSnapshotSource?: () => Promise<HTMLCanvasElement | HTMLImageElement | null> | HTMLCanvasElement | HTMLImageElement | null
  readonly labels: RegionOverlayLabels
}

interface DragDraft {
  readonly startX: number
  readonly startY: number
  readonly curX: number
  readonly curY: number
  readonly startClientX: number
  readonly startClientY: number
}

const MIN_DRAG_PX = 8

function snapshotKeyFor(targetPath: string, page?: number): string {
  return page !== undefined ? `${targetPath}#page-${String(page)}` : targetPath
}

function snapshotFilenameFor(targetLabel: string, page?: number): string {
  const safeBase = (targetLabel || 'preview').replace(/[^a-zA-Z0-9._-]+/g, '-')
  return page !== undefined ? `${safeBase}-p${String(page)}-annotated.png` : `${safeBase}-annotated.png`
}

/**
 * Interactive region-selection overlay mounted directly over a rendered page, image, or HTML stage.
 * @param props - Target metadata, active box mode flag, optional pixel source, and localized copy.
 * @returns Absolute-positioned drawing & numbered-box overlay.
 */
export function RegionOverlay({
  sessionId,
  targetPath,
  targetLabel,
  targetKind,
  resourceAddress,
  page,
  totalPages,
  viewport,
  active,
  getSnapshotSource,
  labels,
}: RegionOverlayProps): ReactNode {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const [altPressed, setAltPressed] = useState(false)
  const [drag, setDrag] = useState<DragDraft | null>(null)
  const [pendingRect, setPendingRect] = useState<NormalizedRect | null>(null)
  const [comment, setComment] = useState('')
  const [regions, setRegions] = useState<readonly RegionAnnotationBadge[]>([])
  const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Alt') setAltPressed(true)
      if (e.key === 'Escape' && pendingRect !== null) {
        setPendingRect(null)
        setComment('')
      }
    }
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'Alt') setAltPressed(false)
    }
    const onBlur = (): void => { setAltPressed(false) }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [pendingRect])

  useEffect(() => {
    if (pendingRect !== null) inputRef.current?.focus()
  }, [pendingRect])

  // Subscribe to target annotations synced by AnnotationBar without any cross-plugin value import.
  useEffect(() => {
    const onSync = (event: Event): void => {
      const detail = (event as CustomEvent<{
        readonly sessionId?: SessionId
        readonly targetPath?: string
        readonly resourceAddress?: string
        readonly items?: readonly SyncedRegionItem[]
      } | null>).detail
      if (detail === null || detail.sessionId !== sessionId) return
      if (detail.targetPath !== targetPath && detail.resourceAddress !== resourceAddress) return
      const matching: RegionAnnotationBadge[] = []
      let seq = 0
      for (const item of detail.items ?? []) {
        if (item.status === 'resolved' || item.anchor.kind !== 'region') continue
        const anchor = item.anchor as {
          readonly kind: 'region'
          readonly page?: number
          readonly rect: NormalizedRect
          readonly labelIndex?: number
        }
        if (page !== undefined && anchor.page !== page) continue
        seq += 1
        matching.push({
          id: item.id,
          rect: anchor.rect,
          labelIndex: anchor.labelIndex ?? seq,
          status: item.status,
        })
      }
      setRegions(matching)
    }
    window.addEventListener('reins:review-annotations-sync', onSync)
    return () => { window.removeEventListener('reins:review-annotations-sync', onSync) }
  }, [page, resourceAddress, sessionId, targetPath])

  // Re-compose the merged same-page PNG into the session memory pool whenever draft regions change.
  const draftSignature = useMemo(
    () => regions.filter(r => r.status === 'draft').map(r => `${r.id}:${String(r.labelIndex)}:${r.rect.x},${r.rect.y},${r.rect.w},${r.rect.h}`).join('|'),
    [regions],
  )

  useEffect(() => {
    if (getSnapshotSource === undefined) return
    const key = snapshotKeyFor(targetPath, page)
    const drafts = regions.filter(r => r.status === 'draft')
    if (drafts.length === 0) {
      window.dispatchEvent(new CustomEvent('reins:review-snapshot-delete', {
        detail: { sessionId, key },
      }))
      return
    }
    const controller = new AbortController()
    const isAborted = (): boolean => controller.signal.aborted
    void Promise.resolve(getSnapshotSource()).then(async (source) => {
      if (isAborted() || source === null) return
      const composed = await composeRegionPageSnapshot({
        source,
        items: drafts,
        filename: snapshotFilenameFor(targetLabel, page),
      })
      if (isAborted() || composed === undefined) return
      window.dispatchEvent(new CustomEvent('reins:review-snapshot-put', {
        detail: {
          sessionId,
          key,
          targetPath,
          ...(page === undefined ? {} : { page }),
          annotationIds: composed.annotationIds,
          blob: composed.blob,
          filename: composed.filename,
        },
      }))
    }).catch((_error: unknown) => {
      // Snapshot composition failure degrades gracefully to structured text coordinates.
    })
    return () => { controller.abort() }
  }, [draftSignature, getSnapshotSource, page, regions, sessionId, targetLabel, targetPath])

  const interactive = active || altPressed

  const normalizedPoint = (event: PointerEvent<HTMLDivElement>): { readonly x: number; readonly y: number } => {
    const box = hostRef.current?.getBoundingClientRect()
    if (box === undefined || box.width <= 0 || box.height <= 0) return { x: 0, y: 0 }
    return {
      x: clampUnit((event.clientX - box.left) / box.width),
      y: clampUnit((event.clientY - box.top) / box.height),
    }
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (!interactive || event.button !== 0) return
    if ((event.target as HTMLElement).closest('[data-region-composer]') !== null) return
    event.preventDefault()
    event.stopPropagation()
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    const pt = normalizedPoint(event)
    setPendingRect(null)
    setDrag({
      startX: pt.x,
      startY: pt.y,
      curX: pt.x,
      curY: pt.y,
      startClientX: event.clientX,
      startClientY: event.clientY,
    })
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag === null) return
    const pt = normalizedPoint(event)
    setDrag(prev => (prev === null ? null : { ...prev, curX: pt.x, curY: pt.y }))
  }

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag === null) return
    const pt = normalizedPoint(event)
    const dist = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY)
    setDrag(null)
    if (dist < MIN_DRAG_PX) return
    const rect = normalizeRectFromPoints(drag.startX, drag.startY, pt.x, pt.y)
    if (rect.w <= 0 || rect.h <= 0) return
    setPendingRect(rect)
    setComment('')
  }

  const submitRegion = (): void => {
    if (pendingRect === null || comment.trim() === '') return
    const areaHint = describeNineGridArea(pendingRect, lang)
    const nextIndex = regions.filter(r => r.status === 'draft').length + 1
    window.dispatchEvent(new CustomEvent('reins:add-annotation', {
      detail: {
        sessionId,
        targetPath,
        targetLabel,
        targetKind,
        resourceAddress,
        anchor: {
          kind: 'region',
          ...(page === undefined ? {} : { page }),
          ...(totalPages === undefined ? {} : { totalPages }),
          rect: pendingRect,
          areaHint,
          ...(viewport === undefined ? {} : { viewport }),
          labelIndex: nextIndex,
        },
        comment: comment.trim(),
      },
    }))
    setPendingRect(null)
    setComment('')
  }

  const liveRect = drag !== null
    ? normalizeRectFromPoints(drag.startX, drag.startY, drag.curX, drag.curY)
    : null

  return (
    <div
      ref={hostRef}
      className={clsx(css.overlay, interactive && css.overlayInteractive)}
      data-region-overlay={targetKind}
      data-region-active={interactive ? 'true' : 'false'}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => { setDrag(null) }}
    >
      {regions.map(region => (
        <div
          key={region.id}
          className={clsx(css.box, region.status === 'sent' && css.boxSent)}
          data-region-box={region.id}
          data-region-status={region.status}
          style={{
            left: `${String(region.rect.x * 100)}%`,
            top: `${String(region.rect.y * 100)}%`,
            width: `${String(region.rect.w * 100)}%`,
            height: `${String(region.rect.h * 100)}%`,
          }}
        >
          <span className={clsx(css.boxLabel, region.status === 'sent' && css.boxLabelSent)}>
            #{region.labelIndex}
          </span>
        </div>
      ))}

      {liveRect !== null && liveRect.w > 0 && liveRect.h > 0 && (
        <div
          className={css.draftRect}
          style={{
            left: `${String(liveRect.x * 100)}%`,
            top: `${String(liveRect.y * 100)}%`,
            width: `${String(liveRect.w * 100)}%`,
            height: `${String(liveRect.h * 100)}%`,
          }}
        />
      )}

      {pendingRect !== null && (
        <>
          <div
            className={css.draftRect}
            style={{
              left: `${String(pendingRect.x * 100)}%`,
              top: `${String(pendingRect.y * 100)}%`,
              width: `${String(pendingRect.w * 100)}%`,
              height: `${String(pendingRect.h * 100)}%`,
            }}
          />
          <div
            className={css.composerCard}
            data-region-composer=""
            style={{
              left: `${String(Math.min(62, Math.max(2, pendingRect.x * 100)))}%`,
              top: `${String(Math.min(72, Math.max(2, (pendingRect.y + pendingRect.h) * 100 + 2)))}%`,
            }}
          >
            <span className={css.composerMeta}>
              {describeNineGridArea(pendingRect, lang)}
            </span>
            <textarea
              ref={inputRef}
              className={css.composerInput}
              placeholder={labels.placeholder}
              value={comment}
              onChange={(e) => { setComment(e.target.value) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  submitRegion()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setPendingRect(null)
                  setComment('')
                }
              }}
            />
            <div className={css.composerActions}>
              <Button size="sm" variant="ghost" onClick={() => { setPendingRect(null); setComment('') }}>
                {labels.cancel}
              </Button>
              <Button size="sm" variant="primary" disabled={comment.trim() === ''} onClick={submitRegion}>
                {labels.save}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
