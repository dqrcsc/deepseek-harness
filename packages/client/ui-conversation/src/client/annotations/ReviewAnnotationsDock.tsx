/**
 * Composer dock summarizing buffered cross-file artifact review annotations
 * with inline edit/delete and one-click insertion or direct submission to the Agent.
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from '../locales.ts'
import {
  composeDraftWithAnnotations,
  formatReviewAnchor,
  type ReviewAnnotationItem,
  type ReviewAnnotationsService,
} from './store.ts'
import css from './ReviewAnnotationsDock.module.css'

/** Injected face for {@link ReviewAnnotationsDock}. */
export interface ReviewAnnotationsDockInjected {
  readonly hooks: {
    readonly annotations: ObservableSnapshot<readonly ReviewAnnotationItem[]>
  }
  readonly updateAnnotation: (id: string, comment: string) => void
  readonly removeAnnotation: (id: string) => void
  readonly clearAnnotations: () => void
  readonly sendAnnotations: (items: readonly ReviewAnnotationItem[], submitImmediately: boolean) => void
}

/** Composed props for {@link ReviewAnnotationsDock}. */
export type ReviewAnnotationsDockProps =
  & PropsRuntime<'conversation.input.dock'>
  & InjectFace<ReviewAnnotationsDockInjected>
  & PropsLocale<'conversation'>

/**
 * Compact dock above the Composer surfacing accumulated review annotations across open artifacts.
 * @param props - dock runtime, annotation snapshot hook, edit/send handlers, and locale copy.
 * @returns dock strip when annotations exist, otherwise null.
 */
export function ReviewAnnotationsDock({
  useAnnotations,
  updateAnnotation,
  removeAnnotation,
  clearAnnotations,
  sendAnnotations,
  t,
}: ReviewAnnotationsDockProps): ReactNode {
  const items = useAnnotations(list => list)
  const [expanded, setExpanded] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'

  const fileCount = useMemo(() => new Set(items.map(item => `${item.targetKind}:${item.targetPath}`)).size, [items])
  if (items.length === 0) return null

  const saveEdit = (): void => {
    if (editingId === null || editingText.trim() === '') return
    updateAnnotation(editingId, editingText)
    setEditingId(null)
    setEditingText('')
  }

  return (
    <section className={css.root} data-review-annotations-dock="" aria-label={t('annotations.dockTitle')}>
      <div className={css.header}>
        <button
          type="button"
          className={css.toggle}
          aria-expanded={expanded}
          onClick={() => { setExpanded(open => !open) }}
        >
          <span className={css.badge}>{items.length}</span>
          <span className={css.summary}>
            {t('annotations.dockSummary', { count: items.length, files: fileCount })}
          </span>
          {expanded ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronUpOutlineRegular size={14} />}
        </button>
        <div className={css.actions}>
          <Button size="sm" variant="ghost" onClick={clearAnnotations}>
            {t('annotations.clear')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => { sendAnnotations(items, false) }}>
            {t('annotations.insertDraft')}
          </Button>
          <Button size="sm" variant="primary" onClick={() => { sendAnnotations(items, true) }}>
            {t('annotations.sendAll')}
          </Button>
        </div>
      </div>
      {expanded && (
        <ul className={css.list}>
          {items.map(item => (
            <li key={item.id} className={css.item} data-annotation-id={item.id}>
              <div className={css.itemMain}>
                <div className={css.itemMeta}>
                  <span className={css.targetTag}>{item.targetLabel}</span>
                  <span className={css.anchorTag} title={formatReviewAnchor(item.anchor, lang)}>
                    {formatReviewAnchor(item.anchor, lang)}
                  </span>
                </div>
                {editingId === item.id ? (
                  <div className={css.editRow}>
                    <input
                      type="text"
                      className={css.editInput}
                      value={editingText}
                      aria-label={t('annotations.edit')}
                      onChange={(e) => { setEditingText(e.target.value) }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          saveEdit()
                        } else if (e.key === 'Escape') {
                          setEditingId(null)
                        }
                      }}
                    />
                    <Button size="sm" variant="primary" onClick={saveEdit}>{t('annotations.save')}</Button>
                    <Button size="sm" variant="ghost" onClick={() => { setEditingId(null) }}>{t('templates.cancel')}</Button>
                  </div>
                ) : (
                  <p className={css.commentText}>{item.comment}</p>
                )}
              </div>
              {editingId !== item.id && (
                <div className={css.itemControls}>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setEditingId(item.id)
                      setEditingText(item.comment)
                    }}
                  >
                    {t('annotations.edit')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => { removeAnnotation(item.id) }}>
                    {t('annotations.remove')}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/**
 * Create the Cordis entry registering {@link ReviewAnnotationsDock} into `conversation.input.dock`.
 * @param service - shared review-annotations registry.
 * @returns Cordis plugin object wired into `ui-conversation`.
 */
export function createReviewAnnotationsDockEntry(service: ReviewAnnotationsService) {
  return {
    name: 'conversation-review-annotations-dock',
    inject: ['slots', 'conversation', 'sessions'] as const,
    apply(ctx: Context): void {
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'review-annotations',
        order: 5,
        locale: NS,
        inject: (sessionId: SessionId): ReviewAnnotationsDockInjected => ({
          hooks: { annotations: service.storeFor(sessionId) },
          updateAnnotation: (id, comment) => { service.update(sessionId, id, comment) },
          removeAnnotation: (id) => { service.remove(sessionId, id) },
          clearAnnotations: () => { service.clear(sessionId) },
          sendAnnotations: (items, submitImmediately) => {
            const actx = ctx.sessions.scope(sessionId)
            const conversation = actx?.get('conversation')
            if (actx === undefined || conversation === undefined) return
            const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'
            const shell = conversation.input.for(actx)
            const next = composeDraftWithAnnotations(shell.state.getSnapshot().draft, items, lang)
            shell.setDraft(next)
            const sentIds = new Set(items.map(item => item.id))
            service.clear(sessionId, item => sentIds.has(item.id))
            if (submitImmediately) {
              shell.submit()
            } else {
              shell.focus()
            }
          },
        }),
      }, ReviewAnnotationsDock))
    },
  }
}
