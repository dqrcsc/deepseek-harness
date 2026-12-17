/**
 * Searchable, filterable Task -> Session token usage breakdown section with
 * expandable linked-session lists, lazy per-turn drill-down, one-click jump to session,
 * and filtered CSV/JSON export.
 */
import { Fragment, useCallback, useMemo, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconDownloadOutlineRegular,
  IconLoadingOutlineRegular,
  IconRightUpOutlineRegular,
  IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  formatCompactDateTime,
  formatCompactTokens,
  formatExactTokens,
  formatPercent,
  serializeUsageBreakdownCsv,
  serializeUsageBreakdownJson,
  type ClientUsageBreakdownItem,
  type ClientUsageBreakdownReport,
  type ClientUsageGroupBy,
  type ClientUsageItemKind,
  type ClientUsageKindFilter,
  type ClientUsageSortKey,
} from '../usage.ts'
import {
  formatDualModelInline,
  formatDualModelKeyInline,
  resolveModelAlias,
  type ModelLabelMap,
} from '../model-display.ts'
import type { SettingsKey } from './locales.ts'
import type { UsageDashboardView, UsageSessionDetailState } from './usage-source.ts'
import css from './UsageDashboardPage.module.css'

/** Props for {@link UsageBreakdownSection}. */
export interface UsageBreakdownSectionProps {
  /** Reactive usage dashboard snapshot. */
  readonly view: UsageDashboardView
  /** Switch task vs standalone session grouping. */
  readonly onChangeGroupBy: (groupBy: ClientUsageGroupBy) => void
  /** Update free-text search query. */
  readonly onChangeSearch: (query: string) => void
  /** Filter by workspace id or `"all"`. */
  readonly onChangeWorkspace: (workspaceId: string) => void
  /** Filter by source kind. */
  readonly onChangeKind: (kind: ClientUsageKindFilter) => void
  /** Filter by `provider/model` or `"all"`. */
  readonly onChangeModel: (model: string) => void
  /** Change breakdown sort metric. */
  readonly onChangeSort: (sort: ClientUsageSortKey) => void
  /** Clear or set single-day breakdown lock. */
  readonly onChangeDateLock: (date: string | null) => void
  /** Reset all search, facet, and day-lock filters. */
  readonly onResetFilters: () => void
  /** Navigate to another breakdown page. */
  readonly onChangePage: (page: number) => void
  /** Retry loading breakdown after a failure. */
  readonly onRetryBreakdown: () => void
  /** Lazily load per-turn details for one session. */
  readonly onLoadSessionDetail: (sessionId: string, force?: boolean) => void
  /** Jump directly to a session in the workspace conversation surface. */
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  /** Trigger browser download for exported CSV/JSON payloads. */
  readonly onDownloadFile: (filename: string, content: string, mimeType: string) => void
  /** Localized translator from `settings` namespace. */
  readonly t: PropsLocale<'settings'>['t']
}

const GROUP_OPTIONS: readonly ClientUsageGroupBy[] = ['task', 'session']
const KIND_OPTIONS: readonly ClientUsageKindFilter[] = ['all', 'schedule', 'session', 'subagent', 'side', 'unattributed']
const SORT_OPTIONS: readonly ClientUsageSortKey[] = [
  'totalTokens',
  'inputTokens',
  'outputTokens',
  'requests',
  'cacheHitRate',
  'lastActiveAt',
]

function kindLabelKey(kind: ClientUsageKindFilter | ClientUsageItemKind): SettingsKey {
  switch (kind) {
    case 'schedule': return 'reins.usage.breakdown.kind.schedule'
    case 'session': return 'reins.usage.breakdown.kind.session'
    case 'subagent': return 'reins.usage.breakdown.kind.subagent'
    case 'side': return 'reins.usage.breakdown.kind.side'
    case 'unattributed': return 'reins.usage.breakdown.kind.unattributed'
    case 'all':
    default: return 'reins.usage.breakdown.kind.all'
  }
}

function originToKind(origin: string | null, scheduleId: string | null, sessionId: string): ClientUsageItemKind {
  if (sessionId === '__unattributed__') return 'unattributed'
  if (origin === 'subagent') return 'subagent'
  if (origin === 'side') return 'side'
  if (scheduleId !== null) return 'schedule'
  return 'session'
}

function sortLabelKey(sort: ClientUsageSortKey): SettingsKey {
  switch (sort) {
    case 'inputTokens': return 'reins.usage.breakdown.sort.inputTokens'
    case 'outputTokens': return 'reins.usage.breakdown.sort.outputTokens'
    case 'requests': return 'reins.usage.breakdown.sort.requests'
    case 'cacheHitRate': return 'reins.usage.breakdown.sort.cacheHitRate'
    case 'lastActiveAt': return 'reins.usage.breakdown.sort.lastActiveAt'
    case 'totalTokens':
    default: return 'reins.usage.breakdown.sort.totalTokens'
  }
}

function purposeLabelKey(purpose: string): SettingsKey | undefined {
  switch (purpose) {
    case 'conversation': return 'reins.usage.purpose.conversation'
    case 'session-title': return 'reins.usage.purpose.sessionTitle'
    case 'memory-extract': return 'reins.usage.purpose.memoryExtract'
    case 'input-suggestion': return 'reins.usage.purpose.inputSuggestion'
    case 'compaction': return 'reins.usage.purpose.compaction'
    default: return undefined
  }
}

function kindBadgeClass(kind: ClientUsageItemKind): string | undefined {
  switch (kind) {
    case 'schedule': return css.kindBadgeSchedule
    case 'subagent': return css.kindBadgeSubagent
    case 'side': return css.kindBadgeSide
    case 'unattributed': return css.kindBadgeMuted
    case 'session':
    default: return css.kindBadgeSession
  }
}

function SessionTurnsPanel({
  sessionId,
  sessionTitle,
  entry,
  modelLabels,
  onRetry,
  t,
}: {
  readonly sessionId: string
  readonly sessionTitle: string
  readonly entry: UsageSessionDetailState | undefined
  readonly modelLabels: ModelLabelMap
  readonly onRetry: (sessionId: string) => void
  readonly t: PropsLocale<'settings'>['t']
}) {
  const handleRetry = useCallback(() => {
    onRetry(sessionId)
  }, [onRetry, sessionId])

  if (entry === undefined || entry.status === 'loading') {
    return (
      <div className={css.turnsBox} data-usage-turns-loading={sessionId}>
        <div className={css.turnsStatusLine}>
          <IconLoadingOutlineRegular size={14} className={css.spinner} />
          <span>{t('reins.usage.breakdown.turnsLoading')}</span>
        </div>
      </div>
    )
  }

  if (entry.status === 'error' || entry.detail === null) {
    return (
      <div className={css.turnsBox} data-usage-turns-error={sessionId}>
        <div className={css.turnsStatusLine}>
          <span>{t('reins.usage.breakdown.turnsError')}</span>
          <Button size="sm" variant="outline" onClick={handleRetry}>
            {t('reins.usage.retry')}
          </Button>
        </div>
      </div>
    )
  }

  const detail = entry.detail
  let turnsContent: ReactNode
  if (!detail.available) {
    turnsContent = <p className={css.turnsHint}>{t('reins.usage.breakdown.turnsUnavailable')}</p>
  } else if (detail.turns.length === 0) {
    turnsContent = <p className={css.turnsHint}>{t('reins.usage.breakdown.turnsEmpty')}</p>
  } else {
    turnsContent = (
      <div className={css.tableWrap}>
        <table className={clsx(css.table, css.subTable)}>
          <thead>
            <tr>
              <th>{t('reins.usage.breakdown.turn.col.turn')}</th>
              <th>{t('reins.usage.breakdown.turn.col.prompt')}</th>
              <th>{t('reins.usage.models.col.model')}</th>
              <th>{t('reins.usage.breakdown.turn.col.activity')}</th>
              <th className={css.numCell}>{t('reins.usage.models.col.input')}</th>
              <th className={css.numCell}>{t('reins.usage.models.col.cacheRead')}</th>
              <th className={css.numCell}>{t('reins.usage.models.col.output')}</th>
              <th className={css.numCell}>{t('reins.usage.models.col.total')}</th>
            </tr>
          </thead>
          <tbody>
            {detail.turns.map((turnRow) => {
              const topModel = turnRow.models[0]
              const realRoute = topModel === undefined ? '—' : `${topModel.provider} / ${topModel.model}`
              const alias = topModel === undefined
                ? undefined
                : resolveModelAlias(modelLabels, topModel.provider, topModel.model)
              const modelTitle = alias === undefined ? realRoute : `${alias} (${realRoute})`
              return (
                <tr key={turnRow.turn} data-usage-turn-row={String(turnRow.turn)}>
                  <td className={css.turnIndexCell}>
                    {`#${String(turnRow.turn)}`}
                    {turnRow.startedAt !== null && (
                      <span className={css.subNum}>{` ${formatCompactDateTime(turnRow.startedAt)}`}</span>
                    )}
                  </td>
                  <td
                    className={css.promptCell}
                    title={turnRow.promptPreview || t('reins.usage.breakdown.turn.noPrompt')}
                  >
                    {turnRow.promptPreview || t('reins.usage.breakdown.turn.noPrompt')}
                  </td>
                  <td className={css.compactModelCell} title={modelTitle}>
                    {alias !== undefined ? (
                      <div className={css.modelCellDual}>
                        <span className={css.modelAliasPrimary}>{alias}</span>
                        <span className={css.modelRealSub}>{realRoute}</span>
                      </div>
                    ) : (
                      realRoute
                    )}
                  </td>
                  <td className={css.activityCell}>
                    {t('reins.usage.breakdown.turn.stepsTools', {
                      steps: String(turnRow.steps),
                      tools: String(turnRow.toolCalls),
                    })}
                  </td>
                  <td className={css.numCell} title={formatExactTokens(turnRow.inputTokens)}>
                    {formatCompactTokens(turnRow.inputTokens)}
                  </td>
                  <td className={css.numCell} title={formatExactTokens(turnRow.cacheReadTokens)}>
                    <span>{formatCompactTokens(turnRow.cacheReadTokens)}</span>
                    {turnRow.cacheHitRate !== null && (
                      <span className={css.subNum}>{` (${formatPercent(turnRow.cacheHitRate)})`}</span>
                    )}
                  </td>
                  <td className={css.numCell} title={formatExactTokens(turnRow.outputTokens)}>
                    {formatCompactTokens(turnRow.outputTokens)}
                  </td>
                  <td className={clsx(css.numCell, css.totalCell)} title={formatExactTokens(turnRow.totalTokens)}>
                    {formatCompactTokens(turnRow.totalTokens)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <div className={css.turnsBox} data-usage-turns={sessionId}>
      <div className={css.turnsHeader}>
        <span className={css.turnsTitle}>
          {t('reins.usage.breakdown.turnsTitle', { title: sessionTitle })}
        </span>
        {detail.truncated && (
          <span className={css.cardHint}>
            {t('reins.usage.breakdown.turnsTruncated', { count: String(detail.turns.length) })}
          </span>
        )}
      </div>
      {turnsContent}
    </div>
  )
}

/**
 * Render the searchable Task -> Session usage breakdown card with expandable linked sessions,
 * lazy turn-level drill-down, one-click open-session navigation, and filtered CSV/JSON exports.
 * @param props - view state, filter/navigation callbacks, and translator.
 * @returns Task and session breakdown card element.
 */
export function UsageBreakdownSection({
  view,
  onChangeGroupBy,
  onChangeSearch,
  onChangeWorkspace,
  onChangeKind,
  onChangeModel,
  onChangeSort,
  onChangeDateLock,
  onResetFilters,
  onChangePage,
  onRetryBreakdown,
  onLoadSessionDetail,
  onOpenSession,
  onDownloadFile,
  t,
}: UsageBreakdownSectionProps) {
  const [expandedRowIds, setExpandedRowIds] = useState<Readonly<Record<string, boolean>>>({})
  const [expandedTurnSessionByRow, setExpandedTurnSessionByRow] = useState<Readonly<Record<string, string | null>>>({})

  const breakdown: ClientUsageBreakdownReport | null = view.breakdown

  const hasActiveFilters = useMemo(() => (
    view.breakdownDateLock !== null
    || view.searchQuery.trim().length > 0
    || view.workspaceFilter !== 'all'
    || view.kindFilter !== 'all'
    || view.modelFilter !== 'all'
    || view.sortBy !== 'totalTokens'
  ), [
    view.breakdownDateLock,
    view.searchQuery,
    view.workspaceFilter,
    view.kindFilter,
    view.modelFilter,
    view.sortBy,
  ])

  const handleToggleRow = useCallback((item: ClientUsageBreakdownItem) => {
    const nextOpen = expandedRowIds[item.id] !== true
    setExpandedRowIds(prev => ({ ...prev, [item.id]: nextOpen }))
    if (nextOpen) {
      let autoSessionId: string | null = null
      if (view.groupBy === 'session') {
        autoSessionId = item.primarySessionId
      } else if (item.sessions.length === 1) {
        autoSessionId = item.sessions[0]?.sessionId ?? null
      }
      if (autoSessionId !== null && autoSessionId !== '__unattributed__') {
        setExpandedTurnSessionByRow(prev => ({ ...prev, [item.id]: autoSessionId }))
        onLoadSessionDetail(autoSessionId)
      }
    }
  }, [expandedRowIds, view.groupBy, onLoadSessionDetail])

  const handleToggleTurns = useCallback((rowId: string, sessionId: string) => {
    const isSame = expandedTurnSessionByRow[rowId] === sessionId
    setExpandedTurnSessionByRow(prev => ({ ...prev, [rowId]: isSame ? null : sessionId }))
    if (!isSame) {
      onLoadSessionDetail(sessionId)
    }
  }, [expandedTurnSessionByRow, onLoadSessionDetail])

  const handleRetryDetail = useCallback((sessionId: string) => {
    onLoadSessionDetail(sessionId, true)
  }, [onLoadSessionDetail])

  const handleExportCsv = useCallback(() => {
    if (breakdown === null) return
    const suffix = breakdown.date ?? `${String(breakdown.days)}d-${breakdown.todayKey}`
    const csv = serializeUsageBreakdownCsv(breakdown, view.modelLabels)
    onDownloadFile(`reins-usage-${breakdown.groupBy}-${suffix}.csv`, csv, 'text/csv;charset=utf-8')
  }, [breakdown, onDownloadFile, view.modelLabels])

  const handleExportJson = useCallback(() => {
    if (breakdown === null) return
    const suffix = breakdown.date ?? `${String(breakdown.days)}d-${breakdown.todayKey}`
    const json = serializeUsageBreakdownJson(breakdown, view.modelLabels)
    onDownloadFile(`reins-usage-${breakdown.groupBy}-${suffix}.json`, json, 'application/json;charset=utf-8')
  }, [breakdown, onDownloadFile, view.modelLabels])

  const handlePrevPage = useCallback(() => {
    onChangePage(Math.max(0, view.breakdownPage - 1))
  }, [onChangePage, view.breakdownPage])

  const handleNextPage = useCallback(() => {
    onChangePage(view.breakdownPage + 1)
  }, [onChangePage, view.breakdownPage])

  if (view.breakdownStatus === 'unavailable' && breakdown === null) {
    return null
  }

  const totalPages = breakdown === null
    ? 1
    : Math.max(1, Math.ceil(breakdown.matchedCount / Math.max(1, breakdown.limit)))
  const rangeFrom = breakdown === null || breakdown.matchedCount === 0 ? 0 : breakdown.offset + 1
  const rangeTo = breakdown === null ? 0 : Math.min(breakdown.matchedCount, breakdown.offset + breakdown.items.length)
  const canExport = breakdown !== null && breakdown.items.length > 0

  return (
    <section className={css.card} data-usage-breakdown-card="">
      <div className={css.cardHeader}>
        <div className={css.cardTitleGroup}>
          <h2 className={css.cardTitle}>{t('reins.usage.breakdown.title')}</h2>
          {breakdown !== null && (
            <span className={css.cardHint} data-usage-breakdown-summary="">
              {t('reins.usage.breakdown.matchedSummary', {
                matched: String(breakdown.matchedCount),
                total: String(breakdown.totalCount),
                tokens: formatCompactTokens(breakdown.filteredTotals.totalTokens),
                hitRate: formatPercent(breakdown.filteredTotals.cacheHitRate),
              })}
            </span>
          )}
        </div>

        <div className={css.breakdownHeaderControls}>
          <div className={css.segmentedGroup} role="group" aria-label={t('reins.usage.breakdown.groupLabel')}>
            {GROUP_OPTIONS.map(mode => (
              <button
                key={mode}
                type="button"
                className={clsx(css.segmentBtn, view.groupBy === mode && css.segmentBtnActive)}
                aria-pressed={view.groupBy === mode}
                data-usage-group={mode}
                onClick={() => { onChangeGroupBy(mode) }}
              >
                {t(mode === 'task' ? 'reins.usage.breakdown.group.task' : 'reins.usage.breakdown.group.session')}
              </button>
            ))}
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!canExport}
            data-usage-breakdown-export-csv=""
            onClick={handleExportCsv}
          >
            <IconDownloadOutlineRegular size={14} />
            <span>{t('reins.usage.breakdown.exportCsv')}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!canExport}
            data-usage-breakdown-export-json=""
            onClick={handleExportJson}
          >
            <IconDownloadOutlineRegular size={14} />
            <span>{t('reins.usage.breakdown.exportJson')}</span>
          </Button>
        </div>
      </div>

      <div className={css.filterBar}>
        <div className={css.searchBox}>
          <IconSearchOutlineRegular size={14} className={css.searchIcon} />
          <input
            type="search"
            className={css.searchInput}
            value={view.searchQuery}
            placeholder={t('reins.usage.breakdown.searchPlaceholder')}
            aria-label={t('reins.usage.breakdown.searchLabel')}
            data-usage-search=""
            onChange={(event) => { onChangeSearch(event.currentTarget.value) }}
          />
          {view.searchQuery.length > 0 && (
            <button
              type="button"
              className={css.clearInputBtn}
              aria-label={t('reins.usage.breakdown.clearSearch')}
              onClick={() => { onChangeSearch('') }}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          )}
        </div>

        <select
          className={css.filterSelect}
          value={view.workspaceFilter}
          aria-label={t('reins.usage.breakdown.workspaceLabel')}
          data-usage-filter-workspace=""
          onChange={(event) => { onChangeWorkspace(event.currentTarget.value) }}
        >
          <option value="all">{t('reins.usage.breakdown.workspaceAll')}</option>
          {(breakdown?.facets.workspaces ?? []).map(ws => (
            <option key={ws.id} value={ws.id}>
              {`${ws.label} (${String(ws.count)})`}
            </option>
          ))}
        </select>

        <select
          className={css.filterSelect}
          value={view.kindFilter}
          aria-label={t('reins.usage.breakdown.kindLabel')}
          data-usage-filter-kind=""
          onChange={(event) => { onChangeKind(event.currentTarget.value as ClientUsageKindFilter) }}
        >
          {KIND_OPTIONS.map(kind => (
            <option key={kind} value={kind}>
              {t(kindLabelKey(kind))}
            </option>
          ))}
        </select>

        <select
          className={css.filterSelect}
          value={view.modelFilter}
          aria-label={t('reins.usage.breakdown.modelLabel')}
          data-usage-filter-model=""
          onChange={(event) => { onChangeModel(event.currentTarget.value) }}
        >
          <option value="all">{t('reins.usage.breakdown.modelAll')}</option>
          {(breakdown?.facets.models ?? []).map(m => (
            <option key={m.id} value={m.id}>
              {`${formatDualModelKeyInline(view.modelLabels, m.id)} (${String(m.count)})`}
            </option>
          ))}
        </select>

        <select
          className={css.filterSelect}
          value={view.sortBy}
          aria-label={t('reins.usage.breakdown.sortLabel')}
          data-usage-sort=""
          onChange={(event) => { onChangeSort(event.currentTarget.value as ClientUsageSortKey) }}
        >
          {SORT_OPTIONS.map(sort => (
            <option key={sort} value={sort}>
              {t(sortLabelKey(sort))}
            </option>
          ))}
        </select>

        {view.breakdownDateLock !== null && (
          <button
            type="button"
            className={css.dateLockPill}
            data-usage-date-lock-chip={view.breakdownDateLock}
            onClick={() => { onChangeDateLock(null) }}
          >
            <span>{t('reins.usage.breakdown.dateLocked', { date: view.breakdownDateLock })}</span>
            <IconCloseOutlineRegular size={12} />
          </button>
        )}

        {hasActiveFilters && (
          <button
            type="button"
            className={css.resetFilterBtn}
            data-usage-reset-filters=""
            onClick={onResetFilters}
          >
            {t('reins.usage.breakdown.resetFilters')}
          </button>
        )}
      </div>

      {view.breakdownError !== null && (
        <div className={css.inlineNotice} role="alert" data-usage-breakdown-error="">
          <span>{t('reins.usage.breakdown.loadError')}</span>
          <Button size="sm" variant="outline" onClick={onRetryBreakdown}>
            {t('reins.usage.retry')}
          </Button>
        </div>
      )}

      {view.breakdownStatus === 'loading' && breakdown === null && (
        <div className={css.breakdownLoading} data-usage-breakdown-loading="">
          <IconLoadingOutlineRegular size={18} className={css.spinner} />
        </div>
      )}

      {breakdown !== null && breakdown.items.length === 0 && (
        <div className={css.emptyState} data-usage-breakdown-empty="">
          <p className={css.stateTitle}>{t('reins.usage.breakdown.emptyTitle')}</p>
          <p className={css.stateDesc}>{t('reins.usage.breakdown.emptyDesc')}</p>
          {hasActiveFilters && (
            <Button size="sm" variant="outline" onClick={onResetFilters}>
              {t('reins.usage.breakdown.resetFilters')}
            </Button>
          )}
        </div>
      )}

      {breakdown !== null && breakdown.items.length > 0 && (
        <>
          <div className={css.tableWrap}>
            <table className={css.table} data-usage-breakdown-table="">
              <thead>
                <tr>
                  <th>{t('reins.usage.breakdown.col.item')}</th>
                  <th className={css.numCell}>{t('reins.usage.models.col.requests')}</th>
                  <th className={css.numCell}>{t('reins.usage.models.col.input')}</th>
                  <th className={css.numCell}>{t('reins.usage.models.col.cacheRead')}</th>
                  <th className={css.numCell}>{t('reins.usage.models.col.output')}</th>
                  <th className={css.numCell}>{t('reins.usage.models.col.total')}</th>
                  <th className={css.actionCol}>{t('reins.usage.breakdown.col.action')}</th>
                </tr>
              </thead>
              <tbody>
                {breakdown.items.map((item) => {
                  const isExpanded = expandedRowIds[item.id] === true
                  const activeTurnSessionId = expandedTurnSessionByRow[item.id] ?? null
                  const activeTurnSession = activeTurnSessionId === null
                    ? undefined
                    : item.sessions.find(s => s.sessionId === activeTurnSessionId)
                  const topModel = item.models[0]

                  return (
                    <Fragment key={item.id}>
                      <tr
                        className={clsx(css.breakdownRow, isExpanded && css.breakdownRowExpanded)}
                        data-usage-breakdown-row={item.id}
                      >
                        <td className={css.itemCell}>
                          <div className={css.itemMainRow}>
                            <button
                              type="button"
                              className={css.expandBtn}
                              aria-expanded={isExpanded}
                              aria-label={t(isExpanded ? 'reins.usage.breakdown.collapse' : 'reins.usage.breakdown.expand')}
                              data-usage-expand={item.id}
                              onClick={() => { handleToggleRow(item) }}
                            >
                              {isExpanded
                                ? <IconChevronDownOutlineRegular size={14} />
                                : <IconChevronRightOutlineRegular size={14} />}
                            </button>
                            <div className={css.itemTextBlock}>
                              <div className={css.itemTitleLine}>
                                <button
                                  type="button"
                                  className={css.itemTitleBtn}
                                  title={item.title}
                                  onClick={() => { handleToggleRow(item) }}
                                >
                                  {item.title}
                                </button>
                                <span className={clsx(css.kindBadge, kindBadgeClass(item.groupKind))}>
                                  {t(kindLabelKey(item.groupKind))}
                                </span>
                                {item.workspaceTitle !== null && (
                                  <span className={css.workspaceBadge} title={item.workspacePath ?? item.workspaceTitle}>
                                    {item.workspaceTitle}
                                  </span>
                                )}
                              </div>
                              <div className={css.itemSubLine}>
                                {item.scheduleTitle !== null && item.groupKind !== 'schedule' && (
                                  <span>{item.scheduleTitle}</span>
                                )}
                                {view.groupBy === 'task' && item.sessionCount > 1 && (
                                  <span>{t('reins.usage.breakdown.meta.sessions', { count: String(item.sessionCount) })}</span>
                                )}
                                {item.subagentCount > 0 && (
                                  <span>{t('reins.usage.breakdown.meta.subagents', { count: String(item.subagentCount) })}</span>
                                )}
                                {item.sidechatCount > 0 && (
                                  <span>{t('reins.usage.breakdown.meta.sidechats', { count: String(item.sidechatCount) })}</span>
                                )}
                                {topModel !== undefined && (() => {
                                  const topModelLabel = formatDualModelInline(view.modelLabels, topModel.provider, topModel.model, '/')
                                  return <span title={topModelLabel}>{topModelLabel}</span>
                                })()}
                                {item.lastActiveAt !== null && (
                                  <span>
                                    {t('reins.usage.breakdown.meta.lastActive', {
                                      time: formatCompactDateTime(item.lastActiveAt),
                                    })}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className={css.numCell}>{formatExactTokens(item.requests)}</td>
                        <td className={css.numCell} title={formatExactTokens(item.inputTokens)}>
                          {formatCompactTokens(item.inputTokens)}
                        </td>
                        <td className={css.numCell} title={formatExactTokens(item.cacheReadTokens)}>
                          <span>{formatCompactTokens(item.cacheReadTokens)}</span>
                          {item.cacheHitRate !== null && (
                            <span className={css.subNum}>{` (${formatPercent(item.cacheHitRate)})`}</span>
                          )}
                        </td>
                        <td className={css.numCell} title={formatExactTokens(item.outputTokens)}>
                          <span>{formatCompactTokens(item.outputTokens)}</span>
                          {item.reasoningTokens > 0 && (
                            <span className={css.subNum}>
                              {` · ${t('reins.usage.models.reasoningShort', { tokens: formatCompactTokens(item.reasoningTokens) })}`}
                            </span>
                          )}
                        </td>
                        <td className={clsx(css.numCell, css.totalCell)} title={formatExactTokens(item.totalTokens)}>
                          {formatCompactTokens(item.totalTokens)}
                        </td>
                        <td className={css.actionCol}>
                          {onOpenSession !== undefined && item.primarySessionId !== null && item.primarySessionOpenable && (() => {
                            const primaryId = item.primarySessionId
                            return (
                              <button
                                type="button"
                                className={css.openSessionBtn}
                                data-usage-open-session={primaryId}
                                onClick={() => { onOpenSession(primaryId) }}
                              >
                                <span>{t('reins.usage.breakdown.openSession')}</span>
                                <IconRightUpOutlineRegular size={12} />
                              </button>
                            )
                          })()}
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className={css.detailRow} data-usage-breakdown-detail={item.id}>
                          <td colSpan={7} className={css.detailCell}>
                            <div className={css.detailDrawer}>
                              {(item.models.length > 0 || item.purposes.length > 0) && (
                                <div className={css.detailSection}>
                                  <div className={css.detailSectionTitle}>
                                    {t('reins.usage.breakdown.modelsPurposes')}
                                  </div>
                                  <div className={css.detailChipRow}>
                                    {item.models.map((modelRow) => {
                                      const alias = resolveModelAlias(view.modelLabels, modelRow.provider, modelRow.model)
                                      const realRoute = `${modelRow.provider}/${modelRow.model}`
                                      const fullModel = formatDualModelInline(view.modelLabels, modelRow.provider, modelRow.model, '/')
                                      const statsSuffix = ` · ${formatCompactTokens(modelRow.totalTokens)} (${formatPercent(modelRow.cacheHitRate)})`
                                      return (
                                        <span key={`${modelRow.provider}:${modelRow.model}`} className={css.metricPill} title={fullModel}>
                                          {alias !== undefined ? (
                                            <>
                                              <span className={css.chipModelAlias}>{alias}</span>
                                              {` (${realRoute})${statsSuffix}`}
                                            </>
                                          ) : (
                                            `${realRoute}${statsSuffix}`
                                          )}
                                        </span>
                                      )
                                    })}
                                    {item.purposes.map((purposeRow) => {
                                      const key = purposeLabelKey(purposeRow.purpose)
                                      const label = key === undefined ? purposeRow.purpose : t(key)
                                      return (
                                        <span key={purposeRow.purpose} className={css.metricPill}>
                                          {`${label} · ${formatCompactTokens(purposeRow.totalTokens)}`}
                                        </span>
                                      )
                                    })}
                                  </div>
                                </div>
                              )}

                              {view.groupBy === 'task' && item.sessions.length > 0 && (
                                <div className={css.detailSection}>
                                  <div className={css.detailSectionTitle}>
                                    {t('reins.usage.breakdown.linkedSessions', { count: String(item.sessions.length) })}
                                  </div>
                                  <div className={css.tableWrap}>
                                    <table className={clsx(css.table, css.subTable)}>
                                      <thead>
                                        <tr>
                                          <th>{t('reins.usage.breakdown.col.item')}</th>
                                          <th className={css.numCell}>{t('reins.usage.models.col.requests')}</th>
                                          <th className={css.numCell}>{t('reins.usage.models.col.input')}</th>
                                          <th className={css.numCell}>{t('reins.usage.models.col.cacheRead')}</th>
                                          <th className={css.numCell}>{t('reins.usage.models.col.output')}</th>
                                          <th className={css.numCell}>{t('reins.usage.models.col.total')}</th>
                                          <th className={css.actionCol}>{t('reins.usage.breakdown.col.action')}</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {item.sessions.map((session) => {
                                          const sKind = originToKind(session.origin, session.scheduleId, session.sessionId)
                                          const turnsOpen = activeTurnSessionId === session.sessionId
                                          return (
                                            <tr key={session.sessionId} data-usage-linked-session={session.sessionId}>
                                              <td className={css.linkedSessionCell}>
                                                <div className={css.itemTitleLine}>
                                                  <span className={css.linkedSessionTitle} title={session.title}>
                                                    {session.title}
                                                  </span>
                                                  <span className={clsx(css.kindBadge, kindBadgeClass(sKind))}>
                                                    {t(kindLabelKey(sKind))}
                                                  </span>
                                                </div>
                                                <div className={css.itemSubLine}>
                                                  <span className={css.monoId}>{session.sessionId}</span>
                                                  {session.lastActiveAt !== null && (
                                                    <span>{formatCompactDateTime(session.lastActiveAt)}</span>
                                                  )}
                                                </div>
                                              </td>
                                              <td className={css.numCell}>{formatExactTokens(session.requests)}</td>
                                              <td className={css.numCell}>{formatCompactTokens(session.inputTokens)}</td>
                                              <td className={css.numCell}>
                                                <span>{formatCompactTokens(session.cacheReadTokens)}</span>
                                                {session.cacheHitRate !== null && (
                                                  <span className={css.subNum}>{` (${formatPercent(session.cacheHitRate)})`}</span>
                                                )}
                                              </td>
                                              <td className={css.numCell}>{formatCompactTokens(session.outputTokens)}</td>
                                              <td className={clsx(css.numCell, css.totalCell)}>
                                                {formatCompactTokens(session.totalTokens)}
                                              </td>
                                              <td className={css.actionCol}>
                                                <div className={css.linkedSessionActions}>
                                                  {session.sessionId !== '__unattributed__' && (
                                                    <button
                                                      type="button"
                                                      className={clsx(css.miniActionBtn, turnsOpen && css.miniActionBtnActive)}
                                                      data-usage-view-turns={session.sessionId}
                                                      onClick={() => { handleToggleTurns(item.id, session.sessionId) }}
                                                    >
                                                      {t(turnsOpen ? 'reins.usage.breakdown.hideTurns' : 'reins.usage.breakdown.viewTurns')}
                                                    </button>
                                                  )}
                                                  {onOpenSession !== undefined && session.openable && (
                                                    <button
                                                      type="button"
                                                      className={css.openSessionBtn}
                                                      data-usage-open-session={session.sessionId}
                                                      onClick={() => { onOpenSession(session.sessionId) }}
                                                    >
                                                      <span>{t('reins.usage.breakdown.openSession')}</span>
                                                      <IconRightUpOutlineRegular size={12} />
                                                    </button>
                                                  )}
                                                </div>
                                              </td>
                                            </tr>
                                          )
                                        })}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              )}

                              {activeTurnSessionId !== null && (
                                <SessionTurnsPanel
                                  sessionId={activeTurnSessionId}
                                  sessionTitle={activeTurnSession?.title ?? item.title}
                                  entry={view.sessionDetails[activeTurnSessionId]}
                                  modelLabels={view.modelLabels}
                                  onRetry={handleRetryDetail}
                                  t={t}
                                />
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>

          {breakdown.matchedCount > breakdown.limit && (
            <div className={css.paginationBar} data-usage-pagination="">
              <span className={css.cardHint}>
                {t('reins.usage.breakdown.pageSummary', {
                  from: String(rangeFrom),
                  to: String(rangeTo),
                  total: String(breakdown.matchedCount),
                })}
              </span>
              <div className={css.paginationControls}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={view.breakdownPage <= 0}
                  data-usage-prev-page=""
                  onClick={handlePrevPage}
                >
                  {t('reins.usage.breakdown.prevPage')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={view.breakdownPage + 1 >= totalPages}
                  data-usage-next-page=""
                  onClick={handleNextPage}
                >
                  {t('reins.usage.breakdown.nextPage')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
