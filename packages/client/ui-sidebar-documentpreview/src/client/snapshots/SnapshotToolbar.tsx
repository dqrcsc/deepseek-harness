/**
 * Header version selector and restore modal for persistent non-Git artifact snapshots.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, Menu, Modal, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  artifactBlobUrl,
  fetchArtifactDiffAgainstCurrent,
  fetchArtifactRevisions,
  fetchArtifactTextContent,
  restoreArtifactRevision,
  type ClientArtifactDiff,
  type ClientArtifactRevision,
} from './api.ts'
import css from './SnapshotToolbar.module.css'

/** Props for {@link SnapshotToolbar}. */
export interface SnapshotToolbarProps extends PropsLocale<'sidebarDocumentPreview'> {
  readonly sessionId: SessionId
  readonly path: string
  readonly observedVersion: string | undefined
  readonly onRestored: () => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function isPreviewableImage(path: string): boolean {
  return /\.(?:png|svg|jpg|jpeg|gif|webp)$/i.test(path)
}

/**
 * Compact header dropdown listing recorded Turn snapshots for the active preview file,
 * opening a diff/preview & safe-restore dialog when a historical revision is selected.
 * @param props - session identity, file path, observed file version trigger, restore callback, and locale.
 * @returns version menu + modal when revisions exist, otherwise null.
 */
export function SnapshotToolbar({
  sessionId, path, observedVersion, onRestored, t,
}: SnapshotToolbarProps): ReactNode {
  const [revisions, setRevisions] = useState<readonly ClientArtifactRevision[]>([])
  const [menuOpen, setMenuOpen] = useState(false)
  const [selected, setSelected] = useState<ClientArtifactRevision | null>(null)
  const [mode, setMode] = useState<'diff' | 'raw'>('diff')
  const [diff, setDiff] = useState<ClientArtifactDiff | undefined>(undefined)
  const [rawText, setRawText] = useState<string | undefined>(undefined)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void fetchArtifactRevisions(sessionId, path, controller.signal).then((list) => {
      if (!controller.signal.aborted) setRevisions(list)
    })
    return () => { controller.abort() }
  }, [sessionId, path, observedVersion, refreshNonce])

  useEffect(() => {
    if (selected === null) {
      setDiff(undefined)
      setRawText(undefined)
      setRestoreError(null)
      return
    }
    const controller = new AbortController()
    setLoadingDetail(true)
    setRestoreError(null)
    if (selected.binary) {
      setDiff(undefined)
      setRawText(undefined)
      setLoadingDetail(false)
      return () => { controller.abort() }
    }
    void Promise.all([
      fetchArtifactDiffAgainstCurrent(sessionId, selected.id, controller.signal),
      fetchArtifactTextContent(sessionId, selected.id, controller.signal),
    ]).then(([loadedDiff, loadedText]) => {
      if (controller.signal.aborted) return
      setDiff(loadedDiff)
      setRawText(loadedText)
      setLoadingDetail(false)
    })
    return () => { controller.abort() }
  }, [selected, sessionId])

  const menuItems = useMemo<MenuEntry[]>(() => {
    return [...revisions].reverse().map((rev, reverseIdx) => {
      const ordinal = revisions.length - reverseIdx
      const tag = rev.source === 'pre-restore-backup'
        ? t('snapshots.sourceBackup')
        : rev.source === 'restore'
          ? t('snapshots.sourceRestore')
          : t('snapshots.draftLabel', { index: ordinal, turn: rev.turn })
      return {
        id: rev.id,
        label: `${tag} · ${formatClock(rev.timestamp)} · ${formatBytes(rev.size)}`,
      }
    })
  }, [revisions, t])

  if (revisions.length === 0) return null

  const confirmRestore = async (): Promise<void> => {
    if (selected === null || restoring) return
    setRestoring(true)
    setRestoreError(null)
    const outcome = await restoreArtifactRevision(sessionId, selected.id)
    setRestoring(false)
    if (!outcome.ok) {
      setRestoreError(outcome.error)
      return
    }
    setSelected(null)
    setRefreshNonce(n => n + 1)
    onRestored()
  }

  return (
    <>
      <Menu
        open={menuOpen}
        align="end"
        portal
        dense
        onClose={() => { setMenuOpen(false) }}
        items={menuItems}
        onSelect={(id) => {
          setMenuOpen(false)
          const matched = revisions.find(item => item.id === id)
          if (matched !== undefined) {
            setMode('diff')
            setSelected(matched)
          }
        }}
        anchor={(
          <button
            type="button"
            className={css.trigger}
            data-snapshot-history-trigger=""
            aria-label={t('snapshots.button', { count: revisions.length })}
            onClick={() => { setMenuOpen(open => !open) }}
          >
            {t('snapshots.button', { count: revisions.length })}
          </button>
        )}
      />
      {selected !== null && (
        <Modal
          open
          closeLabel={t('snapshots.close')}
          onClose={() => { setSelected(null) }}
          title={t('snapshots.modalTitle', { turn: selected.turn, time: formatClock(selected.timestamp) })}
        >
          <div className={css.modalBody}>
            <div className={css.metaRow}>
              <span className={css.pill}>{formatBytes(selected.size)}</span>
              <span className={css.pill}>{selected.sha256.slice(0, 10)}</span>
              {selected.binary && <span className={css.pill}>{t('snapshots.binaryBadge')}</span>}
            </div>
            {selected.binary ? (
              <>
                {isPreviewableImage(selected.path) && (
                  <img
                    className={css.imagePreview}
                    src={artifactBlobUrl(sessionId, selected.id)}
                    alt={selected.path}
                  />
                )}
                <p className={css.binaryNotice}>{t('snapshots.binaryHint')}</p>
              </>
            ) : (
              <>
                <div className={css.tabs}>
                  <Button size="sm" variant={mode === 'diff' ? 'primary' : 'outline'} onClick={() => { setMode('diff') }}>
                    {t('snapshots.tabDiff')}
                  </Button>
                  <Button size="sm" variant={mode === 'raw' ? 'primary' : 'outline'} onClick={() => { setMode('raw') }}>
                    {t('snapshots.tabRaw')}
                  </Button>
                </div>
                {loadingDetail ? (
                  <p className={css.backupHint}>{t('loading')}</p>
                ) : mode === 'diff' ? (
                  <pre className={css.diffBox}>
                    {diff === undefined || diff.hunks.length === 0 ? (
                      <span className={css.diffCtx}>{t('snapshots.noDiff')}</span>
                    ) : diff.hunks.map((hunk, hunkIndex) => (
                      <span key={hunkIndex}>
                        <span className={css.diffHunk}>
                          {`@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`}
                        </span>
                        {hunk.lines.map((line, lineIndex) => (
                          <span
                            key={lineIndex}
                            className={line.startsWith('+') ? css.diffAdd : line.startsWith('-') ? css.diffDel : css.diffCtx}
                          >
                            {line}
                          </span>
                        ))}
                      </span>
                    ))}
                  </pre>
                ) : (
                  <pre className={css.diffBox}>{rawText ?? ''}</pre>
                )}
              </>
            )}
            <p className={css.backupHint}>{t('snapshots.backupHint')}</p>
            {restoreError !== null && <p className={css.error} role="alert">{restoreError}</p>}
            <div className={css.actions}>
              <a
                href={artifactBlobUrl(sessionId, selected.id)}
                download
              >
                <Button size="sm" variant="outline">{t('snapshots.download')}</Button>
              </a>
              <Button size="sm" variant="ghost" onClick={() => { setSelected(null) }}>
                {t('snapshots.close')}
              </Button>
              <Button size="sm" variant="primary" disabled={restoring} onClick={() => { void confirmRestore() }}>
                {restoring ? t('snapshots.restoring') : t('snapshots.restore')}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}
