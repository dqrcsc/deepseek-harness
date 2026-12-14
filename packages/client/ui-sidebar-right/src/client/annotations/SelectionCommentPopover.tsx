/**
 * Codex-style inline selection comment popover, non-destructive persistent text highlights,
 * and bidirectional scroll/pulse locator mounted inside preview panes via `AnnotationBar`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  AddReviewAnnotationInput,
  FocusAnnotationEventDetail,
  ReviewAnnotationItem,
  ReviewAnnotationTargetKind,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  extractTextSelectionAnchor,
  locateTextAnchor,
  measureClientRects,
  type OverlayRect,
  type TextSelectionAnchor,
} from './highlight-locator.ts'
import css from './SelectionCommentPopover.module.css'

/** Inputs for {@link SelectionCommentPopover}. */
export interface SelectionCommentPopoverProps extends PropsLocale<'sidebarRight'> {
  readonly sessionId: SessionId
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  readonly resourceAddress?: string
  readonly containerRef: RefObject<HTMLElement | null>
  readonly items: readonly ReviewAnnotationItem[]
  readonly focusEventName: string
  readonly onAdd: (input: AddReviewAnnotationInput) => void
  readonly onUpdate: (id: string, comment: string) => void
  readonly onRemove: (id: string) => void
  readonly onResolve: (id: string) => void
  readonly onReopen: (id: string, comment?: string) => void
}

interface PendingSelection {
  readonly anchor: TextSelectionAnchor
  readonly rects: readonly OverlayRect[]
  readonly expanded: boolean
}

interface HighlightMark {
  readonly item: ReviewAnnotationItem
  readonly index: number
  readonly rects: readonly OverlayRect[]
  readonly badgeTop: number
  readonly badgeLeft: number
}

const VIEWPORT_MARGIN = 8
const POPOVER_WIDTH = 300
const POPOVER_HEIGHT_ESTIMATE = 170

function clampPosition(left: number, top: number, width: number, height: number): { readonly left: number; readonly top: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
  const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(left, Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN)))
  const preferredTop = top - height - 8
  const clampedTop = preferredTop >= VIEWPORT_MARGIN
    ? preferredTop
    : Math.max(VIEWPORT_MARGIN, Math.min(top + 24, Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN)))
  return { left: clampedLeft, top: clampedTop }
}

interface CssHighlightRegistry {
  set(name: string, highlight: unknown): void
  delete(name: string): boolean
}

interface CssWithHighlights {
  readonly highlights?: CssHighlightRegistry
}

function getCssHighlightRegistry(): CssHighlightRegistry | undefined {
  if (typeof CSS === 'undefined') return undefined
  return (CSS as CssWithHighlights).highlights
}

function supportsCssHighlights(): boolean {
  return getCssHighlightRegistry() !== undefined
    && typeof (globalThis as { Highlight?: unknown }).Highlight === 'function'
}

/**
 * Render an inline selection comment pill/card, non-destructive highlight overlays,
 * and bidirectional focus-scroll pulse handling for one preview container.
 * @param props - Preview container ref, session annotation list, and mutation handlers.
 * @returns Portal-mounted floating overlay when mounted in a DOM environment, otherwise null.
 */
export function SelectionCommentPopover({
  sessionId,
  targetPath,
  targetLabel,
  targetKind,
  resourceAddress,
  containerRef,
  items,
  focusEventName,
  onAdd,
  onUpdate,
  onRemove,
  onResolve,
  onReopen,
  t,
}: SelectionCommentPopoverProps): ReactNode {
  const [pending, setPending] = useState<PendingSelection | null>(null)
  const [draftComment, setDraftComment] = useState('')
  const [activeBadgeId, setActiveBadgeId] = useState<string | null>(null)
  const [editComment, setEditComment] = useState('')
  const [marks, setMarks] = useState<readonly HighlightMark[]>([])
  const [pulseRects, setPulseRects] = useState<readonly OverlayRect[]>([])
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const textItems = useMemo(
    () => items.filter(item => item.status !== 'resolved' && item.anchor.kind === 'text-selection'),
    [items],
  )

  const triggerPulse = useCallback((rects: readonly OverlayRect[]): void => {
    if (pulseTimerRef.current !== undefined) clearTimeout(pulseTimerRef.current)
    setPulseRects(rects)
    pulseTimerRef.current = setTimeout(() => {
      setPulseRects([])
      pulseTimerRef.current = undefined
    }, 1250)
  }, [])

  useEffect(() => () => {
    if (pulseTimerRef.current !== undefined) clearTimeout(pulseTimerRef.current)
  }, [])

  const captureFromSelection = useCallback((expandImmediately: boolean): boolean => {
    const container = containerRef.current
    if (container === null || typeof window === 'undefined') return false
    const selection = window.getSelection()
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return false
    const range = selection.getRangeAt(0)
    const anchor = extractTextSelectionAnchor(container, range)
    if (anchor === undefined) return false
    const rects = measureClientRects(range)
    if (rects.length === 0) return false
    setActiveBadgeId(null)
    setPending({ anchor, rects, expanded: expandImmediately })
    if (expandImmediately) setDraftComment('')
    return true
  }, [containerRef])

  // Observe user text selection (mouseup / keyup / Cmd|Ctrl+Shift+M) inside the preview container.
  useEffect(() => {
    const container = containerRef.current
    if (container === null) return
    const onSelectEnd = (): void => {
      const captured = captureFromSelection(false)
      if (!captured) {
        setPending(prev => (prev !== null && prev.expanded ? prev : null))
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'm') {
        if (captureFromSelection(true)) {
          event.preventDefault()
        }
      }
    }
    container.addEventListener('mouseup', onSelectEnd)
    container.addEventListener('keyup', onSelectEnd)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      container.removeEventListener('mouseup', onSelectEnd)
      container.removeEventListener('keyup', onSelectEnd)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [captureFromSelection, containerRef])

  // Dismiss floating pill/popover on outside pointerdown or Escape.
  useEffect(() => {
    if (pending === null && activeBadgeId === null) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target !== null && popoverRef.current?.contains(target)) return
      if (target instanceof HTMLElement && target.closest('[data-reins-annotation-overlay]') !== null) return
      setPending(null)
      setActiveBadgeId(null)
    }
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setPending(null)
      setActiveBadgeId(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onEscape)
    }
  }, [activeBadgeId, pending])

  useEffect(() => {
    if (pending?.expanded) {
      textareaRef.current?.focus()
    }
  }, [pending?.expanded])

  // Recompute persistent non-destructive highlights and CSS.highlights registrations whenever items or layout change.
  const recomputeHighlights = useCallback((): void => {
    const container = containerRef.current
    if (container === null) {
      setMarks([])
      return
    }
    const containerRect = container.getBoundingClientRect()
    const nextMarks: HighlightMark[] = []
    const draftRanges: Range[] = []
    const sentRanges: Range[] = []

    textItems.forEach((item, idx) => {
      if (item.anchor.kind !== 'text-selection') return
      const range = locateTextAnchor(container, item.anchor)
      if (range === undefined) return
      if (item.status === 'sent') sentRanges.push(range)
      else draftRanges.push(range)
      const rects = measureClientRects(range).filter(r =>
        containerRect.height === 0 || (r.top + r.height >= containerRect.top && r.top <= containerRect.bottom),
      )
      if (rects.length === 0) return
      const first = rects[0] as OverlayRect
      nextMarks.push({
        item,
        index: idx + 1,
        rects,
        badgeTop: Math.max(VIEWPORT_MARGIN, first.top - 10),
        badgeLeft: first.left + first.width + 2,
      })
    })

    const registry = getCssHighlightRegistry()
    if (registry !== undefined && supportsCssHighlights()) {
      const HighlightCtor = (globalThis as { Highlight: new (...ranges: AbstractRange[]) => Highlight }).Highlight
      if (draftRanges.length > 0) registry.set('reins-annotation-draft', new HighlightCtor(...draftRanges))
      else registry.delete('reins-annotation-draft')
      if (sentRanges.length > 0) registry.set('reins-annotation-sent', new HighlightCtor(...sentRanges))
      else registry.delete('reins-annotation-sent')
    }

    setMarks(nextMarks)
  }, [containerRef, textItems])

  useEffect(() => {
    recomputeHighlights()
    const container = containerRef.current
    if (container === null) return
    const onScrollOrResize = (): void => { recomputeHighlights() }
    container.addEventListener('scroll', onScrollOrResize, { passive: true, capture: true })
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      container.removeEventListener('scroll', onScrollOrResize, { capture: true })
      window.removeEventListener('resize', onScrollOrResize)
      const registry = getCssHighlightRegistry()
      if (registry !== undefined) {
        registry.delete('reins-annotation-draft')
        registry.delete('reins-annotation-sent')
      }
    }
  }, [containerRef, recomputeHighlights])

  // Bidirectional focus listener: scroll preview back to any text, page, region, or diff-line anchor and pulse it.
  useEffect(() => {
    const onFocus = (event: Event): void => {
      const detail = (event as CustomEvent<FocusAnnotationEventDetail | null>).detail
      if (detail === null || detail.sessionId !== sessionId) return
      if (detail.targetPath !== targetPath && detail.resourceAddress !== resourceAddress) return
      const container = containerRef.current
      if (container === null) return

      const anchor = detail.anchor
      if (anchor.kind === 'text-selection') {
        const range = locateTextAnchor(container, anchor)
        if (range === undefined) return
        const targetEl = range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as HTMLElement)
          : range.startContainer.parentElement
        if (targetEl !== null && typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
        triggerPulse(measureClientRects(range))
        return
      }
      if ((anchor.kind === 'page' || anchor.kind === 'region') && anchor.page !== undefined) {
        if (resourceAddress !== undefined) {
          window.dispatchEvent(new CustomEvent('reins:pdf-jump-page', {
            detail: { resourceAddress, page: anchor.page },
          }))
        }
        const pageEl = container.querySelector<HTMLElement>(`[data-pdf-page="${String(anchor.page)}"]`)
        if (pageEl !== null && typeof pageEl.scrollIntoView === 'function') {
          pageEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
        if (pageEl !== null) {
          const r = pageEl.getBoundingClientRect()
          if (anchor.kind === 'region') {
            triggerPulse([{
              top: r.top + anchor.rect.y * r.height,
              left: r.left + anchor.rect.x * r.width,
              width: Math.max(12, anchor.rect.w * r.width),
              height: Math.max(12, anchor.rect.h * r.height),
            }])
          } else {
            triggerPulse([{ top: r.top, left: r.left, width: r.width, height: Math.min(r.height, 48) }])
          }
        }
        return
      }
      if (anchor.kind === 'diff-line') {
        const attr = anchor.side === 'old' ? 'data-diff-old-line' : 'data-diff-new-line'
        const lineEl = container.querySelector<HTMLElement>(`[${attr}="${String(anchor.line)}"]`)
        if (lineEl !== null && typeof lineEl.scrollIntoView === 'function') {
          lineEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }
        if (lineEl !== null) {
          const r = lineEl.getBoundingClientRect()
          triggerPulse([{ top: r.top, left: r.left, width: Math.max(24, r.width), height: Math.max(18, r.height) }])
        }
      }
    }
    window.addEventListener(focusEventName, onFocus)
    return () => { window.removeEventListener(focusEventName, onFocus) }
  }, [containerRef, focusEventName, resourceAddress, sessionId, targetPath, triggerPulse])

  if (typeof document === 'undefined') return null

  const submitInline = (): void => {
    if (pending === null || draftComment.trim() === '') return
    onAdd({
      targetPath,
      targetLabel,
      targetKind,
      ...(resourceAddress === undefined ? {} : { resourceAddress }),
      anchor: pending.anchor,
      comment: draftComment,
    })
    setDraftComment('')
    setPending(null)
    window.getSelection()?.removeAllRanges()
  }

  const activeMark = activeBadgeId === null ? undefined : marks.find(m => m.item.id === activeBadgeId)
  const useFallbackRects = !supportsCssHighlights()

  const firstPendingRect = pending?.rects[0]
  const pillPos = firstPendingRect !== undefined
    ? clampPosition(firstPendingRect.left, firstPendingRect.top, 112, 32)
    : undefined
  const composerPos = firstPendingRect !== undefined
    ? clampPosition(firstPendingRect.left, firstPendingRect.top, POPOVER_WIDTH, POPOVER_HEIGHT_ESTIMATE)
    : undefined
  const activePopoverPos = activeMark !== undefined
    ? clampPosition(activeMark.badgeLeft, activeMark.badgeTop, POPOVER_WIDTH, POPOVER_HEIGHT_ESTIMATE)
    : undefined

  return createPortal(
    <div className={css.overlayRoot} data-reins-annotation-overlay="">
      {/* Non-destructive fallback highlight rects when CSS Custom Highlight API is unavailable */}
      {useFallbackRects && marks.map(mark => (
        mark.rects.map((rect, rectIdx) => (
          <span
            key={`${mark.item.id}-${String(rectIdx)}`}
            className={mark.item.status === 'sent' ? css.highlightFallbackSent : css.highlightFallbackDraft}
            data-annotation-highlight={mark.item.id}
            data-annotation-status={mark.item.status}
            style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
          />
        ))
      ))}

      {/* Persistent clickable anchor badges (#1, #2, ...) */}
      {marks.map(mark => (
        <button
          key={mark.item.id}
          type="button"
          className={clsx(css.badgeButton, mark.item.status === 'sent' && css.badgeButtonSent)}
          data-annotation-badge={mark.item.id}
          data-annotation-status={mark.item.status}
          style={{ top: mark.badgeTop, left: mark.badgeLeft }}
          title={mark.item.comment}
          onClick={() => {
            setPending(null)
            setActiveBadgeId(mark.item.id)
            setEditComment(mark.item.comment)
          }}
        >
          #{mark.index}
        </button>
      ))}

      {/* Selection lock overlay preserving visible selection while typing inside the inline popover */}
      {pending?.expanded && pending.rects.map((rect, idx) => (
        <span
          key={`lock-${String(idx)}`}
          className={css.selectionLockRect}
          data-selection-lock=""
          style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
        />
      ))}

      {/* Focus pulse highlight */}
      {pulseRects.map((rect, idx) => (
        <span
          key={`pulse-${String(idx)}`}
          className={css.pulseRect}
          data-annotation-pulse=""
          style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
        />
      ))}

      {/* Compact selection trigger pill */}
      {pending !== null && !pending.expanded && pillPos !== undefined && (
        <button
          type="button"
          className={css.pill}
          data-selection-comment-pill=""
          style={{ top: pillPos.top, left: pillPos.left }}
          onMouseDown={(event) => { event.preventDefault() }}
          onClick={() => {
            setDraftComment('')
            setPending(prev => (prev === null ? null : { ...prev, expanded: true }))
          }}
        >
          {t('annotation.inlinePill')}
        </button>
      )}

      {/* Expanded inline comment composer */}
      {pending !== null && pending.expanded && composerPos !== undefined && (
        <div
          ref={popoverRef}
          className={css.popover}
          role="dialog"
          aria-label={t('annotation.inlineDialog')}
          data-selection-comment-popover=""
          style={{ top: composerPos.top, left: composerPos.left }}
        >
          <p className={css.quote}>"{pending.anchor.quote}"</p>
          <textarea
            ref={textareaRef}
            className={css.textarea}
            placeholder={t('annotation.inlinePlaceholder')}
            value={draftComment}
            onChange={(e) => { setDraftComment(e.target.value) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submitInline()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setPending(null)
              }
            }}
          />
          <div className={css.footer}>
            <span className={css.statusTag}>{t('annotation.inlineShortcutHint')}</span>
            <div className={css.footerGroup}>
              <Button size="sm" variant="ghost" onClick={() => { setPending(null) }}>
                {t('annotation.cancel')}
              </Button>
              <Button size="sm" variant="primary" disabled={draftComment.trim() === ''} onClick={submitInline}>
                {t('annotation.save')}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* In-place edit / resolve / reopen popover when clicking a highlight badge */}
      {activeMark !== undefined && activePopoverPos !== undefined && (
        <div
          ref={popoverRef}
          className={css.popover}
          role="dialog"
          aria-label={t('annotation.editDialog')}
          data-annotation-edit-popover={activeMark.item.id}
          style={{ top: activePopoverPos.top, left: activePopoverPos.left }}
        >
          <p className={css.quote}>
            #{activeMark.index} "{activeMark.item.anchor.kind === 'text-selection' ? activeMark.item.anchor.quote : ''}"
          </p>
          <textarea
            className={css.textarea}
            value={editComment}
            onChange={(e) => { setEditComment(e.target.value) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && editComment.trim() !== '') {
                e.preventDefault()
                if (activeMark.item.status === 'sent') {
                  onReopen(activeMark.item.id, editComment)
                } else {
                  onUpdate(activeMark.item.id, editComment)
                }
                setActiveBadgeId(null)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setActiveBadgeId(null)
              }
            }}
          />
          <div className={css.footer}>
            <div className={css.footerGroup}>
              {activeMark.item.status === 'sent' ? (
                <Button size="sm" variant="ghost" onClick={() => {
                  onResolve(activeMark.item.id)
                  setActiveBadgeId(null)
                }}>
                  {t('annotation.markResolved')}
                </Button>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => {
                  onRemove(activeMark.item.id)
                  setActiveBadgeId(null)
                }}>
                  {t('annotation.remove')}
                </Button>
              )}
            </div>
            <div className={css.footerGroup}>
              <Button size="sm" variant="ghost" onClick={() => { setActiveBadgeId(null) }}>
                {t('annotation.cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={editComment.trim() === ''}
                onClick={() => {
                  if (activeMark.item.status === 'sent') {
                    onReopen(activeMark.item.id, editComment)
                  } else {
                    onUpdate(activeMark.item.id, editComment)
                  }
                  setActiveBadgeId(null)
                }}
              >
                {activeMark.item.status === 'sent' ? t('annotation.followUp') : t('annotation.saveEdit')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  )
}
