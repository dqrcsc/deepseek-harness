/** PDF page presentation; binary content and tab information come from the document owner. */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { PropsLocale, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DocumentPreviewProps } from '../document/contract.ts'
import { hostFileOf } from '../rpc.ts'
import { RegionOverlay, type RegionOverlayLabels } from '../annotations/RegionOverlay.tsx'
import type { PdfStore, PdfView } from './store.ts'
import { renderPdfPage, type PdfDocument, type PdfSession } from './document.ts'
import { openPdf } from './runtime.ts'
import { PdfWorkerFailure } from './errors.ts'
import { pdfTextRenderer } from './text.ts'
import { SlideNavigator } from './SlideNavigator.tsx'
import type { ZoomViewportProps } from '../zoom/ZoomViewport.tsx'
import type { ZoomLabels, ZoomPreference } from '../zoom/types.ts'
import type {} from './locales.ts'
import css from './PdfBody.module.css'

/** Window event emitted whenever a mounted PDF/Office preview changes its active page or total page count. */
export const REINS_PDF_PAGE_CHANGE_EVENT = 'reins:pdf-page-change'

/** Window event consumed by a mounted PDF/Office preview to scroll directly to a 1-based page. */
export const REINS_PDF_JUMP_PAGE_EVENT = 'reins:pdf-jump-page'

/** Payload carried by {@link REINS_PDF_PAGE_CHANGE_EVENT}. */
export interface PdfPageChangeDetail {
  readonly resourceAddress: string
  readonly page: number
  readonly totalPages: number
}

/** Payload carried by {@link REINS_PDF_JUMP_PAGE_EVENT}. */
export interface PdfJumpPageDetail {
  readonly resourceAddress: string
  readonly page: number
}

/** A record's viewing preferences survive body unmounts and leave with the tab. */
export interface PdfBodyInjected {
  /**
   * Retain viewing preferences until the tab record ends.
   * @param tabId - owning tab.
   * @param signal - tab-record lifetime, not body visibility.
   */
  readonly retainTab: (tabId: TabId, signal: AbortSignal) => void
  /** Main-bundle viewport reused by the lazy PDF body. */
  readonly ZoomViewport: ComponentType<ZoomViewportProps>
  /** Main-bundle class implementing fit-width and fixed-size surfaces. */
  readonly zoomSurfaceClass: string
}

/** Standard document props plus the PDF entry's locale, viewing store, and lifetime callback. */
export type PdfBodyProps = DocumentPreviewProps & PropsLocale<'sidebarPdf'> & PropsStore<PdfStore> & PdfBodyInjected

type LoadState =
  | { readonly kind: 'loaded'; readonly data: Uint8Array<ArrayBuffer>; readonly document: PdfDocument }
  | { readonly kind: 'failed'; readonly data: Uint8Array<ArrayBuffer>; readonly error: unknown }

const DEFAULT_PDF_VIEW: PdfView = { page: 1 }
const FIT_WIDTH: ZoomPreference = { kind: 'fit-width' }
const VIEWPORT_TRACK_THRESHOLDS = [0, 0.25, 0.5, 0.75, 1]

/**
 * Present a PDF with tab-local viewing preferences, SWR zero-flicker reloads, accurate center-page tracking,
 * and a collapsible slide thumbnail navigator.
 * @param props - complete bytes, framework-owned tab/store/locale seats, and main-bundle loading content.
 * @returns the PDF reader.
 */
export function PdfBody(props: PdfBodyProps & { readonly loading: ReactNode }): ReactNode {
  const { tab } = props.useTabInfo()
  const view = props.useStore(state => state.byTab[tab.id] ?? DEFAULT_PDF_VIEW)
  const data = props.content.kind === 'bytes' ? props.content.data : undefined
  const [load, setLoad] = useState<LoadState>()
  const [refreshing, setRefreshing] = useState(false)
  const [showThumbnails, setShowThumbnails] = useState(false)
  const [boxMode, setBoxMode] = useState(false)
  const [annotationCounts, setAnnotationCounts] = useState<ReadonlyMap<number, number>>(() => new Map())
  const [attempt, setAttempt] = useState(0)
  const [pageWidth, setPageWidth] = useState<number>()
  const [renderZoom, setRenderZoom] = useState(1)
  const activeSessionRef = useRef<PdfSession | undefined>(undefined)
  const pendingSessionRef = useRef<PdfSession | undefined>(undefined)
  const localScrollportRef = useRef<HTMLDivElement | null>(null)
  const sectionRef = useRef<HTMLElement | null>(null)
  const currentPageRef = useRef(view.page)
  currentPageRef.current = view.page
  const { retainTab, actions, t, ZoomViewport, zoomSurfaceClass, scrollportRef, resourceAddress } = props
  const hostFile = useMemo(() => hostFileOf(resourceAddress), [resourceAddress])
  const targetKind: 'office' | 'pdf' = /\.(?:docx?|pptx?)$/i.test(hostFile.path) ? 'office' : 'pdf'
  const targetLabel = useMemo(() => pathPartsOf(hostFile.path).name, [hostFile.path])
  const regionLabels = useMemo<RegionOverlayLabels>(() => ({
    placeholder: t('boxPlaceholder'),
    save: t('boxSave'),
    cancel: t('boxCancel'),
  }), [t])
  const preference = view.zoom ?? FIT_WIDTH
  const labels: ZoomLabels = {
    controls: t('zoomControls'), menu: t('zoomMenu'), out: t('zoomOut'), into: t('zoomIn'),
    fitWidth: t('zoomFitWidth'), value: percent => t('zoomValue', { percent }),
  }

  const handleScrollportRef = useCallback((node: HTMLDivElement | null): void => {
    localScrollportRef.current = node
    scrollportRef(node)
  }, [scrollportRef])

  const setPreference = useCallback((value: ZoomPreference): void => {
    actions.zoom(tab.id, value)
  }, [actions, tab.id])
  const retry = useCallback(() => { setAttempt(value => value + 1) }, [])

  const handleSelectPage = useCallback((page: number): void => {
    const total = load?.kind === 'loaded' ? load.document.numPages : page
    const target = Math.max(1, Math.min(page, Math.max(1, total)))
    actions.page(tab.id, target)
    const pageEl = sectionRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${target}"]`)
    if (pageEl !== null && pageEl !== undefined && typeof pageEl.scrollIntoView === 'function') {
      pageEl.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }
  }, [actions, load, tab.id])

  useEffect(() => { retainTab(tab.id, tab.signal) }, [retainTab, tab.id, tab.signal])

  useEffect(() => () => {
    const pending = pendingSessionRef.current
    pendingSessionRef.current = undefined
    const active = activeSessionRef.current
    activeSessionRef.current = undefined
    void pending?.dispose()
    if (active !== undefined && active !== pending) void active.dispose()
  }, [])

  useEffect(() => {
    if (data === undefined || tab.signal.aborted) return
    const lifetime = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, tab.signal])
    const hasSettledDocument = activeSessionRef.current !== undefined
    if (hasSettledDocument) {
      setRefreshing(true)
    } else {
      setLoad(undefined)
    }
    const session = openPdf(data, signal, (error) => {
      if (signal.aborted) return
      if (pendingSessionRef.current === session) pendingSessionRef.current = undefined
      if (activeSessionRef.current === session || activeSessionRef.current === undefined) {
        setRefreshing(false)
        setLoad({ kind: 'failed', data, error })
      }
    })
    pendingSessionRef.current = session
    void session.document.then(
      (document) => {
        if (signal.aborted) {
          void session.dispose()
          return
        }
        const previous = activeSessionRef.current
        activeSessionRef.current = session
        if (pendingSessionRef.current === session) pendingSessionRef.current = undefined
        if (previous !== undefined && previous !== session) void previous.dispose()
        if (currentPageRef.current > document.numPages && document.numPages > 0) {
          actions.page(tab.id, document.numPages)
        }
        setRefreshing(false)
        setLoad({ kind: 'loaded', data, document })
      },
      (error: unknown) => {
        if (signal.aborted) return
        if (pendingSessionRef.current === session) pendingSessionRef.current = undefined
        setRefreshing(false)
        setLoad({ kind: 'failed', data, error })
      },
    )
    return () => {
      lifetime.abort()
      if (pendingSessionRef.current === session) {
        pendingSessionRef.current = undefined
        void session.dispose()
      }
    }
  }, [actions, attempt, data, tab.id, tab.signal])

  const loadedDocument = load?.kind === 'loaded' ? load.document : undefined
  const totalPages = loadedDocument?.numPages ?? 0
  const currentPage = totalPages > 0 ? Math.max(1, Math.min(view.page, totalPages)) : 1

  // Dedicated center-viewport IntersectionObserver for accurate visible page tracking
  // separated from per-page lazy pre-render observers (`rootMargin: '100% 0px'`).
  useEffect(() => {
    const section = sectionRef.current
    if (loadedDocument === undefined || section === null || typeof IntersectionObserver === 'undefined') return
    let disposed = false
    const ratios = new Map<number, number>()
    const observer = new IntersectionObserver((entries) => {
      if (disposed) return
      for (const entry of entries) {
        const attr = (entry.target as HTMLElement).getAttribute('data-pdf-page')
        const pageNumber = attr === null ? Number.NaN : Number.parseInt(attr, 10)
        if (!Number.isFinite(pageNumber)) continue
        const ratio = entry.isIntersecting ? (entry.intersectionRatio > 0 ? entry.intersectionRatio : 1) : 0
        ratios.set(pageNumber, ratio)
      }
      let bestPage: number | undefined
      let bestRatio = 0
      for (const [pageNumber, ratio] of ratios) {
        if (ratio > bestRatio || (ratio > 0 && ratio === bestRatio && (bestPage === undefined || pageNumber < bestPage))) {
          bestRatio = ratio
          bestPage = pageNumber
        }
      }
      if (bestPage !== undefined && bestPage !== currentPageRef.current) {
        actions.page(tab.id, bestPage)
      }
    }, {
      root: localScrollportRef.current,
      rootMargin: '-25% 0px -25% 0px',
      threshold: VIEWPORT_TRACK_THRESHOLDS,
    })
    for (const node of section.querySelectorAll<HTMLElement>('[data-pdf-page]')) {
      observer.observe(node)
    }
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [actions, loadedDocument, tab.id])

  // Track per-page annotation counts so SlideNavigator thumbnails show live red badges.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onSync = (event: Event): void => {
      const detail = (event as CustomEvent<{
        readonly sessionId?: SessionId
        readonly targetPath?: string
        readonly resourceAddress?: string
        readonly items?: readonly { readonly status?: string; readonly anchor?: { readonly page?: number } }[]
      } | null>).detail
      if (detail === null || detail.sessionId !== hostFile.sessionId) return
      if (detail.targetPath !== hostFile.path && detail.resourceAddress !== resourceAddress) return
      const counts = new Map<number, number>()
      for (const item of detail.items ?? []) {
        if (item.status === 'resolved') continue
        const p = item.anchor?.page
        if (typeof p === 'number' && Number.isSafeInteger(p) && p >= 1) {
          counts.set(p, (counts.get(p) ?? 0) + 1)
        }
      }
      setAnnotationCounts(counts)
    }
    window.addEventListener('reins:review-annotations-sync', onSync)
    return () => { window.removeEventListener('reins:review-annotations-sync', onSync) }
  }, [hostFile.path, hostFile.sessionId, resourceAddress])

  // Broadcast active page metadata so right-sidebar annotation controls stay synced without manual page entry.
  useEffect(() => {
    if (totalPages <= 0 || typeof window === 'undefined') return
    const detail: PdfPageChangeDetail = { resourceAddress, page: currentPage, totalPages }
    window.dispatchEvent(new CustomEvent<PdfPageChangeDetail>(REINS_PDF_PAGE_CHANGE_EVENT, { detail }))
  }, [currentPage, resourceAddress, totalPages])

  // Allow external review-annotation focus events to jump directly to a specific slide/page.
  useEffect(() => {
    if (totalPages <= 0 || typeof window === 'undefined') return
    const onJump = (event: Event): void => {
      const detail = (event as CustomEvent<PdfJumpPageDetail | null>).detail
      if (detail === null || detail.resourceAddress !== resourceAddress) return
      if (typeof detail.page === 'number' && Number.isFinite(detail.page)) {
        handleSelectPage(detail.page)
      }
    }
    window.addEventListener(REINS_PDF_JUMP_PAGE_EVENT, onJump)
    return () => { window.removeEventListener(REINS_PDF_JUMP_PAGE_EVENT, onJump) }
  }, [handleSelectPage, resourceAddress, totalPages])

  const toggleThumbnails = useCallback((): void => { setShowThumbnails(value => !value) }, [])
  const toggleBoxMode = useCallback((): void => { setBoxMode(value => !value) }, [])

  if (data === undefined) return <p className={css.status} role="alert">{t('unsupported')}</p>
  if (load === undefined) return props.loading
  if (load.kind === 'failed') {
    return <div className={css.status} role="alert">
      <span>{failureText(load.error, t)}</span>
      <Button size="sm" onClick={retry}>{t('retry')}</Button>
    </div>
  }
  const pages = <section
    ref={sectionRef}
    className={css.body}
    data-pdf-preview=""
    data-pdf-current-page={currentPage}
    data-pdf-total-pages={totalPages}
  >
    {Array.from({ length: load.document.numPages }, (_, index) => (
      <PdfPage
        key={index}
        document={load.document}
        page={index + 1}
        totalPages={totalPages}
        requested={index === 0 || currentPage === index + 1}
        signal={tab.signal}
        onWidth={index === 0 ? setPageWidth : undefined}
        zoom={renderZoom}
        zoomSurfaceClass={zoomSurfaceClass}
        sessionId={hostFile.sessionId}
        targetPath={hostFile.path}
        targetLabel={targetLabel}
        targetKind={targetKind}
        resourceAddress={resourceAddress}
        boxMode={boxMode}
        regionLabels={regionLabels}
        t={t}
      />
    ))}
  </section>
  return <div className={css.shell}>
    <SlideNavigator
      document={load.document}
      currentPage={currentPage}
      totalPages={totalPages}
      showThumbnails={showThumbnails}
      boxMode={boxMode}
      refreshing={refreshing}
      signal={tab.signal}
      annotationCounts={annotationCounts}
      onToggleThumbnails={toggleThumbnails}
      onToggleBoxMode={toggleBoxMode}
      onSelectPage={handleSelectPage}
      t={t}
    />
    <div className={css.viewportWrap}>
      <ZoomViewport preference={preference} intrinsicWidth={pageWidth} horizontalInset={24} labels={labels}
        signal={tab.signal} scrollportRef={handleScrollportRef} onPreference={setPreference} onRenderZoom={setRenderZoom}>
        {pages}
      </ZoomViewport>
    </div>
  </div>
}

function PdfPage({
  document, page, totalPages, requested: initiallyRequested, signal, onWidth, zoom, zoomSurfaceClass,
  sessionId, targetPath, targetLabel, targetKind, resourceAddress, boxMode, regionLabels, t,
}: {
  readonly document: PdfDocument
  readonly page: number
  readonly totalPages: number
  readonly requested: boolean
  readonly signal: AbortSignal
  readonly onWidth: ((width: number) => void) | undefined
  readonly zoom: number
  readonly zoomSurfaceClass: string
  readonly sessionId: SessionId
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: 'office' | 'pdf'
  readonly resourceAddress: string
  readonly boxMode: boolean
  readonly regionLabels: RegionOverlayLabels
} & PropsLocale<'sidebarPdf'>): ReactNode {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const text = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number>()
  const [requested, setRequested] = useState(initiallyRequested)
  const [visible, setVisible] = useState(initiallyRequested)
  const renderedZoom = useRef<number>(undefined)
  const renderedDocument = useRef<PdfDocument>(undefined)
  const pendingRender = useRef(Promise.resolve())
  const textTask = useRef<ReturnType<ReturnType<typeof pdfTextRenderer>>>(undefined)
  const [state, setState] = useState<'loading' | 'ready'>('loading')
  const [failure, setFailure] = useState<{ readonly error: unknown }>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (initiallyRequested) {
      setRequested(true)
      setVisible(true)
    }
  }, [initiallyRequested])

  const retry = useCallback(() => { setAttempt(value => value + 1) }, [])
  useEffect(() => {
    // A zoomed canvas can remain visible after its narrower page wrapper has
    // scrolled out horizontally. Observe the displayed page once it is ready.
    const node = state === 'ready' ? canvas.current as HTMLCanvasElement : host.current as HTMLDivElement
    if (typeof IntersectionObserver === 'undefined') {
      setRequested(true)
      setVisible(true)
      return
    }
    let disposed = false
    const observer = new IntersectionObserver((entries) => {
      if (disposed) return
      const intersects = entries.some(entry => entry.isIntersecting)
      setVisible(intersects)
      if (!intersects) return
      setRequested(true)
    }, { rootMargin: '100% 0px' })
    observer.observe(node)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [page, state])
  useEffect(() => () => { textTask.current?.cancel() }, [])
  useEffect(() => {
    if (!requested) return
    setFailure(undefined)
    const documentChanged = renderedDocument.current !== document
    if (!documentChanged && renderedZoom.current !== undefined && (!visible || renderedZoom.current === zoom)) return
    const node = canvas.current as HTMLCanvasElement
    const lifetime = new AbortController()
    const renderSignal = AbortSignal.any([lifetime.signal, signal])
    let newText: typeof textTask.current
    if (documentChanged && textTask.current !== undefined) {
      textTask.current.cancel()
      textTask.current = undefined
    }
    // PDF.js shares a page proxy across renders; its cancelled task must finish
    // cleanup before another render starts. The displayed bitmap stays intact.
    pendingRender.current = pendingRender.current.then(async () => {
      renderSignal.throwIfAborted()
      const buffer = node.ownerDocument.createElement('canvas')
      try {
        const size = await renderPdfPage(document, page, buffer, renderSignal, window.devicePixelRatio * zoom,
          textTask.current === undefined ? (pdfPage, viewport) => {
            newText = pdfTextRenderer(text.current as HTMLDivElement)(pdfPage, viewport)
            return newText
          } : undefined)
        renderSignal.throwIfAborted()
        const context = node.getContext('2d')
        if (context === null) throw new Error('PDF canvas has no 2D context')
        node.width = buffer.width
        node.height = buffer.height
        node.style.setProperty('--pdf-page-width', `${size.width}px`)
        node.style.setProperty('--pdf-page-height', `${size.height}px`)
        context.drawImage(buffer, 0, 0)
        textTask.current ??= newText
        newText = undefined
        renderedZoom.current = zoom
        renderedDocument.current = document
        setWidth(size.width)
        onWidth?.(size.width)
        setState('ready')
      } finally {
        buffer.width = buffer.height = 0
        newText?.cancel()
      }
    }).catch((error: unknown) => { if (!renderSignal.aborted) setFailure({ error }) })
    return () => { lifetime.abort(); newText?.cancel() }
  }, [document, page, requested, visible, zoom, signal, attempt, onWidth])
  const getSnapshotSource = useCallback(async (): Promise<HTMLCanvasElement | null> => {
    const live = canvas.current
    if (live !== null && live.width > 0 && live.height > 0) return live
    const offscreen = globalThis.document.createElement('canvas')
    await renderPdfPage(document, page, offscreen, signal, 1.5)
    return offscreen
  }, [document, page, signal])

  return <div ref={host} className={css.page} data-pdf-page={page}>
    {failure === undefined && state !== 'ready' && (requested
      ? <div className={css.placeholder} role="status" aria-label={t('rendering')} />
      : <div className={css.placeholder} />)}
    {failure !== undefined && <div className={css.status} role="alert">
      <span>{failureText(failure.error, t)}</span>
      <Button size="sm" onClick={retry}>{t('retry')}</Button>
    </div>}
    <div className={`${css.surface} ${zoomSurfaceClass}`} data-document-zoom-surface
      style={{ '--document-zoom-width': `${width ?? 0}px` } as CSSProperties}
      hidden={state !== 'ready'}>
      <canvas ref={canvas} className={css.canvas} role="img" aria-label={t('pageImage', { page })} />
      <div ref={text} className={css.text} data-pdf-text />
      <RegionOverlay
        sessionId={sessionId}
        targetPath={targetPath}
        targetLabel={targetLabel}
        targetKind={targetKind}
        resourceAddress={resourceAddress}
        page={page}
        totalPages={totalPages}
        active={boxMode}
        getSnapshotSource={getSnapshotSource}
        labels={regionLabels}
      />
    </div>
  </div>
}

function failureText(error: unknown, t: PropsLocale<'sidebarPdf'>['t']): string {
  if (error instanceof PdfWorkerFailure) return t('workerFailed')
  if (error instanceof Error && error.name === 'PasswordException') return t('password')
  return t('failed', { message: error instanceof Error ? error.message : String(error) })
}
