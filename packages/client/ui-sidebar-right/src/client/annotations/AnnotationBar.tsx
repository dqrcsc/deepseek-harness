/**
 * Thin right-sidebar footer bar allowing users to attach anchored review notes
 * to any previewed document, spreadsheet, PDF/PPT deck, HTML report, Plan, or diff.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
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
import css from './AnnotationBar.module.css'

/** Caller-supplied target identity and anchor extraction callback for one preview surface. */
export interface AnnotationBarInput {
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  readonly defaultAnchor?: ReviewAnnotationAnchor
  /** Read currently highlighted text inside this preview surface, if any. */
  readonly getSelectionText?: () => string
}

/** Session-bound service face supplied by `ui-sidebar-right` when `reviewAnnotations` is active. */
export interface AnnotationBarInjected {
  readonly hooks: {
    readonly annotations: ObservableSnapshot<readonly ReviewAnnotationItem[]>
  }
  readonly available: boolean
  readonly eventName: string
  readonly formatAnchor: (anchor: ReviewAnnotationAnchor, lang?: string) => string
  readonly addAnnotation: (input: AddReviewAnnotationInput) => void
  readonly removeAnnotation: (id: string) => void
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

function initialAnchorFor(kind: ReviewAnnotationTargetKind, fallback?: ReviewAnnotationAnchor): ReviewAnnotationAnchor {
  if (fallback !== undefined) return fallback
  if (kind === 'pdf' || kind === 'office') return { kind: 'page', page: 1 }
  if (kind === 'excel') return { kind: 'sheet', sheet: 'Sheet1' }
  return { kind: 'document' }
}

/**
 * Compact annotation bar bound to one preview target via `sidebar.preview.annotationBar`.
 * @param props - target identity, session annotation store, add/remove callbacks, and locale copy.
 * @returns footer strip for capturing anchored review comments, or null when unavailable.
 */
export function AnnotationBar({
  sessionId,
  targetPath,
  targetLabel,
  targetKind,
  defaultAnchor,
  getSelectionText,
  available,
  eventName,
  formatAnchor,
  useAnnotations,
  addAnnotation,
  removeAnnotation,
  t,
}: FactoryComponentPropsOf<'sidebar.preview.annotationBar'>): ReactNode {
  const allItems = useAnnotations(list => list)
  const items = useMemo(
    () => allItems.filter(item => item.targetKind === targetKind && item.targetPath === targetPath),
    [allItems, targetKind, targetPath],
  )
  const [composing, setComposing] = useState(false)
  const [showList, setShowList] = useState(false)
  const [anchor, setAnchor] = useState<ReviewAnnotationAnchor>(() => initialAnchorFor(targetKind, defaultAnchor))
  const [comment, setComment] = useState('')
  const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'

  useEffect(() => {
    setAnchor(initialAnchorFor(targetKind, defaultAnchor))
  }, [targetPath, targetKind, defaultAnchor])

  useEffect(() => {
    const onExternalRequest = (event: Event): void => {
      const detail = (event as CustomEvent<AddAnnotationEventDetail | null>).detail
      if (detail === null || detail.targetPath !== targetPath) return
      if (detail.sessionId !== undefined && detail.sessionId !== sessionId) return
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
      setAnchor({ kind: 'text-selection', quote: selected })
    } else if (!composing) {
      setAnchor(initialAnchorFor(targetKind, defaultAnchor))
    }
    setComposing(true)
  }

  const captureSelection = (): void => {
    const selected = getSelectionText?.().trim() ?? ''
    if (selected !== '') {
      setAnchor({ kind: 'text-selection', quote: selected })
    }
  }

  const submit = (): void => {
    if (comment.trim() === '') return
    addAnnotation({
      targetPath,
      targetLabel,
      targetKind,
      anchor,
      comment,
    })
    setComment('')
    setComposing(false)
  }

  const supportsSelection = targetKind === 'markdown' || targetKind === 'plan' || targetKind === 'code' || targetKind === 'document'

  return (
    <div className={css.bar} data-preview-annotation-bar={targetKind}>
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
            {(targetKind === 'pdf' || targetKind === 'office') && (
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
            <li key={item.id} className={css.item}>
              <div className={css.itemBody}>
                <span className={css.anchorBadge}>{formatAnchor(item.anchor, lang)}</span>
                <p className={css.itemComment}>{item.comment}</p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => { removeAnnotation(item.id) }}>
                {t('annotation.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
