/**
 * Pure client-side validation, formatting, chart scaling, and export helpers
 * for the Reins daily token usage dashboard. Zero Node or DOM dependencies.
 * @module @deepseek-ai/dsh-client-ui-settings-general/usage
 */
import { resolveModelAlias, type ModelLabelMap } from './model-display.ts'

/** High-level LLM call scope filter supported by `/api/models.usageDaily`. */
export type UsageScopeFilter = 'all' | 'conversation' | 'auxiliary'

/** Preset trailing day windows presented in the dashboard toolbar. */
export type UsageWindowDays = 7 | 14 | 30 | 90

/** Supported window day presets in ascending order. */
export const USAGE_WINDOW_PRESETS: readonly UsageWindowDays[] = [7, 14, 30, 90]

/** Disjoint token accounting totals returned by the Host. */
export interface ClientUsageCounters {
  /** Completed model requests in this bucket. */
  readonly requests: number
  /** Uncached prompt input tokens. */
  readonly inputTokens: number
  /** Output tokens (includes reasoning tokens when reported). */
  readonly outputTokens: number
  /** Prompt-cache read tokens. */
  readonly cacheReadTokens: number
  /** Prompt-cache write tokens. */
  readonly cacheWriteTokens: number
  /** Reasoning token subset reported inside output tokens. */
  readonly reasoningTokens: number
  /** Full prompt input tokens (`inputTokens + cacheReadTokens + cacheWriteTokens`). */
  readonly totalInputTokens: number
  /** Full call tokens (`totalInputTokens + outputTokens`). */
  readonly totalTokens: number
  /** Prompt cache hit ratio (`cacheReadTokens / totalInputTokens`), or `null` when input is 0. */
  readonly cacheHitRate: number | null
  /** Number of failover switches away from routes in this bucket. */
  readonly failovers: number
}

/** Per-model usage row in a daily bucket or window summary. */
export interface ClientUsageModelRow extends ClientUsageCounters {
  /** Provider identifier. */
  readonly provider: string
  /** Model identifier. */
  readonly model: string
}

/** One local calendar day's usage totals and per-model breakdown. */
export interface ClientDailyUsagePoint extends ClientUsageCounters {
  /** Local calendar date (`YYYY-MM-DD`). */
  readonly date: string
  /** Per-model rows for this date, sorted by `totalTokens` descending. */
  readonly models: readonly ClientUsageModelRow[]
}

/** Per-purpose usage row in the window summary. */
export interface ClientUsagePurposeRow extends ClientUsageCounters {
  /** Purpose identifier (`"conversation"`, `"memory-extract"`, etc.). */
  readonly purpose: string
  /** High-level grouping (`"conversation"` or `"auxiliary"`). */
  readonly group: 'conversation' | 'auxiliary'
}

/** Validated response payload from `GET /api/models.usageDaily`. */
export interface ClientDailyUsageReport {
  /** Trailing day window size (`1..90`). */
  readonly days: number
  /** Active scope filter. */
  readonly scope: UsageScopeFilter
  /** Applied timezone offset in minutes (`Date.prototype.getTimezoneOffset()` sign). */
  readonly tzOffset: number
  /** Local calendar date key for today (`YYYY-MM-DD`). */
  readonly todayKey: string
  /** Status of one-time historical session backfill. */
  readonly backfillStatus: 'idle' | 'running' | 'completed'
  /** Today's totals and comparison against the trailing 7-day daily average. */
  readonly today: ClientUsageCounters & {
    /** Relative delta vs trailing 7-day average, or `null` when no baseline exists. */
    readonly vs7dAvgRatio: number | null
    /** Trailing 7-day daily average total tokens. */
    readonly trailing7dAvgTokens: number
  }
  /** Aggregated totals across the selected window. */
  readonly totals: ClientUsageCounters
  /** Window activity and streak summary. */
  readonly activity: {
    /** Number of days with requests in the selected window. */
    readonly activeDays: number
    /** Consecutive active days ending today or yesterday. */
    readonly currentStreakDays: number
    /** Peak usage day in the window, or `null` when zero. */
    readonly peakDay: { readonly date: string; readonly totalTokens: number } | null
  }
  /** Chronological local-day series (`days` entries, oldest to newest). */
  readonly series: readonly ClientDailyUsagePoint[]
  /** Per-model totals sorted by `totalTokens` descending. */
  readonly byModel: readonly ClientUsageModelRow[]
  /** Per-purpose totals sorted by `totalTokens` descending. */
  readonly byPurpose: readonly ClientUsagePurposeRow[]
}

/** Nice Y-axis scale ceiling and tick marks for the daily stacked bar chart. */
export interface UsageChartScale {
  /** Axis upper bound (`>= maxTotal`, always positive). */
  readonly maxValue: number
  /** Ascending tick values including `0` and `maxValue`. */
  readonly ticks: readonly number[]
}

/** Task/session grouping mode supported by `/api/models.usageBreakdown`. */
export type ClientUsageGroupBy = 'task' | 'session'

/** Row source classification returned by `/api/models.usageBreakdown`. */
export type ClientUsageItemKind = 'schedule' | 'session' | 'subagent' | 'side' | 'unattributed'

/** Kind filter accepted by `/api/models.usageBreakdown`. */
export type ClientUsageKindFilter = 'all' | ClientUsageItemKind

/** Sort metric accepted by `/api/models.usageBreakdown`. */
export type ClientUsageSortKey =
  | 'totalTokens'
  | 'inputTokens'
  | 'outputTokens'
  | 'requests'
  | 'cacheHitRate'
  | 'lastActiveAt'

/** One individual session contributing to a task or standalone session breakdown row. */
export interface ClientUsageLinkedSession extends ClientUsageCounters {
  readonly sessionId: string
  readonly title: string
  readonly origin: string | null
  readonly parentSessionId: string | null
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly scheduleId: string | null
  readonly scheduleTitle: string | null
  readonly openable: boolean
  readonly lastActiveAt: number | null
  readonly models: readonly ClientUsageModelRow[]
  readonly purposes: readonly ClientUsagePurposeRow[]
}

/** One task-grouped or session-level breakdown row from `/api/models.usageBreakdown`. */
export interface ClientUsageBreakdownItem extends ClientUsageCounters {
  readonly id: string
  readonly groupKind: ClientUsageItemKind
  readonly title: string
  readonly primarySessionId: string | null
  readonly primarySessionOpenable: boolean
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly workspacePath: string | null
  readonly scheduleId: string | null
  readonly scheduleTitle: string | null
  readonly scheduleStatus: 'active' | 'paused' | 'ended' | null
  readonly origin: string | null
  readonly parentSessionId: string | null
  readonly sessionCount: number
  readonly subagentCount: number
  readonly sidechatCount: number
  readonly lastActiveAt: number | null
  readonly models: readonly ClientUsageModelRow[]
  readonly purposes: readonly ClientUsagePurposeRow[]
  readonly sessions: readonly ClientUsageLinkedSession[]
}

/** Filter dropdown facet option with matching counts and token total. */
export interface ClientUsageFacetOption {
  readonly id: string
  readonly label: string
  readonly count: number
  readonly totalTokens: number
}

/** Available filter facets returned by `/api/models.usageBreakdown`. */
export interface ClientUsageBreakdownFacets {
  readonly workspaces: readonly ClientUsageFacetOption[]
  readonly models: readonly ClientUsageFacetOption[]
  readonly kinds: readonly ClientUsageFacetOption[]
}

/** Validated response payload from `GET /api/models.usageBreakdown`. */
export interface ClientUsageBreakdownReport {
  readonly days: number
  readonly date: string | null
  readonly scope: UsageScopeFilter
  readonly tzOffset: number
  readonly todayKey: string
  readonly groupBy: ClientUsageGroupBy
  readonly sort: ClientUsageSortKey
  readonly backfillStatus: 'idle' | 'running' | 'completed'
  readonly totalCount: number
  readonly matchedCount: number
  readonly limit: number
  readonly offset: number
  readonly filteredTotals: ClientUsageCounters
  readonly facets: ClientUsageBreakdownFacets
  readonly items: readonly ClientUsageBreakdownItem[]
}

/** One conversation turn's token usage breakdown inside a session. */
export interface ClientUsageTurnDetail extends ClientUsageCounters {
  readonly turn: number
  readonly startedAt: number | null
  readonly promptPreview: string
  readonly steps: number
  readonly toolCalls: number
  readonly models: readonly ClientUsageModelRow[]
}

/** Validated response payload from `GET /api/models.usageSessionDetail`. */
export interface ClientUsageSessionDetailReport {
  readonly sessionId: string
  readonly title: string
  readonly origin: string | null
  readonly parentSessionId: string | null
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly scheduleId: string | null
  readonly scheduleTitle: string | null
  readonly scheduleStatus: 'active' | 'paused' | 'ended' | null
  readonly openable: boolean
  readonly available: boolean
  readonly days: number
  readonly date: string | null
  readonly tzOffset: number
  readonly truncated: boolean
  readonly turns: readonly ClientUsageTurnDetail[]
  readonly byModel: readonly ClientUsageModelRow[]
  readonly byPurpose: readonly ClientUsagePurposeRow[]
  readonly totals: ClientUsageCounters
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonNegNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function parseCounters(raw: unknown): ClientUsageCounters | undefined {
  if (!isRecord(raw)) return undefined
  const requests = nonNegNum(raw.requests)
  const inputTokens = nonNegNum(raw.inputTokens)
  const outputTokens = nonNegNum(raw.outputTokens)
  const cacheReadTokens = nonNegNum(raw.cacheReadTokens)
  const cacheWriteTokens = nonNegNum(raw.cacheWriteTokens)
  const reasoningTokens = nonNegNum(raw.reasoningTokens)
  const totalInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  const totalTokens = totalInputTokens + outputTokens
  const cacheHitRate = totalInputTokens > 0 ? Math.min(1, cacheReadTokens / totalInputTokens) : null
  const failovers = nonNegNum(raw.failovers)
  return {
    requests,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalInputTokens,
    totalTokens,
    cacheHitRate,
    failovers,
  }
}

function parseModelRow(raw: unknown): ClientUsageModelRow | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.provider !== 'string' || raw.provider.length === 0) return undefined
  if (typeof raw.model !== 'string' || raw.model.length === 0) return undefined
  const counters = parseCounters(raw)
  if (counters === undefined) return undefined
  return { provider: raw.provider, model: raw.model, ...counters }
}

function parseDailyPoint(raw: unknown): ClientDailyUsagePoint | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.date !== 'string' || !DATE_KEY_RE.test(raw.date)) return undefined
  const counters = parseCounters(raw)
  if (counters === undefined) return undefined
  const models: ClientUsageModelRow[] = []
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      const parsed = parseModelRow(item)
      if (parsed !== undefined) models.push(parsed)
    }
  }
  return { date: raw.date, ...counters, models }
}

function parsePurposeRow(raw: unknown): ClientUsagePurposeRow | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.purpose !== 'string' || raw.purpose.length === 0) return undefined
  const counters = parseCounters(raw)
  if (counters === undefined) return undefined
  const group = raw.group === 'auxiliary' ? 'auxiliary' : (raw.purpose === 'conversation' ? 'conversation' : 'auxiliary')
  return { purpose: raw.purpose, group, ...counters }
}

/**
 * Validate and normalize an untrusted JSON payload from `GET /api/models.usageDaily`.
 * @param raw - Untrusted response body.
 * @returns Validated {@link ClientDailyUsageReport}, or `undefined` when malformed.
 */
export function parseDailyUsageReport(raw: unknown): ClientDailyUsageReport | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.days !== 'number' || !Number.isFinite(raw.days) || raw.days < 1) return undefined
  if (typeof raw.todayKey !== 'string' || !DATE_KEY_RE.test(raw.todayKey)) return undefined
  const scope: UsageScopeFilter = raw.scope === 'conversation' || raw.scope === 'auxiliary' ? raw.scope : 'all'
  const tzOffset = typeof raw.tzOffset === 'number' && Number.isFinite(raw.tzOffset) ? Math.trunc(raw.tzOffset) : 0
  const backfillStatus = raw.backfillStatus === 'running' || raw.backfillStatus === 'completed'
    ? raw.backfillStatus
    : 'idle'

  const todayCounters = parseCounters(raw.today)
  const totals = parseCounters(raw.totals)
  if (todayCounters === undefined || totals === undefined || !isRecord(raw.today) || !isRecord(raw.activity)) {
    return undefined
  }
  const trailing7dAvgTokens = nonNegNum(raw.today.trailing7dAvgTokens)
  const vs7dAvgRatio = typeof raw.today.vs7dAvgRatio === 'number' && Number.isFinite(raw.today.vs7dAvgRatio)
    ? raw.today.vs7dAvgRatio
    : null

  const activeDays = nonNegNum(raw.activity.activeDays)
  const currentStreakDays = nonNegNum(raw.activity.currentStreakDays)
  let peakDay: { readonly date: string; readonly totalTokens: number } | null = null
  if (isRecord(raw.activity.peakDay) && typeof raw.activity.peakDay.date === 'string' && DATE_KEY_RE.test(raw.activity.peakDay.date)) {
    peakDay = {
      date: raw.activity.peakDay.date,
      totalTokens: nonNegNum(raw.activity.peakDay.totalTokens),
    }
  }

  if (!Array.isArray(raw.series)) return undefined
  const series: ClientDailyUsagePoint[] = []
  for (const item of raw.series) {
    const parsed = parseDailyPoint(item)
    if (parsed !== undefined) series.push(parsed)
  }

  const byModel: ClientUsageModelRow[] = []
  if (Array.isArray(raw.byModel)) {
    for (const item of raw.byModel) {
      const parsed = parseModelRow(item)
      if (parsed !== undefined) byModel.push(parsed)
    }
  }

  const byPurpose: ClientUsagePurposeRow[] = []
  if (Array.isArray(raw.byPurpose)) {
    for (const item of raw.byPurpose) {
      const parsed = parsePurposeRow(item)
      if (parsed !== undefined) byPurpose.push(parsed)
    }
  }

  return {
    days: Math.trunc(raw.days),
    scope,
    tzOffset,
    todayKey: raw.todayKey,
    backfillStatus,
    today: {
      ...todayCounters,
      vs7dAvgRatio,
      trailing7dAvgTokens,
    },
    totals,
    activity: {
      activeDays,
      currentStreakDays,
      peakDay,
    },
    series,
    byModel,
    byPurpose,
  }
}

/**
 * Format a token count into a compact human-readable string (`K` / `M` / `B`).
 * @param value - Non-negative token count.
 * @returns Compact token label.
 */
export function formatCompactTokens(value: number): string {
  const safe = nonNegNum(value)
  if (safe >= 1_000_000_000) return `${(safe / 1_000_000_000).toFixed(2)}B`
  if (safe >= 100_000_000) return `${(safe / 1_000_000).toFixed(0)}M`
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`
  if (safe >= 100_000) return `${(safe / 1_000).toFixed(0)}K`
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}K`
  return String(Math.round(safe))
}

/**
 * Format an exact integer token count with thousands separators.
 * @param value - Non-negative token count.
 * @returns Comma-grouped integer string.
 */
export function formatExactTokens(value: number): string {
  return Math.round(nonNegNum(value)).toLocaleString('en-US')
}

/**
 * Format a `[0, 1]` ratio as a percentage string, or `"—"` when unavailable.
 * @param ratio - Fraction in `[0, 1]` or `null`.
 * @returns Formatted percentage label.
 */
export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—'
  const pct = Math.max(0, Math.min(100, ratio * 100))
  return pct >= 10 || pct === 0 ? `${pct.toFixed(0)}%` : `${pct.toFixed(1)}%`
}

/**
 * Format a signed relative comparison ratio such as `+24%` or `-12%`.
 * @param ratio - Relative delta `(current - baseline) / baseline`, or `null`.
 * @returns Signed percentage string, or `null` when absent.
 */
export function formatSignedDeltaPercent(ratio: number | null): string | null {
  if (ratio === null || !Number.isFinite(ratio)) return null
  const pct = Math.round(ratio * 100)
  if (pct > 0) return `+${String(pct)}%`
  return `${String(pct)}%`
}

/**
 * Format a `YYYY-MM-DD` date key as compact `MM-DD` for chart axes.
 * @param dateKey - Local date key.
 * @returns Month-day slice (`MM-DD`).
 */
export function formatShortDate(dateKey: string): string {
  return DATE_KEY_RE.test(dateKey) ? dateKey.slice(5) : dateKey
}

/**
 * Pick the default selected day for the drill-down card: latest active day in the window,
 * falling back to `report.todayKey`.
 * @param report - Loaded daily usage report.
 * @returns Local `YYYY-MM-DD` key.
 */
export function selectDefaultUsageDate(report: ClientDailyUsageReport): string {
  for (let i = report.series.length - 1; i >= 0; i -= 1) {
    const point = report.series[i]
    if (point !== undefined && (point.totalTokens > 0 || point.requests > 0)) {
      return point.date
    }
  }
  return report.series.at(-1)?.date ?? report.todayKey
}

/**
 * Compute a clean Y-axis upper bound and 4 tick positions for a stacked daily token chart.
 * @param maxTotal - Maximum daily `totalTokens` across the visible series.
 * @returns Rounded ceiling and ascending tick marks.
 */
export function computeChartScale(maxTotal: number): UsageChartScale {
  const safeMax = nonNegNum(maxTotal)
  if (safeMax <= 0) {
    return { maxValue: 1_000, ticks: [0, 500, 1_000] }
  }
  const rawStep = safeMax / 3
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const residual = rawStep / magnitude
  const niceUnit = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10
  const step = niceUnit * magnitude
  const maxValue = step * 3
  return {
    maxValue,
    ticks: [0, step, step * 2, maxValue],
  }
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/u.test(value)) {
    return `"${value.replaceAll('"', '""')}"`
  }
  return value
}

function enrichModelRow(row: ClientUsageModelRow, labels: ModelLabelMap) {
  const alias = resolveModelAlias(labels, row.provider, row.model)
  return alias === undefined ? row : { ...row, modelAlias: alias }
}

/**
 * Serialize a daily usage report into a UTF-8 BOM CSV spreadsheet covering every day in the window.
 * @param report - Loaded daily usage report.
 * @param labels - Optional live model catalog label map; when provided, appends a `top_model_alias` column.
 * @returns CSV document ready for browser download.
 */
export function serializeDailyUsageCsv(report: ClientDailyUsageReport, labels?: ModelLabelMap): string {
  const includeAlias = labels !== undefined
  const header = [
    'date',
    'requests',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'total_input_tokens',
    'output_tokens',
    'reasoning_tokens',
    'total_tokens',
    'cache_hit_rate',
    'failovers',
    'top_model',
    ...(includeAlias ? ['top_model_alias'] : []),
  ].join(',')

  const lines = [header]
  for (const day of report.series) {
    const firstModel = day.models[0]
    const topModel = firstModel === undefined ? '' : `${firstModel.provider}/${firstModel.model}`
    const topAlias = firstModel === undefined ? '' : (resolveModelAlias(labels, firstModel.provider, firstModel.model) ?? '')
    const cacheRate = day.cacheHitRate === null ? '' : day.cacheHitRate.toFixed(4)
    lines.push([
      day.date,
      String(day.requests),
      String(day.inputTokens),
      String(day.cacheReadTokens),
      String(day.cacheWriteTokens),
      String(day.totalInputTokens),
      String(day.outputTokens),
      String(day.reasoningTokens),
      String(day.totalTokens),
      cacheRate,
      String(day.failovers),
      escapeCsvCell(topModel),
      ...(includeAlias ? [escapeCsvCell(topAlias)] : []),
    ].join(','))
  }
  return `\uFEFF${lines.join('\n')}\n`
}

/**
 * Serialize a daily usage report into pretty-printed JSON for download.
 * @param report - Loaded daily usage report.
 * @param labels - Optional live model catalog label map; when provided, attaches `modelAlias` on matching model entries.
 * @returns Indented JSON string with trailing newline.
 */
export function serializeDailyUsageJson(report: ClientDailyUsageReport, labels?: ModelLabelMap): string {
  if (labels === undefined) return `${JSON.stringify(report, null, 2)}\n`
  const payload = {
    ...report,
    byModel: report.byModel.map(row => enrichModelRow(row, labels)),
    series: report.series.map(day => ({
      ...day,
      models: day.models.map(row => enrichModelRow(row, labels)),
    })),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function nullableTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function parseItemKind(raw: unknown): ClientUsageItemKind {
  if (
    raw === 'schedule'
    || raw === 'session'
    || raw === 'subagent'
    || raw === 'side'
    || raw === 'unattributed'
  ) {
    return raw
  }
  return 'session'
}

function parseScheduleStatus(raw: unknown): 'active' | 'paused' | 'ended' | null {
  if (raw === 'active' || raw === 'paused' || raw === 'ended') return raw
  return null
}

function parseSortKey(raw: unknown): ClientUsageSortKey {
  if (
    raw === 'inputTokens'
    || raw === 'outputTokens'
    || raw === 'requests'
    || raw === 'cacheHitRate'
    || raw === 'lastActiveAt'
  ) {
    return raw
  }
  return 'totalTokens'
}

function parseFacetList(raw: unknown): ClientUsageFacetOption[] {
  if (!Array.isArray(raw)) return []
  const list: ClientUsageFacetOption[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.id !== 'string' || item.id.length === 0) continue
    const label = typeof item.label === 'string' && item.label.length > 0 ? item.label : item.id
    list.push({
      id: item.id,
      label,
      count: nonNegNum(item.count),
      totalTokens: nonNegNum(item.totalTokens),
    })
  }
  return list
}

function parseLinkedSession(raw: unknown): ClientUsageLinkedSession | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return undefined
  const counters = parseCounters(raw)
  if (counters === undefined) return undefined
  const models: ClientUsageModelRow[] = []
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      const parsed = parseModelRow(entry)
      if (parsed !== undefined) models.push(parsed)
    }
  }
  const purposes: ClientUsagePurposeRow[] = []
  if (Array.isArray(raw.purposes)) {
    for (const entry of raw.purposes) {
      const parsed = parsePurposeRow(entry)
      if (parsed !== undefined) purposes.push(parsed)
    }
  }
  return {
    sessionId: raw.sessionId,
    title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : raw.sessionId,
    origin: nullableString(raw.origin),
    parentSessionId: nullableString(raw.parentSessionId),
    workspaceId: nullableString(raw.workspaceId),
    workspaceTitle: nullableString(raw.workspaceTitle),
    scheduleId: nullableString(raw.scheduleId),
    scheduleTitle: nullableString(raw.scheduleTitle),
    openable: raw.openable === true,
    lastActiveAt: nullableTimestamp(raw.lastActiveAt),
    ...counters,
    models,
    purposes,
  }
}

function parseBreakdownItem(raw: unknown): ClientUsageBreakdownItem | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.id !== 'string' || raw.id.length === 0) return undefined
  const counters = parseCounters(raw)
  if (counters === undefined) return undefined
  const models: ClientUsageModelRow[] = []
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      const parsed = parseModelRow(entry)
      if (parsed !== undefined) models.push(parsed)
    }
  }
  const purposes: ClientUsagePurposeRow[] = []
  if (Array.isArray(raw.purposes)) {
    for (const entry of raw.purposes) {
      const parsed = parsePurposeRow(entry)
      if (parsed !== undefined) purposes.push(parsed)
    }
  }
  const sessions: ClientUsageLinkedSession[] = []
  if (Array.isArray(raw.sessions)) {
    for (const entry of raw.sessions) {
      const parsed = parseLinkedSession(entry)
      if (parsed !== undefined) sessions.push(parsed)
    }
  }
  return {
    id: raw.id,
    groupKind: parseItemKind(raw.groupKind),
    title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : raw.id,
    primarySessionId: nullableString(raw.primarySessionId),
    primarySessionOpenable: raw.primarySessionOpenable === true,
    workspaceId: nullableString(raw.workspaceId),
    workspaceTitle: nullableString(raw.workspaceTitle),
    workspacePath: nullableString(raw.workspacePath),
    scheduleId: nullableString(raw.scheduleId),
    scheduleTitle: nullableString(raw.scheduleTitle),
    scheduleStatus: parseScheduleStatus(raw.scheduleStatus),
    origin: nullableString(raw.origin),
    parentSessionId: nullableString(raw.parentSessionId),
    sessionCount: nonNegNum(raw.sessionCount),
    subagentCount: nonNegNum(raw.subagentCount),
    sidechatCount: nonNegNum(raw.sidechatCount),
    lastActiveAt: nullableTimestamp(raw.lastActiveAt),
    ...counters,
    models,
    purposes,
    sessions,
  }
}

/**
 * Validate and normalize an untrusted JSON payload from `GET /api/models.usageBreakdown`.
 * @param raw - Untrusted response body.
 * @returns Validated {@link ClientUsageBreakdownReport}, or `undefined` when malformed.
 */
export function parseUsageBreakdownReport(raw: unknown): ClientUsageBreakdownReport | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.days !== 'number' || !Number.isFinite(raw.days) || raw.days < 1) return undefined
  if (typeof raw.todayKey !== 'string' || !DATE_KEY_RE.test(raw.todayKey)) return undefined
  const filteredTotals = parseCounters(raw.filteredTotals)
  if (filteredTotals === undefined || !Array.isArray(raw.items)) return undefined

  const scope: UsageScopeFilter = raw.scope === 'conversation' || raw.scope === 'auxiliary' ? raw.scope : 'all'
  const tzOffset = typeof raw.tzOffset === 'number' && Number.isFinite(raw.tzOffset) ? Math.trunc(raw.tzOffset) : 0
  const date = typeof raw.date === 'string' && DATE_KEY_RE.test(raw.date) ? raw.date : null
  const groupBy: ClientUsageGroupBy = raw.groupBy === 'session' ? 'session' : 'task'
  const sort = parseSortKey(raw.sort)
  const backfillStatus = raw.backfillStatus === 'running' || raw.backfillStatus === 'completed'
    ? raw.backfillStatus
    : 'idle'

  const rawFacets = isRecord(raw.facets) ? raw.facets : {}
  const facets: ClientUsageBreakdownFacets = {
    workspaces: parseFacetList(rawFacets.workspaces),
    models: parseFacetList(rawFacets.models),
    kinds: parseFacetList(rawFacets.kinds),
  }

  const items: ClientUsageBreakdownItem[] = []
  for (const entry of raw.items) {
    const parsed = parseBreakdownItem(entry)
    if (parsed !== undefined) items.push(parsed)
  }

  return {
    days: Math.trunc(raw.days),
    date,
    scope,
    tzOffset,
    todayKey: raw.todayKey,
    groupBy,
    sort,
    backfillStatus,
    totalCount: nonNegNum(raw.totalCount),
    matchedCount: nonNegNum(raw.matchedCount),
    limit: Math.max(1, Math.trunc(nonNegNum(raw.limit) || 50)),
    offset: Math.trunc(nonNegNum(raw.offset)),
    filteredTotals,
    facets,
    items,
  }
}

function parseTurnDetail(raw: unknown): ClientUsageTurnDetail | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.turn !== 'number' || !Number.isFinite(raw.turn) || raw.turn < 1) return undefined
  const counters = parseCounters(raw)
  if (counters === undefined) return undefined
  const models: ClientUsageModelRow[] = []
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      const parsed = parseModelRow(entry)
      if (parsed !== undefined) models.push(parsed)
    }
  }
  return {
    turn: Math.trunc(raw.turn),
    startedAt: nullableTimestamp(raw.startedAt),
    promptPreview: typeof raw.promptPreview === 'string' ? raw.promptPreview : '',
    steps: nonNegNum(raw.steps),
    toolCalls: nonNegNum(raw.toolCalls),
    ...counters,
    models,
  }
}

/**
 * Validate and normalize an untrusted JSON payload from `GET /api/models.usageSessionDetail`.
 * @param raw - Untrusted response body.
 * @returns Validated {@link ClientUsageSessionDetailReport}, or `undefined` when malformed.
 */
export function parseUsageSessionDetailReport(raw: unknown): ClientUsageSessionDetailReport | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) return undefined
  if (typeof raw.days !== 'number' || !Number.isFinite(raw.days) || raw.days < 1) return undefined
  const totals = parseCounters(raw.totals)
  if (totals === undefined || !Array.isArray(raw.turns)) return undefined

  const turns: ClientUsageTurnDetail[] = []
  for (const entry of raw.turns) {
    const parsed = parseTurnDetail(entry)
    if (parsed !== undefined) turns.push(parsed)
  }
  const byModel: ClientUsageModelRow[] = []
  if (Array.isArray(raw.byModel)) {
    for (const entry of raw.byModel) {
      const parsed = parseModelRow(entry)
      if (parsed !== undefined) byModel.push(parsed)
    }
  }
  const byPurpose: ClientUsagePurposeRow[] = []
  if (Array.isArray(raw.byPurpose)) {
    for (const entry of raw.byPurpose) {
      const parsed = parsePurposeRow(entry)
      if (parsed !== undefined) byPurpose.push(parsed)
    }
  }
  const tzOffset = typeof raw.tzOffset === 'number' && Number.isFinite(raw.tzOffset) ? Math.trunc(raw.tzOffset) : 0
  const date = typeof raw.date === 'string' && DATE_KEY_RE.test(raw.date) ? raw.date : null

  return {
    sessionId: raw.sessionId,
    title: typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : raw.sessionId,
    origin: nullableString(raw.origin),
    parentSessionId: nullableString(raw.parentSessionId),
    workspaceId: nullableString(raw.workspaceId),
    workspaceTitle: nullableString(raw.workspaceTitle),
    scheduleId: nullableString(raw.scheduleId),
    scheduleTitle: nullableString(raw.scheduleTitle),
    scheduleStatus: parseScheduleStatus(raw.scheduleStatus),
    openable: raw.openable === true,
    available: raw.available === true,
    days: Math.trunc(raw.days),
    date,
    tzOffset,
    truncated: raw.truncated === true,
    turns,
    byModel,
    byPurpose,
    totals,
  }
}

/**
 * Format an epoch ms timestamp into a compact local `MM-DD HH:mm` string, or `"—"` when absent.
 * @param epochMs - Unix epoch timestamp in milliseconds, or `null`.
 * @returns Compact local date-time label.
 */
export function formatCompactDateTime(epochMs: number | null): string {
  if (epochMs === null || !Number.isFinite(epochMs) || epochMs <= 0) return '—'
  const date = new Date(epochMs)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

/**
 * Serialize a task/session breakdown report into a UTF-8 BOM CSV spreadsheet.
 * @param report - Loaded breakdown report.
 * @param labels - Optional live model catalog label map; when provided, appends a `top_model_alias` column.
 * @returns CSV document ready for browser download.
 */
export function serializeUsageBreakdownCsv(report: ClientUsageBreakdownReport, labels?: ModelLabelMap): string {
  const includeAlias = labels !== undefined
  const header = [
    'group_kind',
    'title',
    'id',
    'primary_session_id',
    'workspace',
    'schedule',
    'session_count',
    'subagent_count',
    'sidechat_count',
    'requests',
    'input_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'total_input_tokens',
    'output_tokens',
    'reasoning_tokens',
    'total_tokens',
    'cache_hit_rate',
    'failovers',
    'top_model',
    'last_active_at',
    ...(includeAlias ? ['top_model_alias'] : []),
  ].join(',')

  const lines = [header]
  for (const item of report.items) {
    const firstModel = item.models[0]
    const topModel = firstModel === undefined ? '' : `${firstModel.provider}/${firstModel.model}`
    const topAlias = firstModel === undefined ? '' : (resolveModelAlias(labels, firstModel.provider, firstModel.model) ?? '')
    const cacheRate = item.cacheHitRate === null ? '' : item.cacheHitRate.toFixed(4)
    const lastActive = item.lastActiveAt === null ? '' : new Date(item.lastActiveAt).toISOString()
    lines.push([
      item.groupKind,
      escapeCsvCell(item.title),
      escapeCsvCell(item.id),
      escapeCsvCell(item.primarySessionId ?? ''),
      escapeCsvCell(item.workspaceTitle ?? ''),
      escapeCsvCell(item.scheduleTitle ?? ''),
      String(item.sessionCount),
      String(item.subagentCount),
      String(item.sidechatCount),
      String(item.requests),
      String(item.inputTokens),
      String(item.cacheReadTokens),
      String(item.cacheWriteTokens),
      String(item.totalInputTokens),
      String(item.outputTokens),
      String(item.reasoningTokens),
      String(item.totalTokens),
      cacheRate,
      String(item.failovers),
      escapeCsvCell(topModel),
      lastActive,
      ...(includeAlias ? [escapeCsvCell(topAlias)] : []),
    ].join(','))
  }
  return `\uFEFF${lines.join('\n')}\n`
}

/**
 * Serialize a task/session breakdown report into pretty-printed JSON for download.
 * @param report - Loaded breakdown report.
 * @param labels - Optional live model catalog label map; when provided, attaches `modelAlias` on matching model entries.
 * @returns Indented JSON string with trailing newline.
 */
export function serializeUsageBreakdownJson(report: ClientUsageBreakdownReport, labels?: ModelLabelMap): string {
  if (labels === undefined) return `${JSON.stringify(report, null, 2)}\n`
  const payload = {
    ...report,
    items: report.items.map(item => ({
      ...item,
      models: item.models.map(row => enrichModelRow(row, labels)),
      sessions: item.sessions.map(session => ({
        ...session,
        models: session.models.map(row => enrichModelRow(row, labels)),
      })),
    })),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}
