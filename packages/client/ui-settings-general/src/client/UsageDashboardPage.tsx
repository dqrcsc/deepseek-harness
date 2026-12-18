/**
 * Settings Token Usage dashboard (Codex-style daily stacked bars,
 * KPI summary cards, single-day drill-down, purpose split, and per-model breakdown).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconDownloadOutlineRegular,
  IconLoadingOutlineRegular,
  IconRefreshOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  USAGE_WINDOW_PRESETS,
  computeChartScale,
  formatCompactTokens,
  formatExactTokens,
  formatPercent,
  formatShortDate,
  formatSignedDeltaPercent,
  serializeDailyUsageCsv,
  serializeDailyUsageJson,
  type ClientDailyUsagePoint,
  type ClientDailyUsageReport,
  type ClientUsageGroupBy,
  type ClientUsageKindFilter,
  type ClientUsageSortKey,
  type UsageScopeFilter,
  type UsageWindowDays,
} from '../usage.ts'
import { formatDualModelInline, resolveModelAlias } from '../model-display.ts'
import type { SettingsKey } from './locales.ts'
import type { UsageDashboardView } from './usage-source.ts'
import { UsageBreakdownSection } from './UsageBreakdownSection.tsx'
import css from './UsageDashboardPage.module.css'

/** Injected state and actions for {@link UsageDashboardPage}. */
export interface UsageDashboardInjected {
  /** Reactive dashboard store exposed as `useUsage`. */
  readonly hooks: { readonly usage: HostObservable<UsageDashboardView> }
  /** Load or refresh the active daily usage query. */
  readonly onRefresh: () => void
  /** Change the trailing day window (`7`, `14`, `30`, `90`). */
  readonly onSelectDays: (days: UsageWindowDays) => void
  /** Change the call scope filter (`"all"`, `"conversation"`, `"auxiliary"`). */
  readonly onSelectScope: (scope: UsageScopeFilter) => void
  /** Persist the inspected local calendar date for the drill-down strip. */
  readonly onSelectDate: (date: string) => void
  /** Lock or unlock the task/session breakdown to a single local calendar date. */
  readonly onChangeDateLock?: ((date: string | null) => void) | undefined
  /** Switch task vs standalone session breakdown grouping. */
  readonly onChangeGroupBy?: ((groupBy: ClientUsageGroupBy) => void) | undefined
  /** Update the free-text breakdown search query. */
  readonly onChangeSearch?: ((query: string) => void) | undefined
  /** Filter breakdown by workspace id or `"all"`. */
  readonly onChangeWorkspace?: ((workspaceId: string) => void) | undefined
  /** Filter breakdown by source kind. */
  readonly onChangeKind?: ((kind: ClientUsageKindFilter) => void) | undefined
  /** Filter breakdown by `provider/model` or `"all"`. */
  readonly onChangeModel?: ((model: string) => void) | undefined
  /** Change breakdown sort metric. */
  readonly onChangeSort?: ((sort: ClientUsageSortKey) => void) | undefined
  /** Reset all breakdown search, facet, and date-lock filters. */
  readonly onResetBreakdownFilters?: (() => void) | undefined
  /** Navigate to another breakdown page. */
  readonly onChangeBreakdownPage?: ((page: number) => void) | undefined
  /** Retry loading breakdown after a failure. */
  readonly onRetryBreakdown?: (() => void) | undefined
  /** Lazily load per-turn details for one session. */
  readonly onLoadSessionDetail?: ((sessionId: string, force?: boolean) => void) | undefined
  /** Open one session directly in the main workspace conversation surface. */
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
  /** Refresh previously loaded data when the Settings section mounts. */
  readonly onActivate?: (() => void) | undefined
}

/** Full component props for {@link UsageDashboardPage}. */
export type UsageDashboardPageProps =
  PropsRuntime<'settings.section'>
  & InjectFace<UsageDashboardInjected>
  & PropsLocale<'settings'>

const CHART_WIDTH = 800
const CHART_HEIGHT = 236
const PAD_TOP = 16
const PAD_RIGHT = 12
const PAD_BOTTOM = 28
const PAD_LEFT = 54
const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM

const SCOPE_OPTIONS: readonly UsageScopeFilter[] = ['all', 'conversation', 'auxiliary']

function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return
  }
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => { URL.revokeObjectURL(url) }, 1_000)
}

function shouldRenderDateTick(index: number, total: number): boolean {
  if (total <= 8) return true
  if (index === 0 || index === total - 1) return true
  const step = total <= 16 ? 2 : total <= 35 ? 5 : 14
  return index % step === 0 && (total - 1 - index) >= Math.floor(step / 2)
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

function windowLabelKey(days: UsageWindowDays): SettingsKey {
  switch (days) {
    case 7: return 'reins.usage.window.7d'
    case 14: return 'reins.usage.window.14d'
    case 30: return 'reins.usage.window.30d'
    case 90: return 'reins.usage.window.90d'
  }
}

function scopeLabelKey(scope: UsageScopeFilter): SettingsKey {
  switch (scope) {
    case 'all': return 'reins.usage.scope.all'
    case 'conversation': return 'reins.usage.scope.conversation'
    case 'auxiliary': return 'reins.usage.scope.auxiliary'
  }
}

interface BarGeometry {
  readonly day: ClientDailyUsagePoint
  readonly colX: number
  readonly colW: number
  readonly barX: number
  readonly barW: number
  readonly segments: readonly {
    readonly kind: 'input' | 'cacheRead' | 'cacheWrite' | 'output'
    readonly y: number
    readonly height: number
  }[]
}

function buildBarGeometries(series: readonly ClientDailyUsagePoint[], maxValue: number): readonly BarGeometry[] {
  if (series.length === 0) return []
  const colW = PLOT_WIDTH / series.length
  const barW = Math.max(4, Math.min(28, colW * 0.68))

  return series.map((day, index) => {
    const colX = PAD_LEFT + index * colW
    const barX = colX + (colW - barW) / 2
    const total = day.totalTokens
    if (total <= 0 || maxValue <= 0) {
      return { day, colX, colW, barX, barW, segments: [] }
    }

    const totalPx = Math.max(2, (total / maxValue) * PLOT_HEIGHT)
    const parts: { readonly kind: 'input' | 'cacheRead' | 'cacheWrite' | 'output'; readonly value: number }[] = [
      { kind: 'input', value: day.inputTokens },
      { kind: 'cacheRead', value: day.cacheReadTokens },
      { kind: 'cacheWrite', value: day.cacheWriteTokens },
      { kind: 'output', value: day.outputTokens },
    ]

    const segments: { readonly kind: 'input' | 'cacheRead' | 'cacheWrite' | 'output'; readonly y: number; readonly height: number }[] = []
    let cursorY = PAD_TOP + PLOT_HEIGHT
    for (const part of parts) {
      if (part.value <= 0) continue
      const segHeight = Math.max(1, (part.value / total) * totalPx)
      const clampedHeight = Math.min(segHeight, cursorY - PAD_TOP)
      if (clampedHeight <= 0) continue
      cursorY -= clampedHeight
      segments.push({ kind: part.kind, y: cursorY, height: clampedHeight })
    }
    return { day, colX, colW, barX, barW, segments }
  })
}

function summarizePurposeSplit(report: ClientDailyUsageReport): {
  readonly conversationTokens: number
  readonly auxiliaryTokens: number
  readonly totalTokens: number
} {
  let conversationTokens = 0
  let auxiliaryTokens = 0
  for (const row of report.byPurpose) {
    if (row.group === 'conversation') {
      conversationTokens += row.totalTokens
    } else {
      auxiliaryTokens += row.totalTokens
    }
  }
  return {
    conversationTokens,
    auxiliaryTokens,
    totalTokens: conversationTokens + auxiliaryTokens,
  }
}

/**
 * Render the cross-session daily token usage dashboard inside the Settings dialog.
 * @param props - composed `settings.section` slot runtime, locale, and controller props.
 * @returns Daily usage dashboard Settings section.
 */
export function UsageDashboardPage({
  close,
  useUsage,
  onRefresh,
  onActivate,
  onSelectDays,
  onSelectScope,
  onSelectDate,
  onChangeDateLock,
  onChangeGroupBy,
  onChangeSearch,
  onChangeWorkspace,
  onChangeKind,
  onChangeModel,
  onChangeSort,
  onResetBreakdownFilters,
  onChangeBreakdownPage,
  onRetryBreakdown,
  onLoadSessionDetail,
  onOpenSession,
  t,
}: UsageDashboardPageProps) {
  const view = useUsage(snapshot => snapshot)
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)
  const activatedRef = useRef(false)

  useEffect(() => {
    if (view.status === 'idle') {
      activatedRef.current = true
      onRefresh()
      return
    }
    if (!activatedRef.current) {
      activatedRef.current = true
      onActivate?.()
    }
  }, [view.status, onRefresh, onActivate])

  const handleOpenSession = useMemo(
    () => (onOpenSession === undefined
      ? undefined
      : (sessionId: string): void => {
        close()
        onOpenSession(sessionId)
      }),
    [close, onOpenSession],
  )

  const report = view.report
  const activeDate = hoveredDate ?? view.selectedDate ?? report?.todayKey ?? null

  const chartScale = useMemo(() => {
    if (report === null) return computeChartScale(0)
    let maxTotal = 0
    for (const point of report.series) {
      if (point.totalTokens > maxTotal) maxTotal = point.totalTokens
    }
    return computeChartScale(maxTotal)
  }, [report])

  const bars = useMemo(
    () => (report === null ? [] : buildBarGeometries(report.series, chartScale.maxValue)),
    [report, chartScale.maxValue],
  )

  const inspectedDay = useMemo(() => {
    if (report === null || activeDate === null) return null
    return report.series.find(item => item.date === activeDate) ?? null
  }, [report, activeDate])

  const purposeSplit = useMemo(
    () => (report === null ? null : summarizePurposeSplit(report)),
    [report],
  )

  const handleExportCsv = useCallback((): void => {
    if (report === null) return
    const csv = serializeDailyUsageCsv(report, view.modelLabels)
    triggerFileDownload(`reins-token-usage-${String(report.days)}d-${report.todayKey}.csv`, csv, 'text/csv;charset=utf-8')
  }, [report, view.modelLabels])

  const handleExportJson = useCallback((): void => {
    if (report === null) return
    const json = serializeDailyUsageJson(report, view.modelLabels)
    triggerFileDownload(`reins-token-usage-${String(report.days)}d-${report.todayKey}.json`, json, 'application/json;charset=utf-8')
  }, [report, view.modelLabels])

  const noop = useCallback((): void => {}, [])
  const handleDownloadFile = useCallback((filename: string, content: string, mimeType: string): void => {
    triggerFileDownload(filename, content, mimeType)
  }, [])

  const deltaLabel = report === null ? null : formatSignedDeltaPercent(report.today.vs7dAvgRatio)
  const hasAnyUsage = report !== null && (report.totals.totalTokens > 0 || report.totals.requests > 0)

  return (
    <div className={css.page} data-reins-usage-page="">
      <div className={css.pageScroll}>
        <div className={css.pageContent}>
          <header className={css.pageHeading}>
            <div className={css.headingText}>
              <h1>{t('reins.usage.title')}</h1>
              <p className={css.subtitle}>{t('reins.usage.subtitle')}</p>
            </div>
            <div className={css.headerActions}>
              <Button
                size="sm"
                variant="outline"
                disabled={view.status === 'loading' || view.refreshing}
                data-usage-refresh=""
                onClick={onRefresh}
              >
                <IconRefreshOutlineRegular size={14} />
                <span>{t('reins.usage.refresh')}</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={report === null || !hasAnyUsage}
                data-usage-export-csv=""
                onClick={handleExportCsv}
              >
                <IconDownloadOutlineRegular size={14} />
                <span>{t('reins.usage.exportCsv')}</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={report === null || !hasAnyUsage}
                data-usage-export-json=""
                onClick={handleExportJson}
              >
                <IconDownloadOutlineRegular size={14} />
                <span>{t('reins.usage.exportJson')}</span>
              </Button>
            </div>
          </header>

          <div className={css.toolbar} role="toolbar" aria-label={t('reins.usage.toolbarLabel')}>
            <div className={css.segmentedGroup} role="group" aria-label={t('reins.usage.windowLabel')}>
              {USAGE_WINDOW_PRESETS.map(days => (
                <button
                  key={days}
                  type="button"
                  className={clsx(css.segmentBtn, view.days === days && css.segmentBtnActive)}
                  aria-pressed={view.days === days}
                  data-usage-window={String(days)}
                  onClick={() => { onSelectDays(days) }}
                >
                  {t(windowLabelKey(days))}
                </button>
              ))}
            </div>

            <div className={css.segmentedGroup} role="group" aria-label={t('reins.usage.scopeLabel')}>
              {SCOPE_OPTIONS.map(scope => (
                <button
                  key={scope}
                  type="button"
                  className={clsx(css.segmentBtn, view.scope === scope && css.segmentBtnActive)}
                  aria-pressed={view.scope === scope}
                  data-usage-scope={scope}
                  onClick={() => { onSelectScope(scope) }}
                >
                  {t(scopeLabelKey(scope))}
                </button>
              ))}
            </div>
          </div>

          {view.errorMessage !== null && report !== null && (
            <div className={css.inlineNotice} role="alert" data-usage-error="">
              <span>{t('reins.usage.loadError')}</span>
              <Button size="sm" variant="outline" onClick={onRefresh}>
                {t('reins.usage.retry')}
              </Button>
            </div>
          )}

          {view.status === 'loading' && report === null && (
            <div className={css.centerState} data-usage-loading="">
              <IconLoadingOutlineRegular size={22} className={css.spinner} />
            </div>
          )}

          {view.status === 'unavailable' && report === null && (
            <div className={css.centerState} data-usage-unavailable="">
              <p className={css.stateTitle}>{t('reins.usage.unavailableTitle')}</p>
              <p className={css.stateDesc}>{t('reins.usage.unavailableDesc')}</p>
            </div>
          )}

          {view.status === 'error' && report === null && (
            <div className={css.centerState} role="alert" data-usage-error="">
              <p className={css.stateTitle}>{t('reins.usage.loadError')}</p>
              {view.errorMessage !== null && <p className={css.stateDesc}>{view.errorMessage}</p>}
              <Button size="sm" variant="outline" onClick={onRefresh}>
                {t('reins.usage.retry')}
              </Button>
            </div>
          )}

          {report !== null && (
            <>
              <section className={css.kpiGrid} aria-label={t('reins.usage.kpiSection')}>
                <div className={css.kpiCard} data-usage-kpi="today">
                  <div className={css.kpiTop}>
                    <span className={css.kpiLabel}>{t('reins.usage.kpi.today')}</span>
                    {deltaLabel !== null && (
                      <span
                        className={clsx(
                          css.deltaBadge,
                          (report.today.vs7dAvgRatio ?? 0) > 0 && css.deltaBadgeUp,
                          (report.today.vs7dAvgRatio ?? 0) < 0 && css.deltaBadgeDown,
                        )}
                      >
                        {t('reins.usage.kpi.vs7dAvg', { delta: deltaLabel })}
                      </span>
                    )}
                  </div>
                  <div className={css.kpiValue} title={formatExactTokens(report.today.totalTokens)}>
                    {formatCompactTokens(report.today.totalTokens)}
                  </div>
                  <div className={css.kpiMeta}>
                    {t('reins.usage.kpi.inOutLine', {
                      input: formatCompactTokens(report.today.totalInputTokens),
                      output: formatCompactTokens(report.today.outputTokens),
                    })}
                  </div>
                </div>

                <div className={css.kpiCard} data-usage-kpi="window">
                  <div className={css.kpiTop}>
                    <span className={css.kpiLabel}>
                      {t('reins.usage.kpi.windowTotal', { days: String(report.days) })}
                    </span>
                  </div>
                  <div className={css.kpiValue} title={formatExactTokens(report.totals.totalTokens)}>
                    {formatCompactTokens(report.totals.totalTokens)}
                  </div>
                  <div className={css.kpiMeta}>
                    {t('reins.usage.kpi.breakdownLine', {
                      uncached: formatCompactTokens(report.totals.inputTokens),
                      cached: formatCompactTokens(report.totals.cacheReadTokens),
                      output: formatCompactTokens(report.totals.outputTokens),
                    })}
                  </div>
                </div>

                <div className={css.kpiCard} data-usage-kpi="cache">
                  <div className={css.kpiTop}>
                    <span className={css.kpiLabel}>{t('reins.usage.kpi.cacheHitRate')}</span>
                  </div>
                  <div className={css.kpiValue}>{formatPercent(report.totals.cacheHitRate)}</div>
                  <div className={css.kpiMeta}>
                    {t('reins.usage.kpi.cacheSaved', {
                      tokens: formatCompactTokens(report.totals.cacheReadTokens),
                    })}
                  </div>
                </div>

                <div className={css.kpiCard} data-usage-kpi="activity">
                  <div className={css.kpiTop}>
                    <span className={css.kpiLabel}>{t('reins.usage.kpi.requests')}</span>
                  </div>
                  <div className={css.kpiValue}>{formatExactTokens(report.totals.requests)}</div>
                  <div className={css.kpiMeta}>
                    {t('reins.usage.kpi.streakLine', {
                      active: String(report.activity.activeDays),
                      days: String(report.days),
                      streak: String(report.activity.currentStreakDays),
                    })}
                  </div>
                </div>
              </section>

              {!hasAnyUsage ? (
                <section className={css.card} data-usage-empty="">
                  <div className={css.emptyState}>
                    <p className={css.stateTitle}>{t('reins.usage.emptyTitle')}</p>
                    <p className={css.stateDesc}>{t('reins.usage.emptyDesc')}</p>
                  </div>
                </section>
              ) : (
                <>
                  <section className={css.card} data-usage-chart-card="">
                    <div className={css.cardHeader}>
                      <div className={css.cardTitleGroup}>
                        <h2 className={css.cardTitle}>{t('reins.usage.chart.title')}</h2>
                        {report.activity.peakDay !== null && (
                          <span className={css.cardHint}>
                            {t('reins.usage.chart.peak', {
                              date: report.activity.peakDay.date,
                              tokens: formatCompactTokens(report.activity.peakDay.totalTokens),
                            })}
                          </span>
                        )}
                      </div>
                      <div className={css.legend} aria-label={t('reins.usage.chart.legendLabel')}>
                        <span className={css.legendItem}>
                          <span className={clsx(css.legendSwatch, css.swatchInput)} />
                          {t('reins.usage.legend.input')}
                        </span>
                        <span className={css.legendItem}>
                          <span className={clsx(css.legendSwatch, css.swatchCacheRead)} />
                          {t('reins.usage.legend.cacheRead')}
                        </span>
                        <span className={css.legendItem}>
                          <span className={clsx(css.legendSwatch, css.swatchCacheWrite)} />
                          {t('reins.usage.legend.cacheWrite')}
                        </span>
                        <span className={css.legendItem}>
                          <span className={clsx(css.legendSwatch, css.swatchOutput)} />
                          {t('reins.usage.legend.output')}
                        </span>
                      </div>
                    </div>

                    <div className={css.chartWrap}>
                      <svg
                        className={css.chartSvg}
                        viewBox={`0 0 ${String(CHART_WIDTH)} ${String(CHART_HEIGHT)}`}
                        role="img"
                        aria-label={t('reins.usage.chart.title')}
                      >
                        {chartScale.ticks.map((tick) => {
                          const ratio = chartScale.maxValue > 0 ? tick / chartScale.maxValue : 0
                          const y = PAD_TOP + PLOT_HEIGHT - ratio * PLOT_HEIGHT
                          return (
                            <g key={tick}>
                              <line
                                x1={PAD_LEFT}
                                y1={y}
                                x2={CHART_WIDTH - PAD_RIGHT}
                                y2={y}
                                className={css.gridLine}
                              />
                              <text
                                x={PAD_LEFT - 8}
                                y={y + 4}
                                textAnchor="end"
                                className={css.axisLabel}
                              >
                                {formatCompactTokens(tick)}
                              </text>
                            </g>
                          )
                        })}

                        {bars.map((bar, index) => {
                          const isSelected = bar.day.date === activeDate
                          const label = t('reins.usage.chart.barAria', {
                            date: bar.day.date,
                            tokens: formatCompactTokens(bar.day.totalTokens),
                          })
                          return (
                            <g
                              key={bar.day.date}
                              className={clsx(css.barGroup, isSelected && css.barGroupActive)}
                              role="button"
                              tabIndex={0}
                              aria-label={label}
                              aria-pressed={bar.day.date === view.selectedDate}
                              data-usage-bar={bar.day.date}
                              onClick={() => { onSelectDate(bar.day.date) }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  onSelectDate(bar.day.date)
                                }
                              }}
                              onPointerEnter={(event) => {
                                if (event.pointerType !== 'touch') {
                                  setHoveredDate(bar.day.date)
                                }
                              }}
                              onPointerLeave={() => { setHoveredDate(null) }}
                            >
                              <rect
                                x={bar.colX}
                                y={PAD_TOP}
                                width={bar.colW}
                                height={PLOT_HEIGHT}
                                rx={4}
                                className={clsx(css.barBackdrop, isSelected && css.barBackdropActive)}
                              />
                              {bar.segments.map(seg => (
                                <rect
                                  key={seg.kind}
                                  x={bar.barX}
                                  y={seg.y}
                                  width={bar.barW}
                                  height={seg.height}
                                  rx={seg.kind === 'output' ? 2 : 0}
                                  className={clsx(
                                    seg.kind === 'input' && css.barInput,
                                    seg.kind === 'cacheRead' && css.barCacheRead,
                                    seg.kind === 'cacheWrite' && css.barCacheWrite,
                                    seg.kind === 'output' && css.barOutput,
                                  )}
                                />
                              ))}
                              {shouldRenderDateTick(index, bars.length) && (
                                <text
                                  x={bar.colX + bar.colW / 2}
                                  y={CHART_HEIGHT - 8}
                                  textAnchor="middle"
                                  className={clsx(css.axisLabel, isSelected && css.axisLabelActive)}
                                >
                                  {formatShortDate(bar.day.date)}
                                </text>
                              )}
                            </g>
                          )
                        })}
                      </svg>
                    </div>

                    {inspectedDay !== null && (
                      <div className={css.dayDetail} data-usage-day-detail={inspectedDay.date}>
                        <div className={css.dayDetailHeader}>
                          <div className={css.dayDetailDateGroup}>
                            <span className={css.dayDetailDate}>{inspectedDay.date}</span>
                            {inspectedDay.date === report.todayKey && (
                              <span className={css.todayTag}>{t('reins.usage.day.todayBadge')}</span>
                            )}
                            {onChangeDateLock !== undefined && (
                              <button
                                type="button"
                                className={clsx(
                                  css.dayFilterBtn,
                                  view.breakdownDateLock === inspectedDay.date && css.dayFilterBtnActive,
                                )}
                                data-usage-lock-day={inspectedDay.date}
                                onClick={() => {
                                  onChangeDateLock(
                                    view.breakdownDateLock === inspectedDay.date ? null : inspectedDay.date,
                                  )
                                }}
                              >
                                {t(
                                  view.breakdownDateLock === inspectedDay.date
                                    ? 'reins.usage.day.clearDayFilter'
                                    : 'reins.usage.day.filterDay',
                                )}
                              </button>
                            )}
                          </div>
                          <span className={css.dayDetailTotal}>
                            {t('reins.usage.day.summary', {
                              tokens: formatExactTokens(inspectedDay.totalTokens),
                              requests: formatExactTokens(inspectedDay.requests),
                              hitRate: formatPercent(inspectedDay.cacheHitRate),
                            })}
                          </span>
                        </div>
                        <div className={css.dayMetricPills}>
                          <span className={css.metricPill}>
                            {t('reins.usage.day.input', { value: formatCompactTokens(inspectedDay.inputTokens) })}
                          </span>
                          <span className={css.metricPill}>
                            {t('reins.usage.day.cacheRead', { value: formatCompactTokens(inspectedDay.cacheReadTokens) })}
                          </span>
                          {inspectedDay.cacheWriteTokens > 0 && (
                            <span className={css.metricPill}>
                              {t('reins.usage.day.cacheWrite', { value: formatCompactTokens(inspectedDay.cacheWriteTokens) })}
                            </span>
                          )}
                          <span className={css.metricPill}>
                            {t('reins.usage.day.output', { value: formatCompactTokens(inspectedDay.outputTokens) })}
                          </span>
                          {inspectedDay.reasoningTokens > 0 && (
                            <span className={css.metricPill}>
                              {t('reins.usage.day.reasoning', { value: formatCompactTokens(inspectedDay.reasoningTokens) })}
                            </span>
                          )}
                        </div>
                        {inspectedDay.models.length > 0 && (
                          <div className={css.dayModelsList}>
                            {inspectedDay.models.map((modelRow) => {
                              const alias = resolveModelAlias(view.modelLabels, modelRow.provider, modelRow.model)
                              const realRoute = `${modelRow.provider} / ${modelRow.model}`
                              const label = formatDualModelInline(view.modelLabels, modelRow.provider, modelRow.model)
                              return (
                                <div key={`${modelRow.provider}:${modelRow.model}`} className={css.dayModelItem}>
                                  <span className={css.dayModelName} title={label}>
                                    {alias !== undefined ? (
                                      <>
                                        <span className={css.dayModelAlias}>{alias}</span>
                                        <span className={css.dayModelReal}>{` (${realRoute})`}</span>
                                      </>
                                    ) : (
                                      realRoute
                                    )}
                                  </span>
                                  <span className={css.dayModelStats}>
                                    {t('reins.usage.day.modelSummary', {
                                      tokens: formatCompactTokens(modelRow.totalTokens),
                                      requests: String(modelRow.requests),
                                      hitRate: formatPercent(modelRow.cacheHitRate),
                                    })}
                                  </span>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </section>

                  <UsageBreakdownSection
                    view={view}
                    onChangeGroupBy={onChangeGroupBy ?? noop}
                    onChangeSearch={onChangeSearch ?? noop}
                    onChangeWorkspace={onChangeWorkspace ?? noop}
                    onChangeKind={onChangeKind ?? noop}
                    onChangeModel={onChangeModel ?? noop}
                    onChangeSort={onChangeSort ?? noop}
                    onChangeDateLock={onChangeDateLock ?? noop}
                    onResetFilters={onResetBreakdownFilters ?? noop}
                    onChangePage={onChangeBreakdownPage ?? noop}
                    onRetryBreakdown={onRetryBreakdown ?? onRefresh}
                    onLoadSessionDetail={onLoadSessionDetail ?? noop}
                    onOpenSession={handleOpenSession}
                    onDownloadFile={handleDownloadFile}
                    t={t}
                  />

                  {view.scope === 'all' && purposeSplit !== null && purposeSplit.totalTokens > 0 && (
                    <section className={css.card} data-usage-purpose-card="">
                      <div className={css.cardHeader}>
                        <h2 className={css.cardTitle}>{t('reins.usage.purpose.title')}</h2>
                        <span className={css.cardHint}>
                          {t('reins.usage.purpose.summary', {
                            conversation: formatPercent(purposeSplit.conversationTokens / purposeSplit.totalTokens),
                            auxiliary: formatPercent(purposeSplit.auxiliaryTokens / purposeSplit.totalTokens),
                          })}
                        </span>
                      </div>
                      <div className={css.purposeBarTrack} aria-hidden="true">
                        <div
                          className={css.purposeBarConversation}
                          style={{ width: `${String((purposeSplit.conversationTokens / purposeSplit.totalTokens) * 100)}%` }}
                        />
                        <div
                          className={css.purposeBarAuxiliary}
                          style={{ width: `${String((purposeSplit.auxiliaryTokens / purposeSplit.totalTokens) * 100)}%` }}
                        />
                      </div>
                      <div className={css.purposeChips}>
                        {report.byPurpose.map((row) => {
                          const key = purposeLabelKey(row.purpose)
                          const label = key === undefined ? row.purpose : t(key)
                          return (
                            <div key={row.purpose} className={css.purposeChip}>
                              <span className={clsx(
                                css.legendSwatch,
                                row.group === 'conversation' ? css.swatchInput : css.swatchOutput,
                              )} />
                              <span className={css.purposeChipName}>{label}</span>
                              <span className={css.purposeChipValue}>
                                {`${formatCompactTokens(row.totalTokens)} · ${String(row.requests)}`}
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  )}

                  <section className={css.card} data-usage-models-card="">
                    <div className={css.cardHeader}>
                      <h2 className={css.cardTitle}>{t('reins.usage.models.title')}</h2>
                      <span className={css.cardHint}>
                        {t('reins.usage.models.count', { count: String(report.byModel.length) })}
                      </span>
                    </div>
                    <div className={css.tableWrap}>
                      <table className={css.table}>
                        <thead>
                          <tr>
                            <th>{t('reins.usage.models.col.model')}</th>
                            <th className={css.numCell}>{t('reins.usage.models.col.requests')}</th>
                            <th className={css.numCell}>{t('reins.usage.models.col.input')}</th>
                            <th className={css.numCell}>{t('reins.usage.models.col.cacheRead')}</th>
                            <th className={css.numCell}>{t('reins.usage.models.col.output')}</th>
                            <th className={css.numCell}>{t('reins.usage.models.col.total')}</th>
                            <th className={css.numCell}>{t('reins.usage.models.col.failovers')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.byModel.map((row) => {
                            const alias = resolveModelAlias(view.modelLabels, row.provider, row.model)
                            const realRoute = `${row.provider} / ${row.model}`
                            return (
                              <tr key={`${row.provider}:${row.model}`}>
                                <td className={css.modelCell} title={alias === undefined ? realRoute : undefined}>
                                  {alias !== undefined ? (
                                    <div className={css.modelCellDual} title={`${alias} (${realRoute})`}>
                                      <span className={css.modelAliasPrimary}>{alias}</span>
                                      <span className={css.modelRealSub}>{realRoute}</span>
                                    </div>
                                  ) : (
                                    realRoute
                                  )}
                                </td>
                                <td className={css.numCell}>{formatExactTokens(row.requests)}</td>
                                <td className={css.numCell} title={formatExactTokens(row.inputTokens)}>
                                  {formatCompactTokens(row.inputTokens)}
                                </td>
                                <td className={css.numCell} title={formatExactTokens(row.cacheReadTokens)}>
                                  <span>{formatCompactTokens(row.cacheReadTokens)}</span>
                                  {row.cacheHitRate !== null && (
                                    <span className={css.subNum}>{` (${formatPercent(row.cacheHitRate)})`}</span>
                                  )}
                                </td>
                                <td className={css.numCell} title={formatExactTokens(row.outputTokens)}>
                                  <span>{formatCompactTokens(row.outputTokens)}</span>
                                  {row.reasoningTokens > 0 && (
                                    <span className={css.subNum}>
                                      {` · ${t('reins.usage.models.reasoningShort', { tokens: formatCompactTokens(row.reasoningTokens) })}`}
                                    </span>
                                  )}
                                </td>
                                <td className={clsx(css.numCell, css.totalCell)} title={formatExactTokens(row.totalTokens)}>
                                  {formatCompactTokens(row.totalTokens)}
                                </td>
                                <td className={css.numCell}>{row.failovers}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>
                </>
              )}

              <p className={css.footnote}>{t('reins.usage.footnote')}</p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
