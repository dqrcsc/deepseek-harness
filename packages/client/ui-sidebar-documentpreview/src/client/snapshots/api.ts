/** Client-side HTTP helpers for reading, diffing, and restoring artifact snapshots. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Document-relative Host route listing artifact snapshot revisions. */
export const ARTIFACTS_REVISIONS_ROUTE = 'api/artifacts.revisions'
/** Document-relative Host route serving one stored artifact snapshot blob. */
export const ARTIFACTS_BLOB_ROUTE = 'api/artifacts.blob'
/** Document-relative Host route computing a unified diff for one snapshot revision. */
export const ARTIFACTS_DIFF_ROUTE = 'api/artifacts.diff'
/** Document-relative Host route restoring a file to one snapshot revision. */
export const ARTIFACTS_RESTORE_ROUTE = 'api/artifacts.restore'

/** One recorded artifact revision returned by the Host. */
export interface ClientArtifactRevision {
  readonly id: string
  readonly sessionId: SessionId
  readonly turn: number
  readonly timestamp: number
  readonly path: string
  readonly absolutePath: string
  readonly sha256: string
  readonly size: number
  readonly binary: boolean
  readonly source: 'pre-edit' | 'file-tool' | 'workspace-scan' | 'pre-restore-backup' | 'restore'
}

/** One unified diff hunk returned by `api/artifacts.diff`. */
export interface ClientArtifactDiffHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: readonly string[]
}

/** Unified text or binary comparison response from `api/artifacts.diff`. */
export interface ClientArtifactDiff {
  readonly kind: 'text' | 'binary'
  readonly path: string
  readonly fromRevisionId: string
  readonly toRevisionId: string
  readonly added: number
  readonly deleted: number
  readonly coarse: boolean
  readonly hunks: readonly ClientArtifactDiffHunk[]
}

/**
 * Build the authenticated download URL for one historical revision's raw bytes.
 * @param sessionId - owning Session.
 * @param revisionId - target revision id.
 * @returns document-relative route URL.
 */
export function artifactBlobUrl(sessionId: SessionId, revisionId: string): string {
  return `${ARTIFACTS_BLOB_ROUTE}?${new URLSearchParams({ sessionId, revisionId })}`
}

function canFetchDocumentRelative(): boolean {
  if (typeof fetch !== 'function') return false
  if (typeof window === 'undefined') return true
  const protocol = window.location.protocol
  return protocol === 'http:' || protocol === 'https:'
}

/**
 * Fetch recorded revisions for one file in a Session.
 * @param sessionId - owning Session.
 * @param filePath - workspace-relative or absolute path.
 * @param signal - optional cancellation signal.
 * @returns chronological list of revisions, or empty array when unavailable.
 */
export async function fetchArtifactRevisions(
  sessionId: SessionId,
  filePath: string,
  signal?: AbortSignal,
): Promise<readonly ClientArtifactRevision[]> {
  if (!canFetchDocumentRelative()) return []
  const url = `${ARTIFACTS_REVISIONS_ROUTE}?${new URLSearchParams({ sessionId, path: filePath })}`
  try {
    const response = await fetch(url, { signal: signal ?? null })
    if (!response.ok) return []
    const parsed: unknown = await response.json()
    if (typeof parsed !== 'object' || parsed === null || !('revisions' in parsed)) return []
    const revisions = (parsed as { readonly revisions?: unknown }).revisions
    return Array.isArray(revisions) ? (revisions as readonly ClientArtifactRevision[]) : []
  } catch (error: unknown) {
    // Snapshot listing is additive; offline/unmounted environments degrade cleanly to empty.
    void error
    return []
  }
}

/**
 * Fetch unified text diff comparing a historical revision against the current file on disk.
 * @param sessionId - owning Session.
 * @param fromRevisionId - historical revision id.
 * @param signal - optional cancellation signal.
 * @returns diff payload, or undefined on failure.
 */
export async function fetchArtifactDiffAgainstCurrent(
  sessionId: SessionId,
  fromRevisionId: string,
  signal?: AbortSignal,
): Promise<ClientArtifactDiff | undefined> {
  if (typeof fetch !== 'function') return undefined
  const url = `${ARTIFACTS_DIFF_ROUTE}?${new URLSearchParams({ sessionId, from: fromRevisionId, to: 'current' })}`
  try {
    const response = await fetch(url, { signal: signal ?? null })
    if (!response.ok) return undefined
    return (await response.json()) as ClientArtifactDiff
  } catch (error: unknown) {
    // Diff read failures surface cleanly in the snapshot modal retry state.
    void error
    return undefined
  }
}

/**
 * Fetch UTF-8 text preview of a historical text revision.
 * @param sessionId - owning Session.
 * @param revisionId - historical revision id.
 * @param signal - optional cancellation signal.
 * @returns decoded text, or undefined on failure.
 */
export async function fetchArtifactTextContent(
  sessionId: SessionId,
  revisionId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (typeof fetch !== 'function') return undefined
  try {
    const response = await fetch(artifactBlobUrl(sessionId, revisionId), { signal: signal ?? null })
    if (!response.ok) return undefined
    return await response.text()
  } catch (error: unknown) {
    // Blob read failure leaves the modal responsive with fallback notice.
    void error
    return undefined
  }
}

/**
 * Request safe Host restoration of one historical revision (recording a pre-restore backup first).
 * @param sessionId - owning Session.
 * @param revisionId - revision id to restore.
 * @returns whether restoration succeeded plus optional failure message.
 */
export async function restoreArtifactRevision(
  sessionId: SessionId,
  revisionId: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  if (typeof fetch !== 'function') return { ok: false, error: 'fetch unavailable' }
  try {
    const response = await fetch(ARTIFACTS_RESTORE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, revisionId }),
    })
    if (response.ok) return { ok: true }
    const text = await response.text()
    return { ok: false, error: text || `HTTP ${String(response.status)}` }
  } catch (error: unknown) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
