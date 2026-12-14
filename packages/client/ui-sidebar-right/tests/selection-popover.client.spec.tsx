// @vitest-environment jsdom
/** WP2 UI tests: Codex-style inline selection popover, highlight badge editing, auto PDF page sync, and reverse focus. */
import { useRef, useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, contextMenuHook, makeTranslate, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  createReviewAnnotationsService,
  type ReviewAnnotationItem,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { AnnotationBar } from '../src/client/annotations/AnnotationBar.tsx'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

const SESSION_ID = brandString<SessionId>('sess-wp2')

const unused = (): never => { throw new Error('Isolated AnnotationBar test does not consume framework hooks') }
const standardProps: GlobalStandardProps & SessionStandardProps = {
  sessionId: SESSION_ID, useSession: unused, useProjection: unused, useConversation: unused,
  useInput: unused, useChat: unused, useTrajectory: unused,
  usePanelInfo: unused, useSessions: unused, useSessionStatus: unused,
  useSessionRetainInfo: unused, useResource: unused, useWorkspaces: unused,
  ...allowAllAccess,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(),
  ...themeHooks(),
  inputActions: {
    insertQuote: () => false, captureInsertion: unused, insertText: unused, setDraft: unused, persistDraft: unused,
    addAttachments: unused, removeAttachment: unused, pruneAttachments: unused, submit: unused,
  },
}

function renderPreviewHarness(options: {
  readonly targetKind?: 'markdown' | 'office' | 'pdf'
  readonly currentPage?: number
  readonly totalPages?: number
} = {}) {
  const service = createReviewAnnotationsService(undefined)
  const store = service.storeFor(SESSION_ID)
  function useAnnotations<T>(selector: (list: readonly ReviewAnnotationItem[]) => T): T {
    return selector(useSyncExternalStore(l => store.subscribe(l), () => store.getSnapshot()))
  }

  function Harness() {
    const containerRef = useRef<HTMLDivElement | null>(null)
    return (
      <div>
        <div ref={containerRef} data-preview-body="">
          <h2>Executive Summary</h2>
          <p data-para="">Quarterly ARR grew 42% year over year across enterprise accounts.</p>
        </div>
        <AnnotationBar
          {...standardProps}
          targetPath="/workspace/proposal.md"
          targetLabel="proposal.md"
          targetKind={options.targetKind ?? 'markdown'}
          resourceAddress="dsh-resource://file/session/sess-wp2/proposal.md"
          containerRef={containerRef}
          {...(options.currentPage === undefined ? {} : { currentPage: options.currentPage })}
          {...(options.totalPages === undefined ? {} : { totalPages: options.totalPages })}
          available={true}
          eventName={service.eventName}
          focusEventName={service.focusEventName}
          formatAnchor={(anchor, lang) => service.formatAnchor(anchor, lang)}
          useAnnotations={useAnnotations}
          addAnnotation={(input) => { service.add(SESSION_ID, input) }}
          updateAnnotation={(id, comment) => { service.update(SESSION_ID, id, comment) }}
          removeAnnotation={(id) => { service.remove(SESSION_ID, id) }}
          resolveAnnotation={(id) => { service.resolve(SESSION_ID, id) }}
          reopenAnnotation={(id, comment) => { service.reopenAsDraft(SESSION_ID, id, comment) }}
          focusAnnotation={(id) => { service.focus(SESSION_ID, id) }}
          t={makeTranslate(en)}
          renderFactorySlot={() => null}
          useFactorySlot={unused}
        />
      </div>
    )
  }

  const view = render(<Harness />)
  return { view, service }
}

describe('WP2 SelectionCommentPopover and AnnotationBar', () => {
  it('opens an inline pill on text selection, locks highlight while typing, saves annotation, edits via badge, and pulses on focus', async () => {
    const { view, service } = renderPreviewHarness()
    const para = view.container.querySelector('[data-para]')!
    const textNode = para.firstChild as Text
    const range = document.createRange()
    range.setStart(textNode, 10)
    range.setEnd(textNode, 22) // "ARR grew 42%"
    const fakeRect = { top: 120, left: 80, width: 100, height: 18, right: 180, bottom: 138, x: 80, y: 120, toJSON: () => ({}) } as DOMRect
    const origRectsDesc = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
    const origBoxDesc = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
    Object.defineProperty(Range.prototype, 'getClientRects', { value: () => [fakeRect], configurable: true, writable: true })
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { value: () => fakeRect, configurable: true, writable: true })
    try {
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)

      fireEvent.mouseUp(view.container.querySelector('[data-preview-body]')!)

      const pill = document.body.querySelector('[data-selection-comment-pill]') as HTMLButtonElement
      expect(pill).not.toBeNull()
      fireEvent.click(pill)

      // Selection lock overlay remains visible while user types in the inline textarea.
      expect(document.body.querySelector('[data-selection-lock]')).not.toBeNull()
      const dialog = document.body.querySelector('[data-selection-comment-popover]')!
      const textarea = dialog.querySelector('textarea')!
      fireEvent.change(textarea, { target: { value: 'Verify Q4 figure against finance sheet' } })
      fireEvent.keyDown(textarea, { key: 'Enter' })

      const saved = service.list(SESSION_ID)
      expect(saved).toHaveLength(1)
      expect(saved[0]?.anchor).toMatchObject({
        kind: 'text-selection',
        quote: 'ARR grew 42%',
        section: 'Executive Summary',
      })
      expect(saved[0]?.comment).toBe('Verify Q4 figure against finance sheet')

      // Persistent badge #1 appears; clicking opens in-place edit popover.
      const badge = document.body.querySelector(`[data-annotation-badge="${saved[0]!.id}"]`) as HTMLButtonElement
      expect(badge).not.toBeNull()
      expect(badge.textContent).toBe('#1')
      fireEvent.click(badge)

      const editDialog = document.body.querySelector(`[data-annotation-edit-popover="${saved[0]!.id}"]`)!
      const editArea = editDialog.querySelector('textarea')!
      fireEvent.change(editArea, { target: { value: 'Updated finance verification note' } })
      fireEvent.keyDown(editArea, { key: 'Enter' })
      expect(service.list(SESSION_ID)[0]?.comment).toBe('Updated finance verification note')

      // Reverse focus event triggers smooth scrollIntoView + pulse overlay.
      const scrollSpy = vi.fn()
      para.scrollIntoView = scrollSpy
      act(() => {
        service.focus(SESSION_ID, saved[0]!.id)
      })
      expect(scrollSpy).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
      expect(document.body.querySelector('[data-annotation-pulse]')).not.toBeNull()
    } finally {
      if (origRectsDesc !== undefined) Object.defineProperty(Range.prototype, 'getClientRects', origRectsDesc)
      else Reflect.deleteProperty(Range.prototype, 'getClientRects')
      if (origBoxDesc !== undefined) Object.defineProperty(Range.prototype, 'getBoundingClientRect', origBoxDesc)
      else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    }
  })

  it('auto-syncs PDF/Office active page without showing manual numeric page input', () => {
    const { view, service } = renderPreviewHarness({
      targetKind: 'office',
      currentPage: 4,
      totalPages: 12,
    })
    fireEvent.click(screen.getByRole('button', { name: en['annotation.add'] }))
    expect(view.container.querySelector('input[type="number"]')).toBeNull()
    const textarea = view.container.querySelector('textarea')!
    fireEvent.change(textarea, { target: { value: 'Tighten slide 4 chart title' } })
    fireEvent.click(screen.getByRole('button', { name: en['annotation.save'] }))
    expect(service.list(SESSION_ID)[0]?.anchor).toEqual({
      kind: 'page',
      page: 4,
      totalPages: 12,
    })
  })
})
