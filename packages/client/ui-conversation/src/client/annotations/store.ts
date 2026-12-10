/**
 * Session-scoped review annotation bus for collecting structured feedback across
 * right-sidebar artifacts (Markdown, Plan, PPT/PDF, Excel/CSV, HTML, Code, Diff)
 * and serializing them into one Composer instruction without altering Session logs.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { en as annotationEn, zh as annotationZh } from './locales.ts'

/** Window CustomEvent dispatched by previewers to prefill and open the annotation composer. */
export const REINS_ADD_ANNOTATION_EVENT = 'reins:add-annotation'

/** Artifact surface category displayed alongside each annotation. */
export type ReviewAnnotationTargetKind =
  | 'markdown'
  | 'plan'
  | 'office'
  | 'pdf'
  | 'excel'
  | 'html'
  | 'code'
  | 'diff'
  | 'document'

/** Structured anchor identifying where in an artifact a review comment applies. */
export type ReviewAnnotationAnchor =
  | { readonly kind: 'text-selection'; readonly quote: string; readonly section?: string }
  | { readonly kind: 'page'; readonly page: number; readonly totalPages?: number }
  | { readonly kind: 'sheet'; readonly sheet: string; readonly range?: string }
  | { readonly kind: 'diff-line'; readonly side: 'old' | 'new'; readonly line: number; readonly snippet?: string }
  | { readonly kind: 'document'; readonly area?: string }

/** One pending review annotation buffered for a Session. */
export interface ReviewAnnotationItem {
  readonly id: string
  readonly sessionId: SessionId
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  readonly anchor: ReviewAnnotationAnchor
  readonly comment: string
  readonly createdAt: number
}

/** Input accepted when appending a new annotation to a Session's draft pool. */
export interface AddReviewAnnotationInput {
  readonly targetPath: string
  readonly targetLabel: string
  readonly targetKind: ReviewAnnotationTargetKind
  readonly anchor: ReviewAnnotationAnchor
  readonly comment: string
}

/** Detail payload carried by {@link REINS_ADD_ANNOTATION_EVENT}. */
export interface AddAnnotationEventDetail {
  readonly sessionId?: SessionId
  readonly targetPath: string
  readonly anchor: ReviewAnnotationAnchor
}

/** Session-scoped reactive registry storing pending artifact annotations. */
export interface ReviewAnnotationsService {
  /** DOM CustomEvent name used by preview panes to prefill and open the annotation bar. */
  readonly eventName: typeof REINS_ADD_ANNOTATION_EVENT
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
  /** Remove all annotations for a Session, or only those matching a filter predicate. */
  clear(sessionId: SessionId, predicate?: (item: ReviewAnnotationItem) => boolean): readonly ReviewAnnotationItem[]
  /** Render one anchor as a compact localized badge label. */
  formatAnchor(anchor: ReviewAnnotationAnchor, lang?: string): string
  /** Merge serialized annotations with any existing composer draft text. */
  composeDraft(existingDraft: string, items: readonly ReviewAnnotationItem[], lang?: string): string
}

const STORAGE_PREFIX = 'reins.review-annotations.v1.'
const MAX_QUOTE_CHARS = 240
const MAX_SNIPPET_CHARS = 160

function storageKey(sessionId: SessionId): string {
  return `${STORAGE_PREFIX}${sessionId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidAnchor(value: unknown): value is ReviewAnnotationAnchor {
  if (!isRecord(value) || typeof value.kind !== 'string') return false
  switch (value.kind) {
    case 'text-selection':
      return typeof value.quote === 'string' && (value.section === undefined || typeof value.section === 'string')
    case 'page':
      return typeof value.page === 'number' && Number.isSafeInteger(value.page) && value.page >= 1
        && (value.totalPages === undefined || (typeof value.totalPages === 'number' && Number.isSafeInteger(value.totalPages)))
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
  'markdown', 'plan', 'office', 'pdf', 'excel', 'html', 'code', 'diff', 'document',
])

function isValidItem(value: unknown): value is ReviewAnnotationItem {
  if (!isRecord(value)) return false
  return typeof value.id === 'string'
    && typeof value.sessionId === 'string'
    && typeof value.targetPath === 'string'
    && typeof value.targetLabel === 'string'
    && typeof value.targetKind === 'string' && VALID_KINDS.has(value.targetKind)
    && isValidAnchor(value.anchor)
    && typeof value.comment === 'string'
    && typeof value.createdAt === 'number'
}

function readPersisted(storage: Pick<Storage, 'getItem'> | undefined, sessionId: SessionId): ReviewAnnotationItem[] {
  if (storage === undefined) return []
  try {
    const raw = storage.getItem(storageKey(sessionId))
    if (raw === null || raw === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidItem)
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
    if (items.length === 0) storage.removeItem(storageKey(sessionId))
    else storage.setItem(storageKey(sessionId), JSON.stringify(items))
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

function normalizeAnchor(anchor: ReviewAnnotationAnchor): ReviewAnnotationAnchor {
  switch (anchor.kind) {
    case 'text-selection':
      return {
        kind: 'text-selection',
        quote: trimSnippet(anchor.quote, MAX_QUOTE_CHARS),
        ...(anchor.section !== undefined && anchor.section.trim() !== '' ? { section: anchor.section.trim() } : {}),
      }
    case 'page':
      return {
        kind: 'page',
        page: Math.max(1, Math.trunc(anchor.page)),
        ...(anchor.totalPages !== undefined && anchor.totalPages >= 1 ? { totalPages: Math.trunc(anchor.totalPages) } : {}),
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
      const prefix = anchor.section ? `[${anchor.section}] ` : ''
      return `${prefix}"${anchor.quote}"`
    }
    case 'page': {
      const total = anchor.totalPages !== undefined ? `/${String(anchor.totalPages)}` : ''
      return dict.page.replace('{page}', String(anchor.page)).replace('{total}', total)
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
 * Create a session-scoped {@link ReviewAnnotationsService} backed by reactive snapshot stores
 * and optional `sessionStorage` persistence.
 * @param storage - optional storage implementation override for deterministic tests.
 * @returns service instance suitable for `ctx.reflect.provide('reviewAnnotations', ...)`.
 */
export function createReviewAnnotationsService(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined = defaultStorage(),
): ReviewAnnotationsService {
  const stores = new Map<SessionId, SnapshotStore<readonly ReviewAnnotationItem[]>>()
  let seq = 0

  const ensureStore = (sessionId: SessionId): SnapshotStore<readonly ReviewAnnotationItem[]> => {
    let store = stores.get(sessionId)
    if (store === undefined) {
      store = createSnapshotStore<readonly ReviewAnnotationItem[]>(readPersisted(storage, sessionId))
      stores.set(sessionId, store)
    }
    return store
  }

  const commit = (sessionId: SessionId, next: readonly ReviewAnnotationItem[]): void => {
    ensureStore(sessionId).set(next)
    writePersisted(storage, sessionId, next)
  }

  return {
    eventName: REINS_ADD_ANNOTATION_EVENT,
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
        anchor: normalizeAnchor(input.anchor),
        comment: trimmedComment,
        createdAt: Date.now(),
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
    clear(sessionId, predicate) {
      const current = ensureStore(sessionId).getSnapshot()
      if (current.length === 0) return []
      if (predicate === undefined) {
        commit(sessionId, [])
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
    formatAnchor: formatReviewAnchor,
    composeDraft: composeDraftWithAnnotations,
  }
}
