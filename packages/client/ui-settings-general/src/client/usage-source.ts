/**
 * Client-side SnapshotStore driving the full-width Reins daily token usage dashboard,
 * task/session breakdown search & filtering, and lazy per-session turn drill-down.
 * Fetches `/api/models.usageDaily`, `/api/models.usageBreakdown`, and `/api/models.usageSessionDetail`
 * with browser local timezone offset and guards against stale out-of-order responses.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  parseDailyUsageReport,
  parseUsageBreakdownReport,
  parseUsageSessionDetailReport,
  selectDefaultUsageDate,
  type ClientDailyUsageReport,
  type ClientUsageBreakdownReport,
  type ClientUsageGroupBy,
  type ClientUsageKindFilter,
  type ClientUsageSessionDetailReport,
  type ClientUsageSortKey,
  type UsageScopeFilter,
  type UsageWindowDays,
} from '../usage.ts'
import {
  EMPTY_MODEL_LABELS,
  buildModelLabelMap,
  type CatalogGroupLike,
  type ModelLabelMap,
} from '../model-display.ts'

/** Load lifecycle state of a usage dashboard section. */
export type UsageDashboardStatus = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'

/** Lazy per-session turn-detail fetch entry cached per sessionId. */
export interface UsageSessionDetailState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly detail: ClientUsageSessionDetailReport | null
  readonly errorMessage: string | null
  readonly queryKey: string
}

/** Reactive UI state owned by {@link UsageDashboardSource}. */
export interface UsageDashboardView {
  /** Current fetch lifecycle state for the daily summary report. */
  readonly status: UsageDashboardStatus
  /** Selected trailing day window (`7`, `14`, `30`, or `90`). */
  readonly days: UsageWindowDays
  /** Selected call scope filter (`"all"`, `"conversation"`, or `"auxiliary"`). */
  readonly scope: UsageScopeFilter
  /** Latest validated daily report from the Host, or `null` before first success. */
  readonly report: ClientDailyUsageReport | null
  /** Currently inspected local calendar day (`YYYY-MM-DD`), or `null` when empty. */
  readonly selectedDate: string | null
  /** Whether a background refresh of the daily report is in flight. */
  readonly refreshing: boolean
  /** Diagnostic message when daily report fetch failed, or `null`. */
  readonly errorMessage: string | null
  /** Optional single local calendar date locking the breakdown table (`YYYY-MM-DD`). */
  readonly breakdownDateLock: string | null
  /** Active task/session grouping mode (`"task"` or `"session"`). */
  readonly groupBy: ClientUsageGroupBy
  /** Current free-text search query for task/session breakdown. */
  readonly searchQuery: string
  /** Active workspace id filter (`"all"` for all workspaces). */
  readonly workspaceFilter: string
  /** Active source kind filter (`"all"`, `"schedule"`, `"session"`, `"subagent"`, `"side"`, `"unattributed"`). */
  readonly kindFilter: ClientUsageKindFilter
  /** Active `provider/model` filter (`"all"` for all models). */
  readonly modelFilter: string
  /** Active breakdown sort metric. */
  readonly sortBy: ClientUsageSortKey
  /** Zero-based breakdown page index. */
  readonly breakdownPage: number
  /** Breakdown page size. */
  readonly breakdownPageSize: number
  /** Current fetch lifecycle state for the task/session breakdown section. */
  readonly breakdownStatus: UsageDashboardStatus
  /** Latest validated breakdown report, or `null` before first success. */
  readonly breakdown: ClientUsageBreakdownReport | null
  /** Whether a background refresh of the breakdown is in flight. */
  readonly breakdownRefreshing: boolean
  /** Diagnostic message when breakdown fetch failed, or `null`. */
  readonly breakdownError: string | null
  /** Cached on-demand per-session turn details keyed by `sessionId`. */
  readonly sessionDetails: Readonly<Record<string, UsageSessionDetailState>>
  /** Live model catalog display names keyed by `"provider/model"`. */
  readonly modelLabels: ModelLabelMap
}

/** Injectable dependencies for {@link UsageDashboardSource} tests. */
export interface UsageDashboardSourceOptions {
  /** Fetch implementation override (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch
  /** Base URL resolver override (defaults to `document.baseURI`). */
  readonly baseUri?: string
  /** Browser timezone offset override in minutes (defaults to `new Date().getTimezoneOffset()`). */
  readonly getTimezoneOffset?: () => number
  /** Debounce delay in milliseconds for free-text search queries (defaults to `180`). */
  readonly searchDebounceMs?: number
  /** Number of rows per page in the breakdown table (defaults to `20`). */
  readonly pageSize?: number
  /** Optional catalog fetcher resolving configured model aliases from `models.catalog()`. */
  readonly fetchCatalog?: () => Promise<
    | { readonly ok: true; readonly value: { readonly groups: readonly CatalogGroupLike[] } }
    | { readonly ok: false }
  >
}

const DEFAULT_BREAKDOWN_PAGE_SIZE = 20
const DEFAULT_SEARCH_DEBOUNCE_MS = 180

function resolveOrigin(baseUri: string | undefined): string {
  return baseUri ?? (typeof document === 'undefined' ? 'http://localhost/' : document.baseURI)
}

function buildUsageUrl(
  baseUri: string | undefined,
  days: UsageWindowDays,
  tzOffset: number,
  scope: UsageScopeFilter,
): string {
  const url = new URL('api/models.usageDaily', resolveOrigin(baseUri))
  url.searchParams.set('days', String(days))
  url.searchParams.set('tzOffset', String(tzOffset))
  url.searchParams.set('scope', scope)
  return url.toString()
}

function buildBreakdownUrl(
  baseUri: string | undefined,
  view: UsageDashboardView,
  tzOffset: number,
): string {
  const url = new URL('api/models.usageBreakdown', resolveOrigin(baseUri))
  url.searchParams.set('days', String(view.days))
  url.searchParams.set('tzOffset', String(tzOffset))
  url.searchParams.set('scope', view.scope)
  url.searchParams.set('groupBy', view.groupBy)
  url.searchParams.set('sort', view.sortBy)
  url.searchParams.set('limit', String(view.breakdownPageSize))
  url.searchParams.set('offset', String(view.breakdownPage * view.breakdownPageSize))
  if (view.breakdownDateLock !== null) {
    url.searchParams.set('date', view.breakdownDateLock)
  }
  const trimmedQ = view.searchQuery.trim()
  if (trimmedQ.length > 0) {
    url.searchParams.set('q', trimmedQ)
  }
  if (view.workspaceFilter !== 'all') {
    url.searchParams.set('workspaceId', view.workspaceFilter)
  }
  if (view.kindFilter !== 'all') {
    url.searchParams.set('kind', view.kindFilter)
  }
  if (view.modelFilter !== 'all') {
    url.searchParams.set('model', view.modelFilter)
  }
  return url.toString()
}

function buildSessionDetailUrl(
  baseUri: string | undefined,
  sessionId: string,
  days: UsageWindowDays,
  dateLock: string | null,
  tzOffset: number,
): string {
  const url = new URL('api/models.usageSessionDetail', resolveOrigin(baseUri))
  url.searchParams.set('sessionId', sessionId)
  url.searchParams.set('days', String(days))
  url.searchParams.set('tzOffset', String(tzOffset))
  if (dateLock !== null) {
    url.searchParams.set('date', dateLock)
  }
  return url.toString()
}

function detailQueryKey(days: UsageWindowDays, dateLock: string | null, tzOffset: number): string {
  return `${String(days)}|${dateLock ?? ''}|${String(tzOffset)}`
}

/**
 * Observable controller managing window/scope filters, local timezone queries,
 * day drill-down selection, task/session search & pagination, and lazy turn details
 * for {@link UsageDashboardPage}.
 */
export class UsageDashboardSource {
  /** Reactive snapshot store backing the usage dashboard page. */
  readonly store: ReturnType<typeof createSnapshotStore<UsageDashboardView>>

  private readonly fetchImpl: typeof fetch | undefined
  private readonly fetchCatalog: UsageDashboardSourceOptions['fetchCatalog']
  private readonly baseUri: string | undefined
  private readonly getTimezoneOffset: () => number
  private readonly searchDebounceMs: number
  private requestSeq = 0
  private breakdownSeq = 0
  private catalogSeq = 0
  private inflight: AbortController | undefined
  private breakdownInflight: AbortController | undefined
  private searchTimer: ReturnType<typeof setTimeout> | undefined
  private readonly detailControllers = new Map<string, AbortController>()
  private disposed = false

  /**
   * @param options - Optional fetch, base URI, timezone, debounce, page-size, and catalog overrides.
   */
  constructor(options: UsageDashboardSourceOptions = {}) {
    this.fetchImpl = options.fetchImpl
      ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined)
    this.fetchCatalog = options.fetchCatalog
    this.baseUri = options.baseUri
    this.getTimezoneOffset = options.getTimezoneOffset ?? (() => new Date().getTimezoneOffset())
    this.searchDebounceMs = options.searchDebounceMs ?? DEFAULT_SEARCH_DEBOUNCE_MS
    const pageSize = Math.min(200, Math.max(1, Math.floor(options.pageSize ?? DEFAULT_BREAKDOWN_PAGE_SIZE)))
    this.store = createSnapshotStore<UsageDashboardView>({
      status: 'idle',
      days: 30,
      scope: 'all',
      report: null,
      selectedDate: null,
      refreshing: false,
      errorMessage: null,
      breakdownDateLock: null,
      groupBy: 'task',
      searchQuery: '',
      workspaceFilter: 'all',
      kindFilter: 'all',
      modelFilter: 'all',
      sortBy: 'totalTokens',
      breakdownPage: 0,
      breakdownPageSize: pageSize,
      breakdownStatus: 'idle',
      breakdown: null,
      breakdownRefreshing: false,
      breakdownError: null,
      sessionDetails: {},
      modelLabels: EMPTY_MODEL_LABELS,
    })
  }

  private isStale(seq: number, signal: AbortSignal): boolean {
    return this.disposed || seq !== this.requestSeq || signal.aborted
  }

  private isBreakdownStale(seq: number, signal: AbortSignal): boolean {
    return this.disposed || seq !== this.breakdownSeq || signal.aborted
  }

  private isDetailStale(signal: AbortSignal): boolean {
    return this.disposed || signal.aborted
  }

  private isCatalogStale(seq: number): boolean {
    return this.disposed || seq !== this.catalogSeq
  }

  private patch(fields: Partial<UsageDashboardView>): void {
    this.store.set({ ...this.store.getSnapshot(), ...fields })
  }

  private clearDetailCache(): void {
    for (const controller of this.detailControllers.values()) {
      controller.abort()
    }
    this.detailControllers.clear()
    if (Object.keys(this.store.getSnapshot().sessionDetails).length > 0) {
      this.patch({ sessionDetails: {} })
    }
  }

  /**
   * Refresh live model catalog aliases without failing or blocking usage data rendering.
   */
  async refreshModelLabels(): Promise<void> {
    if (this.disposed || this.fetchCatalog === undefined) return
    const seq = ++this.catalogSeq
    try {
      const response = await this.fetchCatalog()
      if (this.isCatalogStale(seq) || !response.ok) return
      this.patch({ modelLabels: buildModelLabelMap(response.value.groups) })
    } catch (error: unknown) {
      // Catalog errors degrade silently to plain provider/model identifiers.
      void error
    }
  }

  /**
   * Fetch both the daily usage report and the active task/session breakdown in parallel.
   * Preserves previously loaded data while refreshing so the UI never flickers blank.
   */
  async load(): Promise<void> {
    if (this.disposed) return
    await Promise.all([this.loadDaily(), this.loadBreakdown(), this.refreshModelLabels()])
  }

  /**
   * Fetch the daily usage series (`/api/models.usageDaily`) for the active `days` and `scope`.
   */
  async loadDaily(): Promise<void> {
    if (this.disposed) return
    if (this.fetchImpl === undefined) {
      this.patch({
        status: 'unavailable',
        refreshing: false,
        errorMessage: null,
      })
      return
    }

    this.inflight?.abort()
    const controller = new AbortController()
    this.inflight = controller
    const seq = ++this.requestSeq
    const { days, scope, report: existing } = this.store.getSnapshot()

    this.patch(existing === null
      ? { status: 'loading', errorMessage: null }
      : { refreshing: true, errorMessage: null })

    const url = buildUsageUrl(this.baseUri, days, this.getTimezoneOffset(), scope)
    const fetchFn = this.fetchImpl
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (this.isStale(seq, controller.signal)) return

      if (response.status === 404) {
        this.patch({
          status: 'unavailable',
          refreshing: false,
          errorMessage: null,
        })
        return
      }
      if (!response.ok) {
        this.patch({
          status: existing === null ? 'error' : 'ready',
          refreshing: false,
          errorMessage: `HTTP ${String(response.status)}`,
        })
        return
      }

      const raw: unknown = await response.json()
      if (this.isStale(seq, controller.signal)) return

      const parsed = parseDailyUsageReport(raw)
      if (parsed === undefined) {
        this.patch({
          status: existing === null ? 'error' : 'ready',
          refreshing: false,
          errorMessage: 'invalid_payload',
        })
        return
      }

      const prevSelected = this.store.getSnapshot().selectedDate
      const stillInSeries = prevSelected !== null && parsed.series.some(day => day.date === prevSelected)
      const nextSelected = stillInSeries ? prevSelected : selectDefaultUsageDate(parsed)

      this.patch({
        status: 'ready',
        report: parsed,
        selectedDate: nextSelected,
        refreshing: false,
        errorMessage: null,
      })
    } catch (error: unknown) {
      if (this.isStale(seq, controller.signal)) return
      const message = error instanceof Error && error.message.length > 0 ? error.message : 'network_error'
      this.patch({
        status: existing === null ? 'error' : 'ready',
        refreshing: false,
        errorMessage: message,
      })
    }
  }

  /**
   * Fetch the task/session breakdown (`/api/models.usageBreakdown`) for the active query filters.
   */
  async loadBreakdown(): Promise<void> {
    if (this.disposed) return
    if (this.fetchImpl === undefined) {
      this.patch({
        breakdownStatus: 'unavailable',
        breakdownRefreshing: false,
        breakdownError: null,
      })
      return
    }

    this.breakdownInflight?.abort()
    const controller = new AbortController()
    this.breakdownInflight = controller
    const seq = ++this.breakdownSeq
    const current = this.store.getSnapshot()
    const existing = current.breakdown

    this.patch(existing === null
      ? { breakdownStatus: 'loading', breakdownError: null }
      : { breakdownRefreshing: true, breakdownError: null })

    const url = buildBreakdownUrl(this.baseUri, current, this.getTimezoneOffset())
    const fetchFn = this.fetchImpl
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (this.isBreakdownStale(seq, controller.signal)) return

      if (response.status === 404) {
        this.patch({
          breakdownStatus: 'unavailable',
          breakdownRefreshing: false,
          breakdownError: null,
        })
        return
      }
      if (!response.ok) {
        this.patch({
          breakdownStatus: existing === null ? 'error' : 'ready',
          breakdownRefreshing: false,
          breakdownError: `HTTP ${String(response.status)}`,
        })
        return
      }

      const raw: unknown = await response.json()
      if (this.isBreakdownStale(seq, controller.signal)) return

      const parsed = parseUsageBreakdownReport(raw)
      if (parsed === undefined) {
        this.patch({
          breakdownStatus: existing === null ? 'error' : 'ready',
          breakdownRefreshing: false,
          breakdownError: 'invalid_payload',
        })
        return
      }

      this.patch({
        breakdownStatus: 'ready',
        breakdown: parsed,
        breakdownRefreshing: false,
        breakdownError: null,
      })
    } catch (error: unknown) {
      if (this.isBreakdownStale(seq, controller.signal)) return
      const message = error instanceof Error && error.message.length > 0 ? error.message : 'network_error'
      this.patch({
        breakdownStatus: existing === null ? 'error' : 'ready',
        breakdownRefreshing: false,
        breakdownError: message,
      })
    }
  }

  /**
   * Lazily fetch per-turn usage details (`/api/models.usageSessionDetail`) for one session.
   * Reuses cached data when the active window and date lock are unchanged unless `force` is true.
   * @param sessionId - target session identifier.
   * @param force - bypass cache and re-fetch.
   */
  async loadSessionDetail(sessionId: string, force = false): Promise<void> {
    if (this.disposed || sessionId.length === 0 || this.fetchImpl === undefined) return
    const snap = this.store.getSnapshot()
    const tzOffset = this.getTimezoneOffset()
    const key = detailQueryKey(snap.days, snap.breakdownDateLock, tzOffset)
    const cached = snap.sessionDetails[sessionId]
    if (!force && cached !== undefined && cached.queryKey === key && (cached.status === 'ready' || cached.status === 'loading')) {
      return
    }

    this.detailControllers.get(sessionId)?.abort()
    const controller = new AbortController()
    this.detailControllers.set(sessionId, controller)

    this.patch({
      sessionDetails: {
        ...this.store.getSnapshot().sessionDetails,
        [sessionId]: {
          status: 'loading',
          detail: cached?.queryKey === key ? cached.detail : null,
          errorMessage: null,
          queryKey: key,
        },
      },
    })

    const url = buildSessionDetailUrl(this.baseUri, sessionId, snap.days, snap.breakdownDateLock, tzOffset)
    const fetchFn = this.fetchImpl
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      })
      if (this.isDetailStale(controller.signal)) return

      if (!response.ok) {
        this.patch({
          sessionDetails: {
            ...this.store.getSnapshot().sessionDetails,
            [sessionId]: {
              status: 'error',
              detail: null,
              errorMessage: `HTTP ${String(response.status)}`,
              queryKey: key,
            },
          },
        })
        return
      }

      const raw: unknown = await response.json()
      if (this.isDetailStale(controller.signal)) return

      const parsed = parseUsageSessionDetailReport(raw)
      if (parsed === undefined) {
        this.patch({
          sessionDetails: {
            ...this.store.getSnapshot().sessionDetails,
            [sessionId]: {
              status: 'error',
              detail: null,
              errorMessage: 'invalid_payload',
              queryKey: key,
            },
          },
        })
        return
      }

      this.patch({
        sessionDetails: {
          ...this.store.getSnapshot().sessionDetails,
          [sessionId]: {
            status: 'ready',
            detail: parsed,
            errorMessage: null,
            queryKey: key,
          },
        },
      })
    } catch (error: unknown) {
      if (this.isDetailStale(controller.signal)) return
      const message = error instanceof Error && error.message.length > 0 ? error.message : 'network_error'
      this.patch({
        sessionDetails: {
          ...this.store.getSnapshot().sessionDetails,
          [sessionId]: {
            status: 'error',
            detail: null,
            errorMessage: message,
            queryKey: key,
          },
        },
      })
    } finally {
      if (this.detailControllers.get(sessionId) === controller) {
        this.detailControllers.delete(sessionId)
      }
    }
  }

  /**
   * Switch the trailing window (`7`, `14`, `30`, or `90` days) and reload.
   * @param days - Target day window.
   */
  setDays(days: UsageWindowDays): void {
    if (this.store.getSnapshot().days === days) return
    this.clearDetailCache()
    this.patch({ days, breakdownDateLock: null, breakdownPage: 0 })
    void this.load()
  }

  /**
   * Switch the call scope filter (`"all"`, `"conversation"`, or `"auxiliary"`) and reload.
   * @param scope - Target scope filter.
   */
  setScope(scope: UsageScopeFilter): void {
    if (this.store.getSnapshot().scope === scope) return
    this.patch({ scope, breakdownPage: 0 })
    void this.load()
  }

  /**
   * Select one local calendar date for the drill-down card below the chart.
   * @param date - Local `YYYY-MM-DD` key.
   */
  selectDate(date: string): void {
    if (this.store.getSnapshot().selectedDate === date) return
    this.patch({ selectedDate: date })
  }

  /**
   * Lock or unlock the breakdown table to a single local calendar date (`YYYY-MM-DD`).
   * @param date - Local date key, or `null` to show the full trailing window.
   */
  setBreakdownDateLock(date: string | null): void {
    if (this.store.getSnapshot().breakdownDateLock === date) return
    this.clearDetailCache()
    this.patch({ breakdownDateLock: date, breakdownPage: 0 })
    void this.loadBreakdown()
  }

  /**
   * Switch task vs standalone session grouping and reload breakdown.
   * @param groupBy - `"task"` or `"session"`.
   */
  setGroupBy(groupBy: ClientUsageGroupBy): void {
    if (this.store.getSnapshot().groupBy === groupBy) return
    this.patch({ groupBy, breakdownPage: 0 })
    void this.loadBreakdown()
  }

  /**
   * Update the free-text search query and trigger a debounced breakdown reload.
   * @param query - raw user search input.
   */
  setSearchQuery(query: string): void {
    if (this.store.getSnapshot().searchQuery === query) return
    this.patch({ searchQuery: query, breakdownPage: 0 })
    if (this.searchTimer !== undefined) {
      clearTimeout(this.searchTimer)
      this.searchTimer = undefined
    }
    if (this.searchDebounceMs <= 0) {
      void this.loadBreakdown()
      return
    }
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined
      void this.loadBreakdown()
    }, this.searchDebounceMs)
  }

  /**
   * Filter breakdown rows to one workspace id (or `"all"`).
   * @param workspaceId - workspace id or `"all"`.
   */
  setWorkspaceFilter(workspaceId: string): void {
    if (this.store.getSnapshot().workspaceFilter === workspaceId) return
    this.patch({ workspaceFilter: workspaceId, breakdownPage: 0 })
    void this.loadBreakdown()
  }

  /**
   * Filter breakdown rows by source kind.
   * @param kind - source kind filter.
   */
  setKindFilter(kind: ClientUsageKindFilter): void {
    if (this.store.getSnapshot().kindFilter === kind) return
    this.patch({ kindFilter: kind, breakdownPage: 0 })
    void this.loadBreakdown()
  }

  /**
   * Filter breakdown rows to one `provider/model` route (or `"all"`).
   * @param model - route string or `"all"`.
   */
  setModelFilter(model: string): void {
    if (this.store.getSnapshot().modelFilter === model) return
    this.patch({ modelFilter: model, breakdownPage: 0 })
    void this.loadBreakdown()
  }

  /**
   * Change the breakdown sort metric and reload.
   * @param sortBy - target sort metric.
   */
  setSortBy(sortBy: ClientUsageSortKey): void {
    if (this.store.getSnapshot().sortBy === sortBy) return
    this.patch({ sortBy, breakdownPage: 0 })
    void this.loadBreakdown()
  }

  /**
   * Navigate to another page of breakdown results.
   * @param page - zero-based page index.
   */
  setBreakdownPage(page: number): void {
    const safePage = Math.max(0, Math.floor(page))
    if (this.store.getSnapshot().breakdownPage === safePage) return
    this.patch({ breakdownPage: safePage })
    void this.loadBreakdown()
  }

  /**
   * Reset all breakdown search, facet, and date-lock filters back to defaults.
   */
  resetBreakdownFilters(): void {
    if (this.searchTimer !== undefined) {
      clearTimeout(this.searchTimer)
      this.searchTimer = undefined
    }
    const hadDateLock = this.store.getSnapshot().breakdownDateLock !== null
    if (hadDateLock) this.clearDetailCache()
    this.patch({
      breakdownDateLock: null,
      searchQuery: '',
      workspaceFilter: 'all',
      kindFilter: 'all',
      modelFilter: 'all',
      sortBy: 'totalTokens',
      breakdownPage: 0,
    })
    void this.loadBreakdown()
  }

  /** Refresh model alias labels only when the page has already loaded at least once. */
  refreshModelLabelsIfLoaded(): void {
    if (this.store.getSnapshot().status === 'idle') return
    void this.refreshModelLabels()
  }

  /** Refresh only when the page has already loaded at least once. */
  refreshIfLoaded(): void {
    if (this.store.getSnapshot().status === 'idle') return
    this.clearDetailCache()
    void this.load()
  }

  /** Cancel any in-flight requests and pending search debounce during plugin disposal. */
  dispose(): void {
    this.disposed = true
    if (this.searchTimer !== undefined) {
      clearTimeout(this.searchTimer)
      this.searchTimer = undefined
    }
    this.inflight?.abort()
    this.inflight = undefined
    this.breakdownInflight?.abort()
    this.breakdownInflight = undefined
    for (const controller of this.detailControllers.values()) {
      controller.abort()
    }
    this.detailControllers.clear()
  }
}
