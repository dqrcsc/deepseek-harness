/**
 * Client-side SnapshotStore driving the full-width Reins daily token usage dashboard.
 * Fetches `/api/models.usageDaily` with browser local timezone offset and guards against
 * stale out-of-order responses during rapid window or scope switching.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  parseDailyUsageReport,
  selectDefaultUsageDate,
  type ClientDailyUsageReport,
  type UsageScopeFilter,
  type UsageWindowDays,
} from '../usage.ts'

/** Load lifecycle state of the daily usage dashboard. */
export type UsageDashboardStatus = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'

/** Reactive UI state owned by {@link UsageDashboardSource}. */
export interface UsageDashboardView {
  /** Current fetch lifecycle state. */
  readonly status: UsageDashboardStatus
  /** Selected trailing day window (`7`, `14`, `30`, or `90`). */
  readonly days: UsageWindowDays
  /** Selected call scope filter (`"all"`, `"conversation"`, or `"auxiliary"`). */
  readonly scope: UsageScopeFilter
  /** Latest validated report from the Host, or `null` before first success. */
  readonly report: ClientDailyUsageReport | null
  /** Currently inspected local calendar day (`YYYY-MM-DD`), or `null` when empty. */
  readonly selectedDate: string | null
  /** Whether a background refresh is in flight over already-rendered data. */
  readonly refreshing: boolean
  /** Diagnostic message when `status === 'error'`, or `null`. */
  readonly errorMessage: string | null
}

/** Injectable dependencies for {@link UsageDashboardSource} tests. */
export interface UsageDashboardSourceOptions {
  /** Fetch implementation override (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch
  /** Base URL resolver override (defaults to `document.baseURI`). */
  readonly baseUri?: string
  /** Browser timezone offset override in minutes (defaults to `new Date().getTimezoneOffset()`). */
  readonly getTimezoneOffset?: () => number
}

function buildUsageUrl(
  baseUri: string | undefined,
  days: UsageWindowDays,
  tzOffset: number,
  scope: UsageScopeFilter,
): string {
  const origin = baseUri ?? (typeof document === 'undefined' ? 'http://localhost/' : document.baseURI)
  const url = new URL('api/models.usageDaily', origin)
  url.searchParams.set('days', String(days))
  url.searchParams.set('tzOffset', String(tzOffset))
  url.searchParams.set('scope', scope)
  return url.toString()
}

/**
 * Observable controller managing window/scope filters, local timezone queries,
 * and day drill-down selection for {@link UsageDashboardPage}.
 */
export class UsageDashboardSource {
  /** Reactive snapshot store backing the usage dashboard page. */
  readonly store: ReturnType<typeof createSnapshotStore<UsageDashboardView>>

  private readonly fetchImpl: typeof fetch | undefined
  private readonly baseUri: string | undefined
  private readonly getTimezoneOffset: () => number
  private requestSeq = 0
  private inflight: AbortController | undefined
  private disposed = false

  /**
   * @param options - Optional fetch, base URI, and timezone overrides for tests.
   */
  constructor(options: UsageDashboardSourceOptions = {}) {
    this.fetchImpl = options.fetchImpl
      ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined)
    this.baseUri = options.baseUri
    this.getTimezoneOffset = options.getTimezoneOffset ?? (() => new Date().getTimezoneOffset())
    this.store = createSnapshotStore<UsageDashboardView>({
      status: 'idle',
      days: 30,
      scope: 'all',
      report: null,
      selectedDate: null,
      refreshing: false,
      errorMessage: null,
    })
  }

  private isStale(seq: number, signal: AbortSignal): boolean {
    return this.disposed || seq !== this.requestSeq || signal.aborted
  }

  private patch(fields: Partial<UsageDashboardView>): void {
    this.store.set({ ...this.store.getSnapshot(), ...fields })
  }

  /**
   * Fetch the daily usage report for the current `days` and `scope`.
   * Preserves previously loaded data while refreshing so the UI never flickers blank.
   */
  async load(): Promise<void> {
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
   * Switch the trailing window (`7`, `14`, `30`, or `90` days) and reload.
   * @param days - Target day window.
   */
  setDays(days: UsageWindowDays): void {
    if (this.store.getSnapshot().days === days) return
    this.patch({ days })
    void this.load()
  }

  /**
   * Switch the call scope filter (`"all"`, `"conversation"`, or `"auxiliary"`) and reload.
   * @param scope - Target scope filter.
   */
  setScope(scope: UsageScopeFilter): void {
    if (this.store.getSnapshot().scope === scope) return
    this.patch({ scope })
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

  /** Refresh only when the page has already loaded at least once. */
  refreshIfLoaded(): void {
    if (this.store.getSnapshot().status === 'idle') return
    void this.load()
  }

  /** Cancel any in-flight request during plugin disposal. */
  dispose(): void {
    this.disposed = true
    this.inflight?.abort()
    this.inflight = undefined
  }
}
