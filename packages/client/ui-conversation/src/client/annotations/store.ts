/**
 * Session-scoped review annotation bus for collecting structured feedback across
 * right-sidebar artifacts (Markdown, Plan, PPT/PDF, Excel/CSV, HTML, Image, Code, Diff),
 * tracking review status (`draft | sent | resolved`), managing in-memory annotated snapshots,
 * and serializing feedback into one Composer instruction without altering Session logs.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { en as annotationEn, zh as annotationZh } from './locales.ts'

/** Window CustomEvent dispatched by previewers to prefill and open the annotation composer. */
export const REINS_ADD_ANNOTATION_EVENT = 'reins:add-annotation'

/** Window CustomEvent dispatched to focus and scroll a right-sidebar preview back to one annotation anchor. */
export const REINS_FOCUS_ANNOTATION_EVENT = 'reins:focus-annotation'

/** Window CustomEvent dispatched by preview overlays to store an offscreen merged annotated PNG in memory. */
export const REINS_REVIEW_SNAPSHOT_PUT_EVENT = 'reins:review-snapshot-put'

/** Window CustomEvent dispatched by preview overlays to remove a stale in-memory annotated PNG. */
export const REINS_REVIEW_SNAPSHOT_DELETE_EVENT = 'reins:review-snapshot-delete'

/** Artifact surface category displayed alongside each annotation. */
export type ReviewAnnotationTargetKind =
  | 'markdown'
  | 'plan'
  | 'office'
  | 'pdf'
  | 'excel'
  | 'html'
  | 'image'
  | 'code'
  | 'diff'
  | 'document'

/** Lifecycle state of a review annotation across draft, post-send review, and resolution. */
export type ReviewAnnotationStatus = 'draft' | 'sent' | 'resolved'

/** Normalized rectangular region (`0..1`) relative to a rendered page, image, or stage. */
export interface ReviewAnnotationRegionRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Structured anchor identifying where in an artifact a review comment applies. */
export type ReviewAnnotationAnchor =
  | {
    readonly kind: 'text-selection'
    readonly quote: string
    readonly section?: string
    /** Up to 32 characters immediately before `quote` for resilient relocation. */
    readonly prefix?: string
    /** Up to 32 characters immediately after `quote` for resilient relocation. */
    readonly suffix?: string
    /** Zero-based occurrence index of `quote` within the container when captured. */
    readonly occurrence?: number
    /** 1-based page number when selected inside a PDF/Office text layer. */
    readonly page?: number
    readonly totalPages?: number
  }
  | { readonly kind: 'page'; readonly page: number; readonly totalPages?: number }
  | {
    readonly kind: 'region'
    readonly page?: number
    readonly totalPages?: number
    readonly rect: ReviewAnnotationRegionRect
    readonly areaHint?: string
    readonly viewport?: 'desktop' | 'tablet' | 'mobile'
    readonly labelIndex?: number
  }
  | { readonly kind: 'sheet'; readonly sheet: string; readonly range?: string }
  | { readonly kind: 'diff-line'; readonly side: 'old' | 'new'; readonly line: number; readonly snippet?: string }
  | { readonly kind: 'document'; readonly area?: string }

/** One review annotation buffered or awaiting post-edit verification for a Session. */
export interface ReviewAnnotationItem {
  readonly id: string
  readonly sessionId: SessionId
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  /** Optional right-sidebar resource URI used to reveal or reopen the owning tab on focus. */
  readonly resourceAddress?: string
  readonly anchor: ReviewAnnotationAnchor
  readonly comment: string
  readonly createdAt: number
  readonly status: ReviewAnnotationStatus
  /** Monotonic send round number assigned when transitioned to `'sent'`. */
  readonly sentRound?: number
}

/** Input accepted when appending a new annotation to a Session's draft pool. */
export interface AddReviewAnnotationInput {
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  readonly resourceAddress?: string
  readonly anchor: ReviewAnnotationAnchor
  readonly comment: string
}

/** Detail payload carried by {@link REINS_ADD_ANNOTATION_EVENT}. */
export interface AddAnnotationEventDetail {
  readonly sessionId?: SessionId
  readonly targetPath: string
  readonly targetLabel?: string
  readonly targetKind?: ReviewAnnotationTargetKind
  readonly resourceAddress?: string
  readonly anchor: ReviewAnnotationAnchor
  /** When provided, saves directly into the session draft pool instead of opening an empty form. */
  readonly comment?: string
}

/** Detail payload carried by {@link REINS_FOCUS_ANNOTATION_EVENT}. */
export interface FocusAnnotationEventDetail {
  readonly sessionId: SessionId
  readonly annotationId: string
  readonly targetPath: string
  readonly targetKind: ReviewAnnotationTargetKind
  readonly resourceAddress?: string
  readonly anchor: ReviewAnnotationAnchor
  /** Internal marker indicating the sidebar tab controller has already revealed the tab once. */
  readonly revealed?: boolean
}

/** In-memory offscreen-composed annotated PNG associated with one page or image target. */
export interface ReviewSnapshotEntry {
  readonly key: string
  readonly sessionId: SessionId
  readonly targetPath: string
  readonly page?: number
  readonly annotationIds: readonly string[]
  readonly blob: Blob
  readonly filename: string
  readonly createdAt: number
}

/** Payload for {@link REINS_REVIEW_SNAPSHOT_PUT_EVENT}. */
export interface ReviewSnapshotPutDetail {
  readonly sessionId: SessionId
  readonly key: string
  readonly targetPath: string
  readonly page?: number
  readonly annotationIds: readonly string[]
  readonly blob: Blob
  readonly filename: string
}

/** Payload for {@link REINS_REVIEW_SNAPSHOT_DELETE_EVENT}. */
export interface ReviewSnapshotDeleteDetail {
  readonly sessionId: SessionId
  readonly key: string
}

/** Session-scoped reactive registry storing artifact annotations and ephemeral annotated PNG snapshots. */
export interface ReviewAnnotationsService {
  /** DOM CustomEvent name used by preview panes to prefill and open the annotation bar. */
  readonly eventName: typeof REINS_ADD_ANNOTATION_EVENT
  /** DOM CustomEvent name used to scroll and highlight an annotation's preview anchor. */
  readonly focusEventName: typeof REINS_FOCUS_ANNOTATION_EVENT
  /** Return the reactive store of annotations for one Session. */
  storeFor(sessionId: SessionId): SnapshotStore<readonly ReviewAnnotationItem[]>
  /** Read the current snapshot of annotations for one Session. */
  list(sessionId: SessionId): readonly ReviewAnnotationItem[]
  /** Append one annotation to the Session's draft pool and return the created record. */
  add(sessionId: SessionId, input: AddReviewAnnotationInput): ReviewAnnotationItem
  /** Update the comment body of one existing annotation. */
  update(sessionId: SessionId, id: string, comment: string): boolean
  /** Remove one annotation by id. */
  remove(sessionId: SessionId, id: string): boolean
  /** Transition specified draft annotations to `'sent'` with an incremented `sentRound`. */
  markSent(sessionId: SessionId, ids: readonly string[]): readonly ReviewAnnotationItem[]
  /** Transition one annotation to `'resolved'`. */
  resolve(sessionId: SessionId, id: string): boolean
  /** Transition every `'sent'` annotation in a Session to `'resolved'`. */
  resolveAllSent(sessionId: SessionId): number
  /** Reopen a `'sent'` annotation as a new `'draft'` item with the same anchor and resolve the original. */
  reopenAsDraft(sessionId: SessionId, id: string, followUpComment?: string): ReviewAnnotationItem | undefined
  /** Dispatch a focus event to scroll the preview pane back to the annotation's anchor. */
  focus(sessionId: SessionId, id: string): boolean
  /** Remove all annotations for a Session, or only those matching a filter predicate. */
  clear(sessionId: SessionId, predicate?: (item: ReviewAnnotationItem) => boolean): readonly ReviewAnnotationItem[]
  /** Store an ephemeral in-memory annotated PNG snapshot for a Session (never written to `sessionStorage`). */
  putSnapshot(entry: Omit<ReviewSnapshotEntry, 'createdAt'>): void
  /** Delete one ephemeral in-memory annotated PNG snapshot by key. */
  deleteSnapshot(sessionId: SessionId, key: string): void
  /** List in-memory annotated PNG snapshots for a Session, optionally filtered to those matching annotation ids. */
  listSnapshots(sessionId: SessionId, matchingAnnotationIds?: ReadonlySet<string>): readonly ReviewSnapshotEntry[]
  /** Release all in-memory annotated PNG snapshots belonging to one Session. */
  clearSnapshots(sessionId: SessionId): void
  /** Render one anchor as a compact localized badge label. */
  formatAnchor(anchor: ReviewAnnotationAnchor, lang?: string): string
  /** Merge serialized annotations with any existing composer draft text. */
  composeDraft(existingDraft: string, items: readonly ReviewAnnotationItem[], lang?: string): string
}

const STORAGE_PREFIX = 'reins.review-annotations.v1.'
const MAX_QUOTE_CHARS = 240
const MAX_CONTEXT_CHARS = 32
const MAX_SNIPPET_CHARS = 160

function storageKey(sessionId: SessionId): string {
  return `${STORAGE_PREFIX}${sessionId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function isValidRegionRect(value: unknown): value is ReviewAnnotationRegionRect {
  if (!isRecord(value)) return false
  return typeof value.x === 'number' && Number.isFinite(value.x)
    && typeof value.y === 'number' && Number.isFinite(value.y)
    && typeof value.w === 'number' && Number.isFinite(value.w) && value.w > 0
    && typeof value.h === 'number' && Number.isFinite(value.h) && value.h > 0
}

function isValidAnchor(value: unknown): value is ReviewAnnotationAnchor {
  if (!isRecord(value) || typeof value.kind !== 'string') return false
  switch (value.kind) {
    case 'text-selection':
      return typeof value.quote === 'string'
        && (value.section === undefined || typeof value.section === 'string')
        && (value.prefix === undefined || typeof value.prefix === 'string')
        && (value.suffix === undefined || typeof value.suffix === 'string')
        && (value.occurrence === undefined || (typeof value.occurrence === 'number' && Number.isSafeInteger(value.occurrence) && value.occurrence >= 0))
        && (value.page === undefined || (typeof value.page === 'number' && Number.isSafeInteger(value.page) && value.page >= 1))
        && (value.totalPages === undefined || (typeof value.totalPages === 'number' && Number.isSafeInteger(value.totalPages)))
    case 'page':
      return typeof value.page === 'number' && Number.isSafeInteger(value.page) && value.page >= 1
        && (value.totalPages === undefined || (typeof value.totalPages === 'number' && Number.isSafeInteger(value.totalPages)))
    case 'region':
      return isValidRegionRect(value.rect)
        && (value.page === undefined || (typeof value.page === 'number' && Number.isSafeInteger(value.page) && value.page >= 1))
        && (value.totalPages === undefined || (typeof value.totalPages === 'number' && Number.isSafeInteger(value.totalPages)))
        && (value.areaHint === undefined || typeof value.areaHint === 'string')
        && (value.viewport === undefined || value.viewport === 'desktop' || value.viewport === 'tablet' || value.viewport === 'mobile')
        && (value.labelIndex === undefined || (typeof value.labelIndex === 'number' && Number.isSafeInteger(value.labelIndex) && value.labelIndex >= 1))
    case 'sheet':
      return typeof value.sheet === 'string' && (value.range === undefined || typeof value.range === 'string')
    case 'diff-line':
      return (value.side === 'old' || value.side === 'new')
        && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line >= 1
        && (value.snippet === undefined || typeof value.snippet === 'string')
    case 'document':
      return value.area === undefined || typeof value.area === 'string'
    default:
      return false
  }
}

const VALID_KINDS: ReadonlySet<string> = new Set<ReviewAnnotationTargetKind>([
  'markdown', 'plan', 'office', 'pdf', 'excel', 'html', 'image', 'code', 'diff', 'document',
])

const VALID_STATUSES: ReadonlySet<string> = new Set<ReviewAnnotationStatus>([
  'draft', 'sent', 'resolved',
])

function parseStoredItem(value: unknown): ReviewAnnotationItem | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string'
    || typeof value.sessionId !== 'string'
    || typeof value.targetPath !== 'string'
    || typeof value.targetLabel !== 'string'
    || typeof value.targetKind !== 'string' || !VALID_KINDS.has(value.targetKind)
    || !isValidAnchor(value.anchor)
    || typeof value.comment !== 'string'
    || typeof value.createdAt !== 'number') {
    return undefined
  }
  const status: ReviewAnnotationStatus = typeof value.status === 'string' && VALID_STATUSES.has(value.status)
    ? (value.status as ReviewAnnotationStatus)
    : 'draft'
  const sentRound = typeof value.sentRound === 'number' && Number.isSafeInteger(value.sentRound) && value.sentRound >= 1
    ? value.sentRound
    : undefined
  const resourceAddress = typeof value.resourceAddress === 'string' && value.resourceAddress.trim() !== ''
    ? value.resourceAddress
    : undefined
  return {
    id: value.id,
    sessionId: value.sessionId as SessionId,
    targetPath: value.targetPath,
    targetLabel: value.targetLabel,
    targetKind: value.targetKind as ReviewAnnotationTargetKind,
    ...(resourceAddress === undefined ? {} : { resourceAddress }),
    anchor: value.anchor,
    comment: value.comment,
    createdAt: value.createdAt,
    status,
    ...(sentRound === undefined ? {} : { sentRound }),
  }
}

function readPersisted(storage: Pick<Storage, 'getItem'> | undefined, sessionId: SessionId): ReviewAnnotationItem[] {
  if (storage === undefined) return []
  try {
    const raw = storage.getItem(storageKey(sessionId))
    if (raw === null || raw === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const items: ReviewAnnotationItem[] = []
    for (const candidate of parsed) {
      const item = parseStoredItem(candidate)
      if (item !== undefined) items.push(item)
    }
    return items
  } catch (error) {
    // Corrupted or inaccessible sessionStorage falls back cleanly to an empty draft pool.
    void error
    return []
  }
}

function writePersisted(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined,
  sessionId: SessionId,
  items: readonly ReviewAnnotationItem[],
): void {
  if (storage === undefined) return
  try {
    const active = items.filter(item => item.status !== 'resolved')
    if (active.length === 0) storage.removeItem(storageKey(sessionId))
    else storage.setItem(storageKey(sessionId), JSON.stringify(active))
  } catch (error) {
    // Quota or private-browsing storage refusals keep annotations alive in memory for the current session.
    void error
  }
}

function defaultStorage(): Storage | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch (error) {
    // Sandboxed frames without sessionStorage fall back to in-memory storage.
    void error
    return undefined
  }
}

function trimSnippet(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, ' ').trim()
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`
}

function trimContextEdge(value: string | undefined, edge: 'prefix' | 'suffix'): string | undefined {
  if (value === undefined) return undefined
  const compact = value.replace(/\s+/g, ' ').trim()
  if (compact === '') return undefined
  if (compact.length <= MAX_CONTEXT_CHARS) return compact
  return edge === 'prefix' ? compact.slice(-MAX_CONTEXT_CHARS) : compact.slice(0, MAX_CONTEXT_CHARS)
}

function normalizeAnchor(anchor: ReviewAnnotationAnchor): ReviewAnnotationAnchor {
  switch (anchor.kind) {
    case 'text-selection': {
      const prefix = trimContextEdge(anchor.prefix, 'prefix')
      const suffix = trimContextEdge(anchor.suffix, 'suffix')
      return {
        kind: 'text-selection',
        quote: trimSnippet(anchor.quote, MAX_QUOTE_CHARS),
        ...(anchor.section !== undefined && anchor.section.trim() !== '' ? { section: anchor.section.trim() } : {}),
        ...(prefix === undefined ? {} : { prefix }),
        ...(suffix === undefined ? {} : { suffix }),
        ...(anchor.occurrence !== undefined && Number.isSafeInteger(anchor.occurrence) && anchor.occurrence >= 0
          ? { occurrence: anchor.occurrence }
          : {}),
        ...(anchor.page !== undefined && Number.isSafeInteger(anchor.page) && anchor.page >= 1
          ? { page: anchor.page }
          : {}),
        ...(anchor.totalPages !== undefined && Number.isSafeInteger(anchor.totalPages) && anchor.totalPages >= 1
          ? { totalPages: anchor.totalPages }
          : {}),
      }
    }
    case 'page':
      return {
        kind: 'page',
        page: Math.max(1, Math.trunc(anchor.page)),
        ...(anchor.totalPages !== undefined && anchor.totalPages >= 1 ? { totalPages: Math.trunc(anchor.totalPages) } : {}),
      }
    case 'region': {
      const x = clampUnit(anchor.rect.x)
      const y = clampUnit(anchor.rect.y)
      const w = Math.max(0.005, Math.min(1 - x, clampUnit(anchor.rect.w)))
      const h = Math.max(0.005, Math.min(1 - y, clampUnit(anchor.rect.h)))
      return {
        kind: 'region',
        rect: {
          x: Math.round(x * 1000) / 1000,
          y: Math.round(y * 1000) / 1000,
          w: Math.round(w * 1000) / 1000,
          h: Math.round(h * 1000) / 1000,
        },
        ...(anchor.page !== undefined && Number.isSafeInteger(anchor.page) && anchor.page >= 1
          ? { page: anchor.page }
          : {}),
        ...(anchor.totalPages !== undefined && Number.isSafeInteger(anchor.totalPages) && anchor.totalPages >= 1
          ? { totalPages: anchor.totalPages }
          : {}),
        ...(anchor.areaHint !== undefined && anchor.areaHint.trim() !== '' ? { areaHint: anchor.areaHint.trim() } : {}),
        ...(anchor.viewport === undefined ? {} : { viewport: anchor.viewport }),
        ...(anchor.labelIndex !== undefined && Number.isSafeInteger(anchor.labelIndex) && anchor.labelIndex >= 1
          ? { labelIndex: anchor.labelIndex }
          : {}),
      }
    }
    case 'sheet':
      return {
        kind: 'sheet',
        sheet: anchor.sheet.trim() || 'Sheet1',
        ...(anchor.range !== undefined && anchor.range.trim() !== '' ? { range: anchor.range.trim() } : {}),
      }
    case 'diff-line':
      return {
        kind: 'diff-line',
        side: anchor.side,
        line: Math.max(1, Math.trunc(anchor.line)),
        ...(anchor.snippet !== undefined && anchor.snippet.trim() !== ''
          ? { snippet: trimSnippet(anchor.snippet, MAX_SNIPPET_CHARS) }
          : {}),
      }
    case 'document':
      return anchor.area !== undefined && anchor.area.trim() !== ''
        ? { kind: 'document', area: anchor.area.trim() }
        : { kind: 'document' }
  }
}

function formatRegionCoords(rect: ReviewAnnotationRegionRect): string {
  const x1 = Math.round(rect.x * 100)
  const x2 = Math.round(Math.min(1, rect.x + rect.w) * 100)
  const y1 = Math.round(rect.y * 100)
  const y2 = Math.round(Math.min(1, rect.y + rect.h) * 100)
  return `${String(x1)}%-${String(x2)}%, ${String(y1)}%-${String(y2)}%`
}

/**
 * Format one anchor into a concise localized badge string.
 * @param anchor - structured artifact location.
 * @param lang - active document/locale language tag.
 * @returns concise anchor label suitable for chips and prompt bullets.
 */
export function formatReviewAnchor(anchor: ReviewAnnotationAnchor, lang = 'zh'): string {
  const dict = lang.toLowerCase().startsWith('zh') ? annotationZh : annotationEn
  switch (anchor.kind) {
    case 'text-selection': {
      const parts: string[] = []
      if (anchor.page !== undefined) {
        const total = anchor.totalPages !== undefined ? `/${String(anchor.totalPages)}` : ''
        parts.push(dict.page.replace('{page}', String(anchor.page)).replace('{total}', total))
      }
      if (anchor.section) parts.push(`[${anchor.section}]`)
      const prefix = parts.length > 0 ? `${parts.join(' ')} ` : ''
      return `${prefix}"${anchor.quote}"`
    }
    case 'page': {
      const total = anchor.totalPages !== undefined ? `/${String(anchor.totalPages)}` : ''
      return dict.page.replace('{page}', String(anchor.page)).replace('{total}', total)
    }
    case 'region': {
      const head: string[] = []
      if (anchor.page !== undefined) {
        const total = anchor.totalPages !== undefined ? `/${String(anchor.totalPages)}` : ''
        head.push(dict.page.replace('{page}', String(anchor.page)).replace('{total}', total))
      }
      if (anchor.labelIndex !== undefined) {
        head.push(`#${String(anchor.labelIndex)}`)
      }
      const meta: string[] = []
      if (anchor.viewport !== undefined) {
        meta.push(
          anchor.viewport === 'desktop'
            ? dict.viewportDesktop
            : anchor.viewport === 'tablet'
              ? dict.viewportTablet
              : dict.viewportMobile,
        )
      }
      meta.push(anchor.areaHint ?? dict.regionFallback)
      meta.push(formatRegionCoords(anchor.rect))
      const detail = `[${meta.join(' · ')}]`
      return head.length > 0 ? `${head.join(' ')} ${detail}` : detail
    }
    case 'sheet':
      return anchor.range ? `${anchor.sheet}!${anchor.range}` : anchor.sheet
    case 'diff-line': {
      const sideLabel = anchor.side === 'old' ? dict.diffSideOld : dict.diffSideNew
      const base = `L${String(anchor.line)} (${sideLabel})`
      return anchor.snippet ? `${base} \`${anchor.snippet}\`` : base
    }
    case 'document':
      return anchor.area ?? dict.wholeDocument
  }
}

/**
 * Serialize buffered review annotations into one structured Markdown revision request
 * grouped by artifact path, preserving exact anchor references.
 * @param items - buffered annotations in user creation order.
 * @param lang - active language tag (`zh` or other).
 * @returns structured Markdown instruction ready to send to the Agent.
 */
export function formatReviewAnnotationsPrompt(items: readonly ReviewAnnotationItem[], lang = 'zh'): string {
  if (items.length === 0) return ''
  const dict = lang.toLowerCase().startsWith('zh') ? annotationZh : annotationEn
  const grouped = new Map<string, { label: string; kind: ReviewAnnotationTargetKind; entries: ReviewAnnotationItem[] }>()
  for (const item of items) {
    const key = `${item.targetKind}:${item.targetPath}`
    const existing = grouped.get(key)
    if (existing !== undefined) {
      existing.entries.push(item)
    } else {
      grouped.set(key, { label: item.targetLabel || item.targetPath, kind: item.targetKind, entries: [item] })
    }
  }

  const lines: string[] = [
    dict.promptHeader,
    '',
  ]
  for (const group of grouped.values()) {
    const first = group.entries[0]
    const heading = first !== undefined && first.targetPath !== '' && first.targetKind !== 'plan'
      ? `### ${group.label} (\`${first.targetPath}\`)`
      : `### ${group.label}`
    lines.push(heading)
    group.entries.forEach((entry, index) => {
      const anchorText = formatReviewAnchor(entry.anchor, lang)
      lines.push(`${String(index + 1)}. **[${anchorText}]** ${entry.comment}`)
    })
    lines.push('')
  }
  return lines.join('\n').trim()
}

/**
 * Merge a serialized review-annotation block with any existing Composer draft text.
 * @param existingDraft - current Composer draft text.
 * @param items - annotations to serialize.
 * @param lang - active language tag.
 * @returns merged draft text.
 */
export function composeDraftWithAnnotations(
  existingDraft: string,
  items: readonly ReviewAnnotationItem[],
  lang = 'zh',
): string {
  const formatted = formatReviewAnnotationsPrompt(items, lang)
  if (formatted === '') return existingDraft
  return existingDraft.trim() === '' ? formatted : `${existingDraft.trimEnd()}\n\n${formatted}`
}

/**
 * Create a session-scoped {@link ReviewAnnotationsService} backed by reactive snapshot stores,
 * optional `sessionStorage` persistence for lightweight metadata, and an in-memory snapshot pool.
 * @param storage - optional storage implementation override for deterministic tests.
 * @returns service instance suitable for `ctx.reflect.provide('reviewAnnotations', ...)`.
 */
export function createReviewAnnotationsService(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined = defaultStorage(),
): ReviewAnnotationsService {
  const stores = new Map<SessionId, SnapshotStore<readonly ReviewAnnotationItem[]>>()
  const rounds = new Map<SessionId, number>()
  const snapshots = new Map<SessionId, Map<string, ReviewSnapshotEntry>>()
  let seq = 0

  const ensureStore = (sessionId: SessionId): SnapshotStore<readonly ReviewAnnotationItem[]> => {
    let store = stores.get(sessionId)
    if (store === undefined) {
      const initial = readPersisted(storage, sessionId)
      store = createSnapshotStore<readonly ReviewAnnotationItem[]>(initial)
      stores.set(sessionId, store)
      const maxRound = initial.reduce((max, item) => Math.max(max, item.sentRound ?? 0), 0)
      if (maxRound > 0) rounds.set(sessionId, maxRound)
    }
    return store
  }

  const commit = (sessionId: SessionId, next: readonly ReviewAnnotationItem[]): void => {
    ensureStore(sessionId).set(next)
    writePersisted(storage, sessionId, next)
  }

  const service: ReviewAnnotationsService = {
    eventName: REINS_ADD_ANNOTATION_EVENT,
    focusEventName: REINS_FOCUS_ANNOTATION_EVENT,
    storeFor: ensureStore,
    list: sessionId => ensureStore(sessionId).getSnapshot(),
    add(sessionId, input) {
      const trimmedComment = input.comment.trim()
      if (trimmedComment === '') {
        throw new Error('review annotation comment must not be empty')
      }
      seq += 1
      const item: ReviewAnnotationItem = {
        id: `ann-${String(Date.now())}-${String(seq)}`,
        sessionId,
        targetPath: input.targetPath,
        targetLabel: input.targetLabel || input.targetPath,
        targetKind: input.targetKind,
        ...(input.resourceAddress !== undefined && input.resourceAddress.trim() !== ''
          ? { resourceAddress: input.resourceAddress }
          : {}),
        anchor: normalizeAnchor(input.anchor),
        comment: trimmedComment,
        createdAt: Date.now(),
        status: 'draft',
      }
      const next = [...ensureStore(sessionId).getSnapshot(), item]
      commit(sessionId, next)
      return item
    },
    update(sessionId, id, comment) {
      const trimmed = comment.trim()
      if (trimmed === '') return false
      const current = ensureStore(sessionId).getSnapshot()
      if (!current.some(item => item.id === id)) return false
      const next = current.map(item => (item.id === id ? { ...item, comment: trimmed } : item))
      commit(sessionId, next)
      return true
    },
    remove(sessionId, id) {
      const current = ensureStore(sessionId).getSnapshot()
      const next = current.filter(item => item.id !== id)
      if (next.length === current.length) return false
      commit(sessionId, next)
      return true
    },
    markSent(sessionId, ids) {
      const idSet = new Set(ids)
      if (idSet.size === 0) return []
      const current = ensureStore(sessionId).getSnapshot()
      const nextRound = (rounds.get(sessionId) ?? 0) + 1
      const transitioned: ReviewAnnotationItem[] = []
      const next = current.map((item) => {
        if (!idSet.has(item.id) || item.status !== 'draft') return item
        const updated: ReviewAnnotationItem = { ...item, status: 'sent', sentRound: nextRound }
        transitioned.push(updated)
        return updated
      })
      if (transitioned.length === 0) return []
      rounds.set(sessionId, nextRound)
      commit(sessionId, next)
      return transitioned
    },
    resolve(sessionId, id) {
      const current = ensureStore(sessionId).getSnapshot()
      const target = current.find(item => item.id === id)
      if (target === undefined || target.status === 'resolved') return false
      const next = current.map(item => (item.id === id ? { ...item, status: 'resolved' as const } : item))
      commit(sessionId, next)
      return true
    },
    resolveAllSent(sessionId) {
      const current = ensureStore(sessionId).getSnapshot()
      let count = 0
      const next = current.map((item) => {
        if (item.status !== 'sent') return item
        count += 1
        return { ...item, status: 'resolved' as const }
      })
      if (count > 0) commit(sessionId, next)
      return count
    },
    reopenAsDraft(sessionId, id, followUpComment) {
      const current = ensureStore(sessionId).getSnapshot()
      const original = current.find(item => item.id === id)
      if (original === undefined) return undefined
      const comment = (followUpComment ?? original.comment).trim()
      if (comment === '') return undefined
      seq += 1
      const created: ReviewAnnotationItem = {
        id: `ann-${String(Date.now())}-${String(seq)}`,
        sessionId,
        targetPath: original.targetPath,
        targetLabel: original.targetLabel,
        targetKind: original.targetKind,
        ...(original.resourceAddress === undefined ? {} : { resourceAddress: original.resourceAddress }),
        anchor: original.anchor,
        comment,
        createdAt: Date.now(),
        status: 'draft',
      }
      const next = [
        ...current.map(item => (item.id === id ? { ...item, status: 'resolved' as const } : item)),
        created,
      ]
      commit(sessionId, next)
      return created
    },
    focus(sessionId, id) {
      const item = ensureStore(sessionId).getSnapshot().find(entry => entry.id === id)
      if (item === undefined || typeof window === 'undefined') return false
      const detail: FocusAnnotationEventDetail = {
        sessionId,
        annotationId: item.id,
        targetPath: item.targetPath,
        targetKind: item.targetKind,
        ...(item.resourceAddress === undefined ? {} : { resourceAddress: item.resourceAddress }),
        anchor: item.anchor,
      }
      window.dispatchEvent(new CustomEvent<FocusAnnotationEventDetail>(REINS_FOCUS_ANNOTATION_EVENT, { detail }))
      return true
    },
    clear(sessionId, predicate) {
      const current = ensureStore(sessionId).getSnapshot()
      if (current.length === 0) return []
      if (predicate === undefined) {
        commit(sessionId, [])
        snapshots.delete(sessionId)
        return current
      }
      const removed: ReviewAnnotationItem[] = []
      const kept: ReviewAnnotationItem[] = []
      for (const item of current) {
        if (predicate(item)) removed.push(item)
        else kept.push(item)
      }
      if (removed.length > 0) commit(sessionId, kept)
      return removed
    },
    putSnapshot(entry) {
      let pool = snapshots.get(entry.sessionId)
      if (pool === undefined) {
        pool = new Map<string, ReviewSnapshotEntry>()
        snapshots.set(entry.sessionId, pool)
      }
      pool.set(entry.key, { ...entry, createdAt: Date.now() })
    },
    deleteSnapshot(sessionId, key) {
      const pool = snapshots.get(sessionId)
      if (pool === undefined) return
      pool.delete(key)
      if (pool.size === 0) snapshots.delete(sessionId)
    },
    listSnapshots(sessionId, matchingAnnotationIds) {
      const pool = snapshots.get(sessionId)
      if (pool === undefined) return []
      const all = [...pool.values()]
      if (matchingAnnotationIds === undefined) return all
      return all.filter(entry => entry.annotationIds.some(id => matchingAnnotationIds.has(id)))
    },
    clearSnapshots(sessionId) {
      snapshots.delete(sessionId)
    },
    formatAnchor: formatReviewAnchor,
    composeDraft: composeDraftWithAnnotations,
  }

  return service
}
