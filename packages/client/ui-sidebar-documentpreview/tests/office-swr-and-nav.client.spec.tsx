// @vitest-environment jsdom
/** WP1 verification: OfficeBody + PdfBody SWR zero-flicker reloads, accurate center-page tracking, and SlideNavigator. */
import { useMemo, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import type { OfficeKitGeneration } from '@deepseek-ai/dsh-office-kit/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PdfDocument, renderPdfPage } from '../src/client/pdf/document.ts'
import type { openPdf } from '../src/client/pdf/runtime.ts'

const engine = vi.hoisted(() => ({ open: vi.fn<typeof openPdf>(), render: vi.fn<typeof renderPdfPage>() }))
vi.mock('../src/client/pdf/text.ts', () => ({
  pdfTextRenderer: () => () => ({ promise: Promise.resolve(), cancel: () => {} }),
}))
vi.mock('../src/client/pdf/runtime.ts', () => ({ openPdf: engine.open }))
vi.mock('../src/client/pdf/document.ts', () => ({ renderPdfPage: engine.render }))

import {
  PdfBody,
  REINS_PDF_JUMP_PAGE_EVENT,
  REINS_PDF_PAGE_CHANGE_EVENT,
  type PdfBodyProps,
  type PdfPageChangeDetail,
} from '../src/client/pdf/pdf.tsx'
import { createPdfStore, type PdfState } from '../src/client/pdf/store.ts'
import { en as pdfEn } from '../src/client/pdf/locales.ts'
import { OfficeBody, type OfficeBodyProps } from '../src/client/office/OfficeBody.tsx'
import { createOfficeStore, type OfficeState } from '../src/client/office/store.ts'
import { officeFace } from '../src/client/office/face.ts'
import { en as officeEn } from '../src/client/office/locales.ts'
import type { ReadOfficeDocument } from '../src/client/office/cache.ts'
import { LoadingIndicator } from '../src/client/LoadingIndicator.tsx'
import { ZoomViewport, zoomSurfaceClass } from '../src/client/zoom/ZoomViewport.tsx'

const loads: Array<{
  deferred: ReturnType<typeof Promise.withResolvers<PdfDocument>>
  dispose: ReturnType<typeof vi.fn>
}> = []

class DualObserverStub {
  static instances: DualObserverStub[] = []
  readonly observed = new Set<Element>()
  readonly options: IntersectionObserverInit | undefined
  constructor(private readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.options = options
    DualObserverStub.instances.push(this)
  }
  observe(el: Element): void { this.observed.add(el) }
  unobserve(el: Element): void { this.observed.delete(el) }
  disconnect(): void { this.observed.clear() }
  takeRecords(): IntersectionObserverEntry[] { return [] }
  emit(entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>): void {
    this.callback(entries as IntersectionObserverEntry[], this as never)
  }
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(240)
  const context: Pick<CanvasRenderingContext2D, 'drawImage'> = { drawImage: () => {} }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as CanvasRenderingContext2D)
  loads.length = 0
  DualObserverStub.instances = []
  engine.open.mockReset().mockImplementation(() => {
    const deferred = Promise.withResolvers<PdfDocument>()
    const dispose = vi.fn(async () => {})
    loads.push({ deferred, dispose })
    return { document: deferred.promise, dispose }
  })
  engine.render.mockReset().mockImplementation(async (_doc, _page, canvas, _signal, ratio) => {
    canvas.width = Math.max(1, Math.round(160 * ratio))
    canvas.height = Math.max(1, Math.round(90 * ratio))
    return { width: 160, height: 90 }
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const makeDoc = (numPages: number): PdfDocument => ({ numPages, getPage: vi.fn() })

describe('WP1 Office SWR + PDF SWR + SlideNavigator', () => {
  it('retains settled Office PDF across revision reload without flashing LoadingIndicator', async () => {
    const office = createOfficeStore().create()
    const tabId = 'office-tab' as TabId
    const controller = new AbortController()
    const pending: Array<ReturnType<typeof Promise.withResolvers<Awaited<ReturnType<ReadOfficeDocument>>>>> = []
    const read: ReadOfficeDocument = () => {
      const d = Promise.withResolvers<Awaited<ReturnType<ReadOfficeDocument>>>()
      pending.push(d)
      return d.promise
    }
    const injected = officeFace(read, err => err.message)('sess-1' as SessionId, office.actions)

    function useOffice<T>(selector: (state: OfficeState) => T): T {
      return selector(useSyncExternalStore(l => office.subscribe(l), () => office.getSnapshot()))
    }

    function View({ revision }: { readonly revision: number }) {
      const props = {
        resourceAddress: 'dsh-resource://file/session/sess-1/deck.pptx',
        content: { kind: 'renderer', revision, loaded: vi.fn(), failed: vi.fn(), reload: vi.fn() },
        wrap: false,
        scrollportRef: vi.fn(),
        addResource: vi.fn(),
        setResources: vi.fn(),
        useTabInfo: () => ({ tab: { id: tabId, signal: controller.signal, visible: true } }),
        useStore: useOffice,
        actions: office.actions,
        ...injected,
        retainTab: vi.fn(),
        t: makeTranslate(officeEn),
        renderSlot: (name: string, child: { content: { kind: string; data?: Uint8Array } }, opts?: { fallback?: React.ReactNode }) => {
          if (name === 'sidebar.right.tab.document.office.native') return opts?.fallback ?? null
          return <div data-rendered-pdf="">{child.content.data ? new TextDecoder().decode(child.content.data) : ''}</div>
        },
      } as never as OfficeBodyProps
      return <OfficeBody {...props} />
    }

    const view = render(<View revision={1} />)
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe(officeEn.loading)

    await act(async () => {
      pending[0]!.resolve({
        ok: true,
        value: {
          absolutePath: '/ws/deck.pptx',
          version: 'v1',
          offset: 0,
          eof: true,
          missingFonts: [],
          generation: 'g1' as OfficeKitGeneration,
          data: new TextEncoder().encode('DECK-V1'),
        },
      })
    })
    expect(screen.getByText('DECK-V1')).toBeTruthy()

    // Trigger revision 2: previous DECK-V1 must remain visible with subtle updating banner (no full-screen loading).
    view.rerender(<View revision={2} />)
    expect(screen.getByText('DECK-V1')).toBeTruthy()
    expect(screen.getByText(officeEn.updatingPreview)).toBeTruthy()
    expect(view.container.querySelector('[data-document-loading]')).toBeNull()

    // Once revision 2 settles, swap cleanly to DECK-V2.
    await act(async () => {
      pending[1]!.resolve({
        ok: true,
        value: {
          absolutePath: '/ws/deck.pptx',
          version: 'v2',
          offset: 0,
          eof: true,
          missingFonts: [],
          generation: 'g1' as OfficeKitGeneration,
          data: new TextEncoder().encode('DECK-V2'),
        },
      })
    })
    expect(screen.getByText('DECK-V2')).toBeTruthy()
    expect(screen.queryByText(officeEn.updatingPreview)).toBeNull()
  })

  it('keeps PdfBody mounted without blank flash on SWR data swap, clamps page, and supports SlideNavigator', async () => {
    vi.stubGlobal('IntersectionObserver', DualObserverStub)
    const store = createPdfStore().create()
    const tabId = 'pdf-swr-tab' as TabId
    const controller = new AbortController()
    const address = 'dsh-resource://file/session/s1/slides.pptx'
    const pageEvents: PdfPageChangeDetail[] = []
    const onPageEvent = (e: Event): void => {
      pageEvents.push((e as CustomEvent<PdfPageChangeDetail>).detail)
    }
    window.addEventListener(REINS_PDF_PAGE_CHANGE_EVENT, onPageEvent)

    function useStore<T>(selector: (state: PdfState) => T): T {
      return selector(useSyncExternalStore(l => store.subscribe(l), () => store.getSnapshot()))
    }

    function View({ label }: { readonly label: string }) {
      const bytes = useMemo(() => new TextEncoder().encode(label), [label])
      const props = {
        resourceAddress: address,
        content: { kind: 'bytes', data: bytes },
        wrap: false,
        useTabInfo: () => ({ tab: { id: tabId, signal: controller.signal } }),
        useStore,
        actions: store.actions,
        retainTab: vi.fn(),
        t: makeTranslate(pdfEn),
      } as never as PdfBodyProps
      return (
        <PdfBody
          {...props}
          loading={<LoadingIndicator label={pdfEn.loading} />}
          scrollportRef={vi.fn()}
          ZoomViewport={ZoomViewport}
          zoomSurfaceClass={zoomSurfaceClass}
        />
      )
    }

    const view = render(<View label="v1" />)
    await act(async () => { loads[0]!.deferred.resolve(makeDoc(5)) })
    expect(screen.getByText('Page 1 of 5')).toBeTruthy()

    // Center-viewport observer picks page 4 when it has highest intersection ratio.
    const page3 = view.container.querySelector('[data-pdf-page="3"]') as HTMLElement
    const page4 = view.container.querySelector('[data-pdf-page="4"]') as HTMLElement
    const viewportObserver = DualObserverStub.instances.find(i => i.options?.rootMargin === '-25% 0px -25% 0px')!
    await act(async () => {
      viewportObserver.emit([
        { target: page3, isIntersecting: true, intersectionRatio: 0.25 },
        { target: page4, isIntersecting: true, intersectionRatio: 0.75 },
      ])
    })
    expect(store.getSnapshot().byTab[tabId]?.page).toBe(4)
    expect(screen.getByText('Page 4 of 5')).toBeTruthy()
    expect(pageEvents.at(-1)).toEqual({ resourceAddress: address, page: 4, totalPages: 5 })

    // Open thumbnail strip and jump to page 2.
    fireEvent.click(view.container.querySelector('[data-pdf-thumbnails-toggle]')!)
    expect(view.container.querySelector('[data-pdf-thumbnail-strip]')).not.toBeNull()
    fireEvent.click(view.container.querySelector('[data-slide-thumb-page="2"]')!)
    expect(store.getSnapshot().byTab[tabId]?.page).toBe(2)

    // Jump via external event to page 5.
    act(() => {
      window.dispatchEvent(new CustomEvent(REINS_PDF_JUMP_PAGE_EVENT, {
        detail: { resourceAddress: address, page: 5 },
      }))
    })
    expect(store.getSnapshot().byTab[tabId]?.page).toBe(5)

    // SWR data swap from 5 pages -> 3 pages: while v2 loads, v1 stays visible with zero LoadingIndicator,
    // old session is NOT disposed yet; once v2 resolves, old session disposes and page clamps 5 -> 3.
    view.rerender(<View label="v2" />)
    expect(view.container.querySelector('[data-document-loading]')).toBeNull()
    expect(view.container.querySelector('[data-pdf-refreshing]')).not.toBeNull()
    expect(loads[0]!.dispose).not.toHaveBeenCalled()

    await act(async () => { loads[1]!.deferred.resolve(makeDoc(3)) })
    expect(loads[0]!.dispose).toHaveBeenCalledOnce()
    expect(view.container.querySelector('[data-pdf-refreshing]')).toBeNull()
    expect(store.getSnapshot().byTab[tabId]?.page).toBe(3)
    expect(screen.getByText('Page 3 of 3')).toBeTruthy()

    window.removeEventListener(REINS_PDF_PAGE_CHANGE_EVENT, onPageEvent)
  })
})
