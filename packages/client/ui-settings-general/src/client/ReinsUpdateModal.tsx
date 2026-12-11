/** Confirmation dialog for Reins self-updates with active-task busy gating. */
import clsx from 'clsx'
import { Button, Modal, IconWarningOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { pickChangelogText, type ReinsChangelogItemKind } from '../changelog.ts'
import type { ReinsUpdateSource } from './reins-update-source.ts'
import css from './ReinsUpdateModal.module.css'

/** Injected face for the Reins self-update confirmation overlay. */
export interface ReinsUpdateModalInjected {
  readonly close: () => void
  readonly refresh: () => Promise<unknown>
  readonly apply: () => Promise<void>
  readonly getLocale?: () => string
  readonly hooks: {
    readonly reinsUpdate: ReinsUpdateSource['store']
  }
}

/** Props composed by the `shell.overlay` slot. */
export type ReinsUpdateModalProps =
  PropsRuntime<'shell.overlay'> & PropsLocale<'settings'> & InjectFace<ReinsUpdateModalInjected>

/**
 * Confirm installing a verified Reins update and restarting the background daemon.
 * Blocks installation with a clear warning whenever live sessions, queued messages,
 * or background jobs are active on the Host.
 * @param props - Observable Reins update state, actions, and localized copy.
 * @returns The confirmation modal while open, or null.
 */
export function ReinsUpdateModal({ useReinsUpdate, close, refresh, apply, getLocale, t }: ReinsUpdateModalProps) {
  const view = useReinsUpdate(value => value)
  if (!view.dialogOpen || !view.available) return null

  const status = view.status
  const tasks = view.blockedTasks ?? status?.tasks
  const isBusy = tasks?.busy === true
  const isInstalling = view.applying || status?.phase === 'installing'
  const canApply = !isBusy && !isInstalling && status?.phase === 'ready' && status.targetVersion !== undefined
  const currentVersion = status?.currentVersion ?? t('hostRelease.unknown')
  const targetVersion = status?.targetVersion ?? t('hostRelease.unknown')
  const pendingReleases = status?.pendingReleases ?? []
  const locale = getLocale?.() ?? (typeof document !== 'undefined' && document.documentElement.lang !== ''
    ? document.documentElement.lang
    : 'zh')

  const previewKindClass = (kind: ReinsChangelogItemKind): string => {
    switch (kind) {
      case 'feature': return clsx(css.previewKind, css.previewKindFeature)
      case 'improvement': return clsx(css.previewKind, css.previewKindImprovement)
      case 'fix': return clsx(css.previewKind, css.previewKindFix)
    }
  }

  const previewKindLabel = (kind: ReinsChangelogItemKind): string => {
    switch (kind) {
      case 'feature': return t('reins.changelog.kind.feature')
      case 'improvement': return t('reins.changelog.kind.improvement')
      case 'fix': return t('reins.changelog.kind.fix')
    }
  }

  const countParts: string[] = []
  if (tasks !== undefined) {
    if (tasks.activeAgentCount > 0) {
      countParts.push(t('reins.update.busy.agents', { count: tasks.activeAgentCount }))
    }
    if (tasks.queuedMessageCount > 0) {
      countParts.push(t('reins.update.busy.queued', { count: tasks.queuedMessageCount }))
    }
    if (tasks.activeJobCount > 0) {
      countParts.push(t('reins.update.busy.jobs', { count: tasks.activeJobCount }))
    }
  }

  return (
    <Modal
      open
      title={t('reins.update.modal.title')}
      description={isInstalling ? t('reins.update.modal.installingDescription') : t('reins.update.modal.description')}
      closeLabel={t('close')}
      onClose={close}
      className={clsx(css.dialog)}
      footer={(
        <>
          <Button variant="outline" disabled={isInstalling} onClick={close}>
            {t('reins.update.modal.later')}
          </Button>
          {isBusy ? (
            <Button variant="primary" data-modal-autofocus onClick={() => { void refresh() }}>
              {t('reins.update.modal.recheck')}
            </Button>
          ) : (
            <Button
              variant="primary"
              data-modal-autofocus
              disabled={!canApply}
              onClick={() => { void apply() }}
            >
              {isInstalling ? t('reins.update.modal.restarting') : t('desktop.update.ready')}
            </Button>
          )}
        </>
      )}
    >
      <div className={css.body}>
        <div className={css.transitions}>
          <span className={css.label}>{t('reins.update.modal.versionLabel')}</span>
          <span className={`${css.version} ${css.current}`}>{currentVersion}</span>
          <span aria-hidden="true" className={css.arrow} />
          <span className={`${css.version} ${css.target}`}>{targetVersion}</span>
        </div>

        {pendingReleases.length > 0 && (
          <div className={css.previewSection} data-reins-update-preview="">
            <div className={css.previewHeading}>{t('reins.changelog.previewTitle')}</div>
            <div className={css.previewList}>
              {pendingReleases.map(release => (
                <section key={release.version} className={css.previewRelease} data-preview-version={release.version}>
                  <div className={css.previewReleaseHead}>
                    <span className={css.previewReleaseTitle}>{pickChangelogText(release.title, locale)}</span>
                    <span className={css.previewVersion}>{release.version}</span>
                  </div>
                  <ul className={css.previewItems}>
                    {release.highlights.map(item => (
                      <li key={item.id} className={css.previewItem}>
                        <div className={css.previewItemRow}>
                          <span className={previewKindClass(item.kind)}>{previewKindLabel(item.kind)}</span>
                          <span className={css.previewItemTitle}>{pickChangelogText(item.title, locale)}</span>
                        </div>
                        <span className={css.previewItemDesc}>{pickChangelogText(item.description, locale)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          </div>
        )}

        {isBusy && (
          <div className={css.busyBox} role="alert">
            <IconWarningOutlineRegular size={16} className={css.busyIcon} aria-hidden="true" />
            <div className={css.busyContent}>
              <div>{t('reins.update.modal.busyWarning')}</div>
              {countParts.length > 0 && (
                <div className={css.busyCounts}>{countParts.join(' · ')}</div>
              )}
            </div>
          </div>
        )}

        {isInstalling && (
          <div className={css.installingHint}>{t('reins.update.modal.installingHint')}</div>
        )}

        {view.actionError !== undefined && !isBusy && (
          <div className={css.errorText} role="alert">
            {view.actionError === 'apply-failed' || view.actionError === 'check-failed'
              ? t('desktop.update.installFailed')
              : view.actionError}
          </div>
        )}
      </div>
    </Modal>
  )
}
