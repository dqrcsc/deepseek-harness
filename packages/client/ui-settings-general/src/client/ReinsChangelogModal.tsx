/**
 * Unified Reins Changelog & What's New dialog mounted in `shell.overlay`.
 * Supports automatic post-upgrade highlights (`whats-new`) and full filterable
 * release history (`history`), with guarded one-click quick-try actions.
 */
import { useState } from 'react'
import clsx from 'clsx'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  compareReinsVersions,
  isValidReinsVersion,
  pickChangelogText,
  type ReinsChangelogAction,
  type ReinsChangelogItemKind,
  type ReinsChangelogRelease,
} from '../changelog.ts'
import type { ReinsChangelogSource } from './reins-changelog-source.ts'
import css from './ReinsChangelogModal.module.css'

/** Filter tab selection in history timeline mode. */
type FilterKind = 'all' | ReinsChangelogItemKind

/** Injected face for {@link ReinsChangelogModal}. */
export interface ReinsChangelogModalInjected {
  readonly close: () => void
  readonly switchToHistory: () => void
  readonly canRunAction: (action: ReinsChangelogAction) => boolean
  readonly runAction: (action: ReinsChangelogAction) => void
  readonly hooks: {
    readonly changelog: ReinsChangelogSource['store']
    readonly locale: HostObservable<string>
  }
}

/** Props composed by the `shell.overlay` slot. */
export type ReinsChangelogModalProps =
  PropsRuntime<'shell.overlay'> & PropsLocale<'settings'> & InjectFace<ReinsChangelogModalInjected>

const FILTER_OPTIONS: readonly FilterKind[] = ['all', 'feature', 'improvement', 'fix']

function kindBadgeClass(kind: ReinsChangelogItemKind): string {
  switch (kind) {
    case 'feature': return clsx(css.kindBadge, css.kindFeature)
    case 'improvement': return clsx(css.kindBadge, css.kindImprovement)
    case 'fix': return clsx(css.kindBadge, css.kindFix)
  }
}

function isReleaseUnread(release: ReinsChangelogRelease, lastSeenVersion: string | undefined): boolean {
  if (lastSeenVersion === undefined || !isValidReinsVersion(lastSeenVersion)) return false
  return compareReinsVersions(release.version, lastSeenVersion) > 0
}

/**
 * Render the What's New or Release History modal when open.
 * @param props - Observable changelog state, locale, action callbacks, and copy.
 * @returns The changelog modal while open, or null.
 */
export function ReinsChangelogModal({
  useChangelog,
  useLocale,
  close,
  switchToHistory,
  canRunAction,
  runAction,
  t,
}: ReinsChangelogModalProps) {
  const view = useChangelog(value => value)
  const locale = useLocale(value => value)
  const [filter, setFilter] = useState<FilterKind>('all')

  if (!view.open) return null

  const isWhatsNew = view.mode === 'whats-new'
  const baseReleases = isWhatsNew && view.whatsNewReleases.length > 0
    ? view.whatsNewReleases
    : view.allReleases

  const visibleReleases = isWhatsNew || filter === 'all'
    ? baseReleases
    : baseReleases
      .map(release => ({
        ...release,
        highlights: release.highlights.filter(item => item.kind === filter),
      }))
      .filter(release => release.highlights.length > 0)

  const kindLabel = (kind: ReinsChangelogItemKind): string => {
    switch (kind) {
      case 'feature': return t('reins.changelog.kind.feature')
      case 'improvement': return t('reins.changelog.kind.improvement')
      case 'fix': return t('reins.changelog.kind.fix')
    }
  }

  const filterLabel = (kind: FilterKind): string => {
    switch (kind) {
      case 'all': return t('reins.changelog.filter.all')
      case 'feature': return t('reins.changelog.filter.feature')
      case 'improvement': return t('reins.changelog.filter.improvement')
      case 'fix': return t('reins.changelog.filter.fix')
    }
  }

  return (
    <Modal
      open
      title={isWhatsNew ? t('reins.changelog.whatsNewTitle') : t('reins.changelog.historyTitle')}
      description={isWhatsNew ? t('reins.changelog.whatsNewSubtitle') : t('reins.changelog.historySubtitle')}
      closeLabel={t('close')}
      onClose={close}
      {...(css.dialog === undefined ? {} : { className: css.dialog })}
      footer={(
        <>
          {isWhatsNew && (
            <Button variant="outline" onClick={() => { setFilter('all'); switchToHistory() }}>
              {t('reins.changelog.viewAll')}
            </Button>
          )}
          <Button variant="primary" data-modal-autofocus onClick={close}>
            {t('reins.changelog.gotIt')}
          </Button>
        </>
      )}
    >
      <div className={css.body} data-reins-changelog-mode={view.mode}>
        {!isWhatsNew && (
          <div className={css.filterBar} role="tablist" aria-label={t('reins.changelog.historyTitle')}>
            {FILTER_OPTIONS.map(option => (
              <button
                key={option}
                type="button"
                role="tab"
                aria-selected={filter === option}
                className={clsx(css.filterPill, filter === option && css.filterPillActive)}
                onClick={() => { setFilter(option) }}
              >
                {filterLabel(option)}
              </button>
            ))}
          </div>
        )}

        <div className={css.timeline}>
          {visibleReleases.length === 0 ? (
            <p className={css.empty}>{t('reins.changelog.empty')}</p>
          ) : visibleReleases.map((release) => {
            const isCurrent = view.currentVersion !== undefined
              && isValidReinsVersion(view.currentVersion)
              && compareReinsVersions(release.version, view.currentVersion) === 0
            const unread = isReleaseUnread(release, view.lastSeenVersion)
            return (
              <section key={release.version} className={css.releaseCard} data-changelog-version={release.version}>
                <div className={css.releaseHeader}>
                  <div className={css.releaseVersionGroup}>
                    <span className={css.versionTag}>{release.version}</span>
                    {isCurrent && (
                      <span className={css.currentBadge} data-changelog-current="">
                        {t('reins.changelog.badge.current')}
                      </span>
                    )}
                    {unread && (
                      <span className={css.newBadge} data-changelog-new="">
                        {t('reins.changelog.badge.new')}
                      </span>
                    )}
                  </div>
                  <span className={css.releaseDate}>{release.date}</span>
                </div>
                <h4 className={css.releaseTitle}>{pickChangelogText(release.title, locale)}</h4>
                <p className={css.releaseSummary}>{pickChangelogText(release.summary, locale)}</p>
                <div className={css.highlights}>
                  {release.highlights.map((item) => {
                    const action = item.action.kind !== 'none' && canRunAction(item.action)
                      ? item.action
                      : undefined
                    return (
                      <div key={item.id} className={css.highlightItem} data-changelog-highlight={item.id}>
                        <div className={css.highlightTop}>
                          <div className={css.highlightTitleGroup}>
                            <span className={kindBadgeClass(item.kind)}>{kindLabel(item.kind)}</span>
                            <span className={css.highlightTitle}>{pickChangelogText(item.title, locale)}</span>
                          </div>
                          {action && (
                            <Button
                              size="sm"
                              variant="outline"
                              data-changelog-action={item.id}
                              onClick={() => { runAction(action) }}
                            >
                              {pickChangelogText(action.label, locale)}
                            </Button>
                          )}
                        </div>
                        <p className={css.highlightDesc}>{pickChangelogText(item.description, locale)}</p>
                      </div>
                    )
                  })}
                </div>
              </section>
            )
          })}
        </div>
      </div>
    </Modal>
  )
}
