/**
 * Thin right-sidebar footer bar allowing users to attach anchored review notes
 * to any previewed document, spreadsheet, PDF/PPT deck, HTML report, image, Plan, or diff,
 * paired with Codex-style inline selection comments and bidirectional anchor focusing.
 */
import { useEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import clsx from 'clsx'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  AddAnnotationEventDetail,
  AddReviewAnnotationInput,
  ReviewAnnotationAnchor,
  ReviewAnnotationItem,
  ReviewAnnotationTargetKind,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SelectionCommentPopover } from './SelectionCommentPopover.tsx'
import css from './AnnotationBar.module.css'

/** Caller-supplied target identity and anchor extraction callback for one preview surface. */
export interface AnnotationBarInput {
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  /** Optional right-sidebar resource URI used to reveal or reopen the tab on reverse focus. */
  readonly resourceAddress?: string
  readonly defaultAnchor?: ReviewAnnotationAnchor
  /** Read currently highlighted text inside this preview surface, if any. */
  readonly getSelectionText?: () => string
  /** Optional preview body container ref enabling Codex-style inline selection popovers and persistent highlights. */
  readonly containerRef?: RefObject<HTMLElement | null>
  /** Live 1-based visible page number synced automatically from PDF/Office previewers. */
  readonly currentPage?: number
  /** Total page count synced automatically from PDF/Office previewers. */
  readonly totalPages?: number
}

/** Session-bound service face supplied by `ui-sidebar-right` when `reviewAnnotations` is active. */
export interface AnnotationBarInjected {
  readonly hooks: {
    readonly annotations: ObservableSnapshot<readonly ReviewAnnotationItem[]>
  }
  readonly available: boolean
  readonly eventName: string
  readonly focusEventName: string
  readonly formatAnchor: (anchor: ReviewAnnotationAnchor, lang?: string) => string
  readonly addAnnotation: (input: AddReviewAnnotationInput) => void
  readonly updateAnnotation: (id: string, comment: string) => void
  readonly removeAnnotation: (id: string) => void
  readonly resolveAnnotation: (id: string) => void
  readonly reopenAnnotation: (id: string, comment?: string) => void
  readonly focusAnnotation: (id: string) => void
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    /** Compact annotation bar rendered below preview bodies (document, diff, or plan). */
    'sidebar.preview.annotationBar': {
      scope: 'session'
      props: AnnotationBarInput
      locale: 'sidebarRight'
      inject: AnnotationBarInjected
    }
  }
}

function initialAnchorFor(
  kind: ReviewAnnotationTargetKind,
  fallback?: ReviewAnnotationAnchor,
  currentPage?: number,
  totalPages?: number,
): ReviewAnnotationAnchor {
  if (fallback !== undefined) return fallback
  if (kind === 'pdf' || kind === 'office') {
    return {
      kind: 'page',
      page: currentPage ?? 1,
      ...(totalPages !== undefined && totalPages >= 1 ? { totalPages } : {}),
    }
  }
  if (kind === 'excel') return { kind: 'sheet', sheet: 'Sheet1' }
  return { kind: 'document' }
}

/**
 * Compact annotation bar bound to one preview target via `sidebar.preview.annotationBar`.
 * @param props - target identity, session annotation store, add/remove/focus callbacks, and locale copy.
 * @returns footer strip for capturing anchored review comments plus inline selection overlay, or null when unavailable.
 */
export function AnnotationBar({
  sessionId,
  targetPath,
  targetLabel,
  targetKind,
  resourceAddress,
  defaultAnchor,
  getSelectionText,
  containerRef,
  currentPage,
  totalPages,
  available,
  eventName,
  focusEventName,
  formatAnchor,
  useAnnotations,
  addAnnotation,
  updateAnnotation,
  removeAnnotation,
  resolveAnnotation,
  reopenAnnotation,
  focusAnnotation,
  t,
}: FactoryComponentPropsOf<'sidebar.preview.annotationBar'>): ReactNode {
  const allItems = useAnnotations(list => list)
  const items = useMemo(
    () => allItems.filter(item => item.status !== 'resolved' && item.targetKind === targetKind && item.targetPath === targetPath),
    [allItems, targetKind, targetPath],
  )
  const [composing, setComposing] = useState(false)
  const [showList, setShowList] = useState(false)
  const [anchor, setAnchor] = useState<ReviewAnnotationAnchor>(
    () => initialAnchorFor(targetKind, defaultAnchor, currentPage, totalPages),
  )
  const [comment, setComment] = useState('')
  const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'

  useEffect(() => {
    setAnchor(initialAnchorFor(targetKind, defaultAnchor, currentPage, totalPages))
  }, [targetPath, targetKind, defaultAnchor, currentPage, totalPages])

  // Broadcast target-scoped annotations so decoupled preview overlays (e.g. RegionOverlay) can render marks without cross-plugin imports.
  useEffect(() => {
    if (typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent('reins:review-annotations-sync', {
      detail: { sessionId, targetPath, targetKind, resourceAddress, items },
    }))
  }, [items, resourceAddress, sessionId, targetKind, targetPath])

  useEffect(() => {
    const onExternalRequest = (event: Event): void => {
      const detail = (event as CustomEvent<AddAnnotationEventDetail | null>).detail
      if (detail === null || detail.targetPath !== targetPath) return
      if (detail.sessionId !== undefined && detail.sessionId !== sessionId) return
      // Direct-save events carrying a comment are handled by ReviewAnnotationsService in ui-conversation.
      if (detail.comment !== undefined && detail.comment.trim() !== '') return
      setAnchor(detail.anchor)
      setComposing(true)
    }
    window.addEventListener(eventName, onExternalRequest)
    return () => { window.removeEventListener(eventName, onExternalRequest) }
  }, [eventName, sessionId, targetPath])

  if (!available) return null

  const openComposer = (): void => {
    const selected = getSelectionText?.().trim() ?? ''
    if (selected !== '') {
      setAnchor({
        kind: 'text-selection',
        quote: selected,
        ...(currentPage !== undefined && (targetKind === 'pdf' || targetKind === 'office')
          ? { page: currentPage, ...(totalPages !== undefined ? { totalPages } : {}) }
          : {}),
      })
    } else if (!composing) {
      setAnchor(initialAnchorFor(targetKind, defaultAnchor, currentPage, totalPages))
    }
    setComposing(true)
  }

  const captureSelection = (): void => {
    const selected = getSelectionText?.().trim() ?? ''
    if (selected !== '') {
      setAnchor({
        kind: 'text-selection',
        quote: selected,
        ...(currentPage !== undefined && (targetKind === 'pdf' || targetKind === 'office')
          ? { page: currentPage, ...(totalPages !== undefined ? { totalPages } : {}) }
          : {}),
      })
    }
  }

  const submit = (): void => {
    if (comment.trim() === '') return
    addAnnotation({
      targetPath,
      targetLabel,
      targetKind,
      ...(resourceAddress === undefined ? {} : { resourceAddress }),
      anchor,
      comment,
    })
    setComment('')
    setComposing(false)
  }

  const supportsSelection = targetKind === 'markdown'
    || targetKind === 'plan'
    || targetKind === 'code'
    || targetKind === 'document'
    || targetKind === 'pdf'
    || targetKind === 'office'
  const hasAutoPage = (targetKind === 'pdf' || targetKind === 'office') && currentPage !== undefined

  return (
    <div className={css.bar} data-preview-annotation-bar={targetKind}>
      {containerRef !== undefined && (
        <SelectionCommentPopover
          sessionId={sessionId}
          targetPath={targetPath}
          targetLabel={targetLabel}
          targetKind={targetKind}
          {...(resourceAddress === undefined ? {} : { resourceAddress })}
          containerRef={containerRef}
          items={items}
          focusEventName={focusEventName}
          onAdd={addAnnotation}
          onUpdate={updateAnnotation}
          onRemove={removeAnnotation}
          onResolve={resolveAnnotation}
          onReopen={reopenAnnotation}
          t={t}
        />
      )}

      <div className={css.summaryRow}>
        <div className={css.leftGroup}>
          <Button size="sm" variant="outline" onClick={openComposer}>
            {t('annotation.add')}
          </Button>
          {items.length > 0 && (
            <button
              type="button"
              className={clsx(css.countPill, showList && css.countPillActive)}
              aria-expanded={showList}
              onClick={() => { setShowList(open => !open) }}
            >
              {t('annotation.fileCount', { count: items.length })}
            </button>
          )}
        </div>
      </div>

      {composing && (
        <div className={css.composer}>
          <div className={css.anchorRow}>
            <span className={css.anchorBadge} title={formatAnchor(anchor, lang)}>
              {formatAnchor(anchor, lang)}
            </span>
            {supportsSelection && (
              <Button size="sm" variant="ghost" onClick={captureSelection}>
                {t('annotation.quoteSelection')}
              </Button>
            )}
            {(targetKind === 'pdf' || targetKind === 'office') && !hasAutoPage && (
              <label>
                {t('annotation.pageLabel')}
                <input
                  type="number"
                  min={1}
                  className={css.anchorInput}
                  value={anchor.kind === 'page' ? anchor.page : 1}
                  onChange={(e) => {
                    const page = Math.max(1, Number.parseInt(e.target.value, 10) || 1)
                    setAnchor(prev => ({
                      kind: 'page',
                      page,
                      ...(prev.kind === 'page' && prev.totalPages !== undefined ? { totalPages: prev.totalPages } : {}),
                    }))
                  }}
                />
              </label>
            )}
            {targetKind === 'excel' && (
              <>
                <input
                  type="text"
                  className={css.anchorInput}
                  placeholder={t('annotation.sheetPlaceholder')}
                  value={anchor.kind === 'sheet' ? anchor.sheet : 'Sheet1'}
                  onChange={(e) => {
                    const sheet = e.target.value
                    setAnchor(prev => ({
                      kind: 'sheet',
                      sheet,
                      ...(prev.kind === 'sheet' && prev.range !== undefined ? { range: prev.range } : {}),
                    }))
                  }}
                />
                <input
                  type="text"
                  className={clsx(css.anchorInput, css.anchorInputWide)}
                  placeholder={t('annotation.rangePlaceholder')}
                  value={anchor.kind === 'sheet' ? (anchor.range ?? '') : ''}
                  onChange={(e) => {
                    const range = e.target.value
                    setAnchor(prev => ({
                      kind: 'sheet',
                      sheet: prev.kind === 'sheet' ? prev.sheet : 'Sheet1',
                      ...(range.trim() !== '' ? { range } : {}),
                    }))
                  }}
                />
              </>
            )}
            {targetKind === 'html' && (
              <input
                type="text"
                className={clsx(css.anchorInput, css.anchorInputWide)}
                placeholder={t('annotation.areaPlaceholder')}
                value={anchor.kind === 'document' ? (anchor.area ?? '') : ''}
                onChange={(e) => {
                  const area = e.target.value
                  setAnchor(area.trim() !== '' ? { kind: 'document', area } : { kind: 'document' })
                }}
              />
            )}
          </div>
          <textarea
            className={css.textarea}
            placeholder={t('annotation.placeholder')}
            value={comment}
            onChange={(e) => { setComment(e.target.value) }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                submit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setComposing(false)
              }
            }}
          />
          <div className={css.composerActions}>
            <Button size="sm" variant="ghost" onClick={() => { setComposing(false) }}>
              {t('annotation.cancel')}
            </Button>
            <Button size="sm" variant="primary" disabled={comment.trim() === ''} onClick={submit}>
              {t('annotation.save')}
            </Button>
          </div>
        </div>
      )}

      {showList && items.length > 0 && (
        <ul className={css.itemList}>
          {items.map(item => (
            <li key={item.id} className={clsx(css.item, item.status === 'sent' && css.itemSent)}>
              <div className={css.itemBody}>
                <div className={css.itemHead}>
                  <button
                    type="button"
                    className={css.anchorButton}
                    title={t('annotation.locate')}
                    onClick={() => { focusAnnotation(item.id) }}
                  >
                    <span className={css.anchorBadge}>{formatAnchor(item.anchor, lang)}</span>
                  </button>
                  {item.status === 'sent' && (
                    <span className={css.statusChip}>{t('annotation.sentStatus')}</span>
                  )}
                </div>
                <p className={css.itemComment}>{item.comment}</p>
              </div>
              <div className={css.itemControls}>
                {item.status === 'sent' ? (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => { resolveAnnotation(item.id) }}>
                      {t('annotation.markResolved')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => { reopenAnnotation(item.id) }}>
                      {t('annotation.followUp')}
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => { removeAnnotation(item.id) }}>
                    {t('annotation.remove')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
