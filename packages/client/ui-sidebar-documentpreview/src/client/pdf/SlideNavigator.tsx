/** Compact page stepper and collapsible lazy-rendered thumbnail strip for PDF and Office slide previews. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { renderPdfPage, type PdfDocument } from './document.ts'
import css from './SlideNavigator.module.css'

/** Inputs for {@link SlideNavigator}. */
export interface SlideNavigatorProps extends PropsLocale<'sidebarPdf'> {
  /** Loaded PDF document used to render low-resolution page thumbnails when expanded. */
  readonly document: PdfDocument
  /** Current 1-based visible page number. */
  readonly currentPage: number
  /** Total page count of the loaded document. */
  readonly totalPages: number
  /** Whether the collapsible thumbnail strip is expanded. */
  readonly showThumbnails: boolean
  /** Whether visual box-selection annotation mode is active. */
  readonly boxMode?: boolean
  /** Whether a newer revision is currently loading in the background (SWR). */
  readonly refreshing: boolean
  /** Owning tab abort signal bounding lazy thumbnail renders. */
  readonly signal: AbortSignal
  /** Optional annotation count per 1-based page number to display as a compact badge. */
  readonly annotationCounts?: ReadonlyMap<number, number>
  /** Toggle visibility of the thumbnail strip. */
  readonly onToggleThumbnails: () => void
  /** Toggle visual region box-annotation mode. */
  readonly onToggleBoxMode?: () => void
  /** Jump directly to a 1-based page number. */
  readonly onSelectPage: (page: number) => void
}

/**
 * Render a compact page navigation bar and optional collapsible thumbnail strip.
 * @param props - Active page state, loaded PDF document, and navigation callbacks.
 * @returns The navigation header and optional lazy thumbnail strip.
 */
export function SlideNavigator({
  document,
  currentPage,
  totalPages,
  showThumbnails,
  boxMode = false,
  refreshing,
  signal,
  annotationCounts,
  onToggleThumbnails,
  onToggleBoxMode,
  onSelectPage,
  t,
}: SlideNavigatorProps): ReactNode {
  if (totalPages <= 0) return null
  return (
    <div className={css.nav} data-pdf-navigator="">
      <div className={css.bar}>
        <div className={css.group}>
          <Button
            size="sm"
            variant={showThumbnails ? 'outline' : 'ghost'}
            aria-pressed={showThumbnails}
            data-pdf-thumbnails-toggle=""
            onClick={onToggleThumbnails}
          >
            {t('thumbnails')}
          </Button>
          {onToggleBoxMode !== undefined && (
            <Button
              size="sm"
              variant={boxMode ? 'primary' : 'ghost'}
              aria-pressed={boxMode}
              data-pdf-box-toggle=""
              onClick={onToggleBoxMode}
            >
              {t('boxAnnotate')}
            </Button>
          )}
          {refreshing && (
            <span className={css.updating} data-pdf-refreshing="">
              {t('updatingPreview')}
            </span>
          )}
        </div>
        <div className={css.group}>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('prevPage')}
            disabled={currentPage <= 1}
            onClick={() => { onSelectPage(Math.max(1, currentPage - 1)) }}
          >
            ‹
          </Button>
          <span className={css.pageLabel} data-pdf-page-indicator="">
            {t('pageOf', { page: currentPage, total: totalPages })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('nextPage')}
            disabled={currentPage >= totalPages}
            onClick={() => { onSelectPage(Math.min(totalPages, currentPage + 1)) }}
          >
            ›
          </Button>
        </div>
      </div>
      {showThumbnails && (
        <div className={css.strip} role="list" data-pdf-thumbnail-strip="">
          {Array.from({ length: totalPages }, (_, index) => {
            const pageNumber = index + 1
            return (
              <SlideThumbnail
                key={pageNumber}
                document={document}
                page={pageNumber}
                active={pageNumber === currentPage}
                annotationCount={annotationCounts?.get(pageNumber) ?? 0}
                signal={signal}
                label={t('goToPage', { page: pageNumber })}
                onSelect={onSelectPage}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}

function SlideThumbnail({
  document,
  page,
  active,
  annotationCount,
  signal,
  label,
  onSelect,
}: {
  readonly document: PdfDocument
  readonly page: number
  readonly active: boolean
  readonly annotationCount: number
  readonly signal: AbortSignal
  readonly label: string
  readonly onSelect: (page: number) => void
}): ReactNode {
  const buttonRef = useRef<HTMLButtonElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [requested, setRequested] = useState(active || page <= 4)

  useEffect(() => {
    if (requested) return
    const node = buttonRef.current
    if (node === null) return
    if (typeof IntersectionObserver === 'undefined') {
      setRequested(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) {
        setRequested(true)
        observer.disconnect()
      }
    }, { rootMargin: '80px' })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [requested])

  useEffect(() => {
    if (!requested) return
    const canvas = canvasRef.current
    if (canvas === null) return
    const lifetime = new AbortController()
    const renderSignal = AbortSignal.any([lifetime.signal, signal])
    const buffer = canvas.ownerDocument.createElement('canvas')
    void renderPdfPage(document, page, buffer, renderSignal, 0.35).then(() => {
      if (renderSignal.aborted) return
      const ctx = canvas.getContext('2d')
      if (ctx === null) return
      canvas.width = buffer.width
      canvas.height = buffer.height
      ctx.drawImage(buffer, 0, 0)
    }).catch((_error: unknown) => {
      // Thumbnail rendering is best-effort and never blocks main page viewing.
    }).finally(() => {
      buffer.width = buffer.height = 0
    })
    return () => { lifetime.abort() }
  }, [document, page, requested, signal])

  return (
    <button
      ref={buttonRef}
      type="button"
      role="listitem"
      className={css.thumbButton}
      data-slide-thumb-page={page}
      data-active={active ? 'true' : 'false'}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      onClick={() => { onSelect(page) }}
    >
      <span className={css.thumbCanvasBox}>
        <canvas ref={canvasRef} className={css.thumbCanvas} aria-hidden="true" />
      </span>
      <span className={css.thumbNumber}>{page}</span>
      {annotationCount > 0 && (
        <span className={css.thumbBadge} data-slide-thumb-badge={annotationCount}>
          {annotationCount}
        </span>
      )}
    </button>
  )
}
