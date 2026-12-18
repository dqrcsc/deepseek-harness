/** Settings -> General -> Updates row for Reins background auto-updates. */
import { useCallback } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ReinsUpdateSource } from './reins-update-source.ts'
import css from './ReinsUpdateRow.module.css'

/** Injected face for the Reins self-update row in General settings. */
export interface ReinsUpdateRowInjected {
  readonly checkNow: () => Promise<void>
  readonly openDialog: () => void
  readonly openChangelog?: () => void
  readonly hooks: {
    readonly reinsUpdate: ReinsUpdateSource['store']
  }
}

/** Props composed by the `settings.general.group.updates.item` slot. */
export type ReinsUpdateRowProps =
  PropsRuntime<'settings.general.group.updates.item'> & PropsLocale<'settings'> & InjectFace<ReinsUpdateRowInjected>

/**
 * Render Reins auto-update status, manual check trigger, and install-and-restart action.
 * Renders nothing outside Reins daemon sessions.
 * @param props - Observable Reins update state, actions, and localized copy.
 * @returns Settings row element, or null when unavailable.
 */
export function ReinsUpdateRow({ useReinsUpdate, checkNow, openDialog, openChangelog, t }: ReinsUpdateRowProps) {
  const view = useReinsUpdate(value => value)
  const handleCheckNow = useCallback(() => { void checkNow() }, [checkNow])
  if (!view.available || view.status === undefined) return null

  const { status, checking, applying } = view
  const busyPhase = checking || applying
    || status.phase === 'checking'
    || status.phase === 'downloading'
    || status.phase === 'verifying'
    || status.phase === 'installing'

  let description: string
  if (applying || status.phase === 'installing') {
    description = t('reins.update.row.installing', { version: status.targetVersion ?? status.currentVersion })
  } else if (status.phase === 'ready' && status.targetVersion !== undefined) {
    description = t('reins.update.row.ready', { version: status.targetVersion })
  } else if (status.phase === 'downloading') {
    description = t('reins.update.row.downloading', {
      version: status.targetVersion ?? '',
      percent: status.percent ?? 0,
    })
  } else if (status.phase === 'verifying') {
    description = t('reins.update.row.verifying', { version: status.targetVersion ?? '' })
  } else if (checking || status.phase === 'checking') {
    description = t('desktop.update.checking')
  } else if (status.phase === 'error' || view.actionError === 'check-failed') {
    description = t('reins.update.row.error')
  } else {
    description = t('reins.update.row.upToDate', { version: status.currentVersion })
  }

  const ready = status.phase === 'ready' && status.targetVersion !== undefined
  const errorDetail = !checking && !applying && status.phase === 'error' && status.error !== undefined && status.error !== ''
    ? status.error
    : undefined

  return (
    <div className={css.row} role="group" aria-label={t('reins.update.row.title')}>
      <div className={css.rowText}>
        <div className={css.titleRow}>
          <span className={css.title}>{t('reins.update.row.title')}</span>
          {ready && <span className={css.readyDot} data-reins-update-ready-dot="" aria-hidden="true" />}
        </div>
        <div className={css.description}>{description}</div>
        {errorDetail !== undefined && (
          <div className={css.errorDetail} data-reins-update-error-detail="" title={errorDetail}>
            {errorDetail}
          </div>
        )}
      </div>
      <div className={css.actions}>
        {openChangelog !== undefined && (
          <Button variant="outline" data-reins-open-changelog="" onClick={openChangelog}>
            {t('reins.changelog.button')}
          </Button>
        )}
        {ready ? (
          <Button variant="primary" disabled={applying} onClick={openDialog}>
            {t('desktop.update.ready')}
          </Button>
        ) : (
          <Button variant="outline" disabled={busyPhase} onClick={handleCheckNow}>
            {t('reins.update.row.checkNow')}
          </Button>
        )}
      </div>
    </div>
  )
}
