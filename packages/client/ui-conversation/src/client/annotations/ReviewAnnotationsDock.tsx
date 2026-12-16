/**
 * Composer dock summarizing buffered cross-file artifact review annotations,
 * smart annotated-snapshot attachment with vision-modality downgrade,
 * and post-send pending-review verification (`draft -> sent -> resolved` / follow-up).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import { Button, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from '../locales.ts'
import type { ConversationController } from '../service.ts'
import {
  composeDraftWithAnnotations,
  formatReviewAnchor,
  type ReviewAnnotationItem,
  type ReviewAnnotationsService,
} from './store.ts'
import css from './ReviewAnnotationsDock.module.css'

const ATTACH_IMAGES_STORAGE_KEY = 'reins.review-annotations.attach-images'

function readAttachImagesPref(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true
    const raw = localStorage.getItem(ATTACH_IMAGES_STORAGE_KEY)
    return raw === null ? true : raw !== 'false'
  } catch (error: unknown) {
    void error
    return true
  }
}

function writeAttachImagesPref(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(ATTACH_IMAGES_STORAGE_KEY, enabled ? 'true' : 'false')
  } catch (error: unknown) {
    void error
  }
}

/** Options forwarded when submitting or inserting buffered review annotations. */
export interface SendAnnotationsOptions {
  /** Whether eligible offscreen-composed region PNG snapshots should be attached when the model supports images. */
  readonly attachImages: boolean
}

/** Injected face for {@link ReviewAnnotationsDock}. */
export interface ReviewAnnotationsDockInjected {
  readonly hooks: {
    readonly annotations: ObservableSnapshot<readonly ReviewAnnotationItem[]>
    readonly modelSupportsImages: ObservableSnapshot<boolean>
  }
  readonly updateAnnotation: (id: string, comment: string) => void
  readonly removeAnnotation: (id: string) => void
  readonly clearAnnotations: () => void
  readonly resolveAnnotation?: (id: string) => void
  readonly resolveAllSent?: () => void
  readonly reopenAnnotation?: (id: string, comment?: string) => void
  readonly focusAnnotation?: (id: string) => void
  readonly sendAnnotations: (
    items: readonly ReviewAnnotationItem[],
    submitImmediately: boolean,
    options?: SendAnnotationsOptions,
  ) => void
}

/** Composed props for {@link ReviewAnnotationsDock}. */
export type ReviewAnnotationsDockProps =
  & PropsRuntime<'conversation.input.dock'>
  & InjectFace<ReviewAnnotationsDockInjected>
  & PropsLocale<'conversation'>

/**
 * Compact dock above the Composer surfacing accumulated draft annotations,
 * smart annotated-snapshot attachment, and a collapsible pending-review checklist after send.
 * @param props - dock runtime, annotation snapshot hook, lifecycle handlers, and locale copy.
 * @returns dock strip when draft or pending-review annotations exist, otherwise null.
 */
export function ReviewAnnotationsDock({
  useAnnotations,
  useModelSupportsImages,
  updateAnnotation,
  removeAnnotation,
  clearAnnotations,
  resolveAnnotation,
  resolveAllSent,
  reopenAnnotation,
  focusAnnotation,
  sendAnnotations,
  t,
}: ReviewAnnotationsDockProps): ReactNode {
  const allItems = useAnnotations(list => list)
  const modelSupportsImages = useModelSupportsImages(value => value)
  const [expanded, setExpanded] = useState(false)
  const [pendingExpanded, setPendingExpanded] = useState(false)
  const [attachImages, setAttachImages] = useState<boolean>(readAttachImagesPref)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [followUpId, setFollowUpId] = useState<string | null>(null)
  const [followUpText, setFollowUpText] = useState('')
  const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'

  const draftItems = useMemo(() => allItems.filter(item => item.status === 'draft'), [allItems])
  const sentItems = useMemo(() => allItems.filter(item => item.status === 'sent'), [allItems])
  const hasRegionDrafts = useMemo(() => draftItems.some(item => item.anchor.kind === 'region'), [draftItems])
  const fileCount = useMemo(() => new Set(draftItems.map(item => `${item.targetKind}:${item.targetPath}`)).size, [draftItems])

  useEffect(() => {
    if (draftItems.length === 0) setExpanded(false)
  }, [draftItems.length])

  useEffect(() => {
    if (sentItems.length === 0) setPendingExpanded(false)
  }, [sentItems.length])

  const effectiveAttachImages = attachImages && modelSupportsImages

  const saveEdit = useCallback((): void => {
    if (editingId === null || editingText.trim() === '') return
    updateAnnotation(editingId, editingText)
    setEditingId(null)
    setEditingText('')
  }, [editingId, editingText, updateAnnotation])

  const cancelEdit = useCallback((): void => { setEditingId(null) }, [])

  const startEdit = useCallback((id: string, comment: string): void => {
    setEditingId(id)
    setEditingText(comment)
  }, [])

  const submitFollowUp = useCallback((id: string): void => {
    reopenAnnotation?.(id, followUpText.trim() === '' ? undefined : followUpText)
    setFollowUpId(null)
    setFollowUpText('')
  }, [followUpText, reopenAnnotation])

  const cancelFollowUp = useCallback((): void => { setFollowUpId(null) }, [])

  const startFollowUp = useCallback((id: string, comment: string): void => {
    setFollowUpId(id)
    setFollowUpText(comment)
  }, [])

  const handleInsertDraft = useCallback((): void => {
    sendAnnotations(draftItems, false, { attachImages: effectiveAttachImages })
  }, [draftItems, effectiveAttachImages, sendAnnotations])

  const handleSendAll = useCallback((): void => {
    sendAnnotations(draftItems, true, { attachImages: effectiveAttachImages })
  }, [draftItems, effectiveAttachImages, sendAnnotations])

  const handleResolveAllSent = useCallback((): void => {
    resolveAllSent?.()
  }, [resolveAllSent])

  if (draftItems.length === 0 && sentItems.length === 0) return null

  const toggleAttachImages = (checked: boolean): void => {
    setAttachImages(checked)
    writeAttachImagesPref(checked)
  }

  return (
    <section className={css.root} data-review-annotations-dock="" aria-label={t('annotations.dockTitle')}>
      {draftItems.length > 0 && (
        <>
          <div className={css.header}>
            <button
              type="button"
              className={css.toggle}
              aria-expanded={expanded}
              onClick={() => { setExpanded(open => !open) }}
            >
              <span className={css.badge}>{draftItems.length}</span>
              <span className={css.summary}>
                {t('annotations.dockSummary', { count: draftItems.length, files: fileCount })}
              </span>
              {expanded ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronUpOutlineRegular size={14} />}
            </button>
            <div className={css.actions}>
              {hasRegionDrafts && (
                <label className={clsx(css.attachToggle, !modelSupportsImages && css.attachToggleDisabled)}>
                  <input
                    type="checkbox"
                    data-attach-images-toggle=""
                    checked={effectiveAttachImages}
                    disabled={!modelSupportsImages}
                    onChange={(e) => { toggleAttachImages(e.target.checked) }}
                  />
                  <span>{t('annotations.attachImages')}</span>
                </label>
              )}
              <Button size="sm" variant="ghost" onClick={clearAnnotations}>
                {t('annotations.clear')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleInsertDraft}
              >
                {t('annotations.insertDraft')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={handleSendAll}
              >
                {t('annotations.sendAll')}
              </Button>
            </div>
          </div>

          {hasRegionDrafts && !modelSupportsImages && (
            <div className={css.fallbackNotice} data-annotations-vision-fallback="">
              {t('annotations.textFallbackNotice')}
            </div>
          )}

          {expanded && (
            <ul className={css.list}>
              {draftItems.map(item => (
                <DraftAnnotationRow
                  key={item.id}
                  item={item}
                  lang={lang}
                  editing={editingId === item.id}
                  editingText={editingText}
                  onEditingTextChange={setEditingText}
                  onStartEdit={startEdit}
                  onSaveEdit={saveEdit}
                  onCancelEdit={cancelEdit}
                  onRemove={removeAnnotation}
                  onFocus={focusAnnotation}
                  t={t}
                />
              ))}
            </ul>
          )}
        </>
      )}

      {sentItems.length > 0 && (
        <>
          <div
            className={clsx(css.pendingHeader, draftItems.length === 0 && css.pendingHeaderSolo)}
            data-review-pending-strip=""
          >
            <button
              type="button"
              className={clsx(css.toggle, css.pendingToggle)}
              aria-expanded={pendingExpanded}
              onClick={() => { setPendingExpanded(open => !open) }}
            >
              <span className={clsx(css.badge, css.pendingBadge)}>{sentItems.length}</span>
              <span className={css.summary}>
                {t('annotations.pendingReviewSummary', { count: sentItems.length })}
              </span>
              {pendingExpanded ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronUpOutlineRegular size={14} />}
            </button>
            <div className={css.actions}>
              <Button size="sm" variant="ghost" onClick={handleResolveAllSent}>
                {t('annotations.resolveAll')}
              </Button>
            </div>
          </div>

          {pendingExpanded && (
            <ul className={css.list} data-review-pending-list="">
              {sentItems.map(item => (
                <PendingAnnotationRow
                  key={item.id}
                  item={item}
                  lang={lang}
                  followingUp={followUpId === item.id}
                  followUpText={followUpText}
                  onFollowUpTextChange={setFollowUpText}
                  onStartFollowUp={startFollowUp}
                  onSubmitFollowUp={submitFollowUp}
                  onCancelFollowUp={cancelFollowUp}
                  onResolve={resolveAnnotation}
                  onFocus={focusAnnotation}
                  t={t}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

function DraftAnnotationRow({
  item, lang, editing, editingText, onEditingTextChange, onStartEdit, onSaveEdit, onCancelEdit, onRemove, onFocus, t,
}: {
  readonly item: ReviewAnnotationItem
  readonly lang: string
  readonly editing: boolean
  readonly editingText: string
  readonly onEditingTextChange: (value: string) => void
  readonly onStartEdit: (id: string, comment: string) => void
  readonly onSaveEdit: () => void
  readonly onCancelEdit: () => void
  readonly onRemove: (id: string) => void
  readonly onFocus: ((id: string) => void) | undefined
  readonly t: ReviewAnnotationsDockProps['t']
}): ReactNode {
  const handleEdit = useCallback(() => { onStartEdit(item.id, item.comment) }, [item.comment, item.id, onStartEdit])
  const handleRemove = useCallback(() => { onRemove(item.id) }, [item.id, onRemove])
  return (
    <li className={css.item} data-annotation-id={item.id}>
      <div className={css.itemMain}>
        <div className={css.itemMeta}>
          <span className={css.targetTag}>{item.targetLabel}</span>
          <button
            type="button"
            className={css.anchorButton}
            title={t('annotations.locate')}
            onClick={() => { onFocus?.(item.id) }}
          >
            <span className={css.anchorTag} title={formatReviewAnchor(item.anchor, lang)}>
              {formatReviewAnchor(item.anchor, lang)}
            </span>
          </button>
        </div>
        {editing ? (
          <div className={css.editRow}>
            <input
              type="text"
              className={css.editInput}
              value={editingText}
              aria-label={t('annotations.edit')}
              onChange={(e) => { onEditingTextChange(e.target.value) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  onSaveEdit()
                } else if (e.key === 'Escape') {
                  onCancelEdit()
                }
              }}
            />
            <Button size="sm" variant="primary" onClick={onSaveEdit}>{t('annotations.save')}</Button>
            <Button size="sm" variant="ghost" onClick={onCancelEdit}>{t('templates.cancel')}</Button>
          </div>
        ) : (
          <p className={css.commentText}>{item.comment}</p>
        )}
      </div>
      {!editing && (
        <div className={css.itemControls}>
          <Button size="sm" variant="ghost" onClick={handleEdit}>
            {t('annotations.edit')}
          </Button>
          <Button size="sm" variant="ghost" onClick={handleRemove}>
            {t('annotations.remove')}
          </Button>
        </div>
      )}
    </li>
  )
}

function PendingAnnotationRow({
  item, lang, followingUp, followUpText, onFollowUpTextChange, onStartFollowUp, onSubmitFollowUp, onCancelFollowUp, onResolve, onFocus, t,
}: {
  readonly item: ReviewAnnotationItem
  readonly lang: string
  readonly followingUp: boolean
  readonly followUpText: string
  readonly onFollowUpTextChange: (value: string) => void
  readonly onStartFollowUp: (id: string, comment: string) => void
  readonly onSubmitFollowUp: (id: string) => void
  readonly onCancelFollowUp: () => void
  readonly onResolve: ((id: string) => void) | undefined
  readonly onFocus: ((id: string) => void) | undefined
  readonly t: ReviewAnnotationsDockProps['t']
}): ReactNode {
  const handleSubmit = useCallback(() => { onSubmitFollowUp(item.id) }, [item.id, onSubmitFollowUp])
  const handleResolve = useCallback(() => { onResolve?.(item.id) }, [item.id, onResolve])
  const handleStartFollowUp = useCallback(() => { onStartFollowUp(item.id, item.comment) }, [item.comment, item.id, onStartFollowUp])
  return (
    <li className={clsx(css.item, css.itemSent)} data-pending-annotation-id={item.id}>
      <div className={css.itemMain}>
        <div className={css.itemMeta}>
          <span className={css.targetTag}>{item.targetLabel}</span>
          {item.sentRound !== undefined && (
            <span className={css.roundTag}>
              {t('annotations.roundBadge', { round: item.sentRound })}
            </span>
          )}
          <button
            type="button"
            className={css.anchorButton}
            title={t('annotations.locate')}
            onClick={() => { onFocus?.(item.id) }}
          >
            <span className={css.anchorTag} title={formatReviewAnchor(item.anchor, lang)}>
              {formatReviewAnchor(item.anchor, lang)}
            </span>
          </button>
        </div>
        {followingUp ? (
          <div className={css.editRow}>
            <input
              type="text"
              className={css.editInput}
              value={followUpText}
              aria-label={t('annotations.followUp')}
              onChange={(e) => { onFollowUpTextChange(e.target.value) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  onSubmitFollowUp(item.id)
                } else if (e.key === 'Escape') {
                  onCancelFollowUp()
                }
              }}
            />
            <Button size="sm" variant="primary" onClick={handleSubmit}>
              {t('annotations.save')}
            </Button>
            <Button size="sm" variant="ghost" onClick={onCancelFollowUp}>
              {t('templates.cancel')}
            </Button>
          </div>
        ) : (
          <p className={css.commentText}>{item.comment}</p>
        )}
      </div>
      {!followingUp && (
        <div className={css.itemControls}>
          <Button size="sm" variant="ghost" onClick={handleResolve}>
            {t('annotations.resolve')}
          </Button>
          <Button size="sm" variant="ghost" onClick={handleStartFollowUp}>
            {t('annotations.followUp')}
          </Button>
        </div>
      )}
    </li>
  )
}

function modelSupportsImagesInCatalog(
  catalog: ModelCatalog | undefined,
  selection: { readonly provider: string; readonly model: string } | null | undefined,
): boolean {
  if (catalog === undefined) return true
  const effective = selection ?? catalog.default
  const group = catalog.groups.find(g => g.id === effective.provider)
  const entry = group?.models.find(m => m.id === effective.model)
  if (entry?.inputModalities === undefined) return true
  return entry.inputModalities.includes('image')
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
      let cachedCatalog: ModelCatalog | undefined
      let catalogPromise: Promise<ModelCatalog | undefined> | undefined
      const loadCatalog = (): Promise<ModelCatalog | undefined> => {
        if (cachedCatalog !== undefined) return Promise.resolve(cachedCatalog)
        if (catalogPromise !== undefined) return catalogPromise
        const remote = ctx.get('remote') as { readonly models?: { readonly catalog?: () => Promise<{ readonly ok: boolean; readonly value?: ModelCatalog }> } } | undefined
        if (remote?.models?.catalog === undefined) return Promise.resolve(undefined)
        catalogPromise = remote.models.catalog().then((res) => {
          if (res.ok && res.value !== undefined) cachedCatalog = res.value
          return cachedCatalog
        }).catch(() => undefined)
        return catalogPromise
      }

      const visionStores = new Map<SessionId, ReturnType<typeof createSnapshotStore<boolean>>>()
      const ensureVisionStore = (sessionId: SessionId): ObservableSnapshot<boolean> => {
        let store = visionStores.get(sessionId)
        if (store !== undefined) return store
        store = createSnapshotStore<boolean>(true)
        visionStores.set(sessionId, store)
        const refresh = (): void => {
          const binding = ctx.sessions.binding(sessionId)
          const proj = binding?.session.projections.faceOf('modelSelection').getSnapshot() as ModelSelectionProjection | undefined
          const selected = proj?.next ?? proj?.lastUsed
          store.set(modelSupportsImagesInCatalog(cachedCatalog, selected))
        }
        const binding = ctx.sessions.binding(sessionId)
        const unsub = binding?.session.projections.faceOf('modelSelection').subscribe(refresh)
        if (unsub !== undefined) ctx.effect(() => unsub)
        void loadCatalog().then(refresh)
        refresh()
        return store
      }

      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock',
        id: 'review-annotations',
        order: 5,
        locale: NS,
        inject: (sessionId: SessionId): ReviewAnnotationsDockInjected => {
          const visionStore = ensureVisionStore(sessionId)
          return {
            hooks: {
              annotations: service.storeFor(sessionId),
              modelSupportsImages: visionStore,
            },
            updateAnnotation: (id, comment) => { service.update(sessionId, id, comment) },
            removeAnnotation: (id) => { service.remove(sessionId, id) },
            clearAnnotations: () => {
              service.clear(sessionId, item => item.status === 'draft')
              service.clearSnapshots(sessionId)
            },
            resolveAnnotation: (id) => { service.resolve(sessionId, id) },
            resolveAllSent: () => { service.resolveAllSent(sessionId) },
            reopenAnnotation: (id, comment) => { service.reopenAsDraft(sessionId, id, comment) },
            focusAnnotation: (id) => { service.focus(sessionId, id) },
            sendAnnotations: (items, submitImmediately, options) => {
              const actx = ctx.sessions.scope(sessionId)
              const conversation = actx?.get('conversation') as ConversationController | undefined
              if (actx === undefined || conversation === undefined) return
              const lang = typeof document !== 'undefined' && document.documentElement.lang ? document.documentElement.lang : 'zh'
              const shell = conversation.input.for(actx)
              const sentIds = new Set(items.map(item => item.id))

              const wantImages = (options?.attachImages ?? true) && visionStore.getSnapshot()
              if (wantImages) {
                const candidateSnaps = service.listSnapshots(sessionId, sentIds)
                if (candidateSnaps.length > 0) {
                  const binding = ctx.sessions.binding(sessionId)
                  const limits = binding?.session.projections.faceOf('imageLimits').getSnapshot() as ImageAttachmentLimits | undefined
                  const existingIds = shell.state.getSnapshot().attachmentIds
                  const existingResolved = conversation.resolveDraftAttachments(existingIds)
                  const existingImages = existingResolved.filter(att => att.kind === 'image')
                  let imageCount = existingImages.length
                  let totalBytes = existingImages.reduce((sum, att) => sum + att.file.size, 0)
                  const filesToAttach: File[] = []
                  for (const snap of candidateSnaps) {
                    const size = snap.blob.size
                    if (limits !== undefined) {
                      if (imageCount + 1 > limits.maxImagesPerMessage) break
                      if (size > limits.maxImageBytes) continue
                      if (totalBytes + size > limits.maxMessageImageBytes) continue
                    }
                    filesToAttach.push(new File([snap.blob], snap.filename, { type: snap.blob.type || 'image/png' }))
                    imageCount += 1
                    totalBytes += size
                  }
                  if (filesToAttach.length > 0) {
                    // Use inline image drafts so immediate submission never races async upload receipt admission.
                    const drafts = conversation.createDrafts(sessionId, filesToAttach, false)
                    shell.addAttachments(drafts.map(draft => draft.id))
                  }
                }
              }

              const next = composeDraftWithAnnotations(shell.state.getSnapshot().draft, items, lang)
              shell.setDraft(next)
              service.markSent(sessionId, [...sentIds])
              for (const snap of service.listSnapshots(sessionId, sentIds)) {
                service.deleteSnapshot(sessionId, snap.key)
              }
              if (submitImmediately) {
                shell.submit()
              } else {
                shell.focus()
              }
            },
          }
        },
      }, ReviewAnnotationsDock))
    },
  }
}
