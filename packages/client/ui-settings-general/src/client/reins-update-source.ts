/**
 * Browser-side observer and controller for Reins daemon self-updates.
 *
 * Probes `/api/reins/update/status` once outside Electron Desktop; when the Host
 * does not mount the Reins updater routes (404/unavailable), stops immediately
 * with zero background polling. When active, silently tracks updates and adapts
 * `ready` / `installing` states to the shared sidebar indicator bridge.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { parseReinsChangelogReleases } from '../changelog.ts'
import type {
  DesktopUpdateBridge,
  DesktopUpdatePresentation,
  ReinsUpdateApplyResponse,
  ReinsUpdateStatusResponse,
  ReinsUpdateTasksSnapshot,
} from '../types.ts'

const STATUS_PATH = '/api/reins/update/status'
const CHECK_PATH = '/api/reins/update/check'
const APPLY_PATH = '/api/reins/update/apply'

const IDLE_POLL_MS = 30_000
const ACTIVE_POLL_MS = 1_500
const PROBE_RETRY_MS = 5_000

/** Observable UI state for the Reins self-update row and confirmation modal. */
export interface ReinsUpdateView {
  /** True once `/api/reins/update/status` responds 200 OK. */
  readonly available: boolean
  /** Latest validated snapshot from the Host. */
  readonly status?: ReinsUpdateStatusResponse | undefined
  /** Whether the install-and-restart confirmation dialog is open. */
  readonly dialogOpen: boolean
  /** True while an explicit manual check request is in flight. */
  readonly checking: boolean
  /** True while waiting for the Host to accept restart or come back after restart. */
  readonly applying: boolean
  /** Task summary returned when an apply attempt was refused because work is running. */
  readonly blockedTasks?: ReinsUpdateTasksSnapshot | undefined
  /** Actionable failure message from the latest check or apply attempt. */
  readonly actionError?: string | undefined
}

/** Injectable fetch and reload hooks for deterministic client tests. */
export interface ReinsUpdateSourceOptions {
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetchImpl?: typeof fetch
  /** Custom page reload callback invoked once the restarted Host is reachable on the new version. */
  readonly reloadPage?: () => void
  /** Idle polling interval override in milliseconds. */
  readonly idlePollMs?: number
  /** Active (downloading/installing) polling interval override in milliseconds. */
  readonly activePollMs?: number
  /** Retry base interval in milliseconds when the initial probe fails transiently (non-404/405). */
  readonly probeRetryMs?: number
  /** Invoked once when the Host confirms `/api/reins/update/status` is available. */
  readonly onAvailable?: () => void
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTasksSnapshot(value: unknown): ReinsUpdateTasksSnapshot | undefined {
  if (!isPlainRecord(value)) return undefined
  const { busy, activeAgentCount, queuedMessageCount, activeJobCount } = value
  if (
    typeof busy !== 'boolean'
    || typeof activeAgentCount !== 'number'
    || typeof queuedMessageCount !== 'number'
    || typeof activeJobCount !== 'number'
  ) {
    return undefined
  }
  return { busy, activeAgentCount, queuedMessageCount, activeJobCount }
}

function parseStatusResponse(value: unknown): ReinsUpdateStatusResponse | undefined {
  if (!isPlainRecord(value)) return undefined
  const {
    phase,
    currentVersion,
    targetVersion,
    percent,
    resolvedSource,
    checkedAt,
    downloadedAt,
    updatedAt,
    error,
    tasks,
    pendingReleases,
  } = value
  const parsedTasks = parseTasksSnapshot(tasks)
  if (
    (phase !== 'idle' && phase !== 'checking' && phase !== 'downloading' && phase !== 'verifying'
      && phase !== 'ready' && phase !== 'installing' && phase !== 'error')
    || typeof currentVersion !== 'string'
    || typeof updatedAt !== 'string'
    || parsedTasks === undefined
  ) {
    return undefined
  }
  const parsedPending = parseReinsChangelogReleases(pendingReleases)
  return {
    phase,
    currentVersion,
    ...(typeof targetVersion === 'string' && targetVersion !== '' ? { targetVersion } : {}),
    ...(typeof percent === 'number' && Number.isFinite(percent) ? { percent } : {}),
    ...(typeof resolvedSource === 'string' && resolvedSource !== '' ? { resolvedSource } : {}),
    ...(typeof checkedAt === 'string' && checkedAt !== '' ? { checkedAt } : {}),
    ...(typeof downloadedAt === 'string' && downloadedAt !== '' ? { downloadedAt } : {}),
    updatedAt,
    ...(typeof error === 'string' && error !== '' ? { error } : {}),
    tasks: parsedTasks,
    ...(parsedPending === undefined ? {} : { pendingReleases: parsedPending }),
  }
}

function toSidebarPresentation(status: ReinsUpdateStatusResponse | undefined, applying: boolean): DesktopUpdatePresentation {
  if (applying || status?.phase === 'installing') {
    return {
      phase: 'installing',
      ...(status?.targetVersion !== undefined ? { version: status.targetVersion } : {}),
    }
  }
  // Keep background checks, silent downloads, and transient offline errors non-intrusive in the sidebar;
  // only surface the sidebar indicator once a verified release is ready to install.
  if (status?.phase === 'ready') {
    return {
      phase: 'ready',
      ...(status.targetVersion !== undefined ? { version: status.targetVersion } : {}),
    }
  }
  return { phase: 'idle' }
}

/**
 * Coordinates polling, manual update checks, task-gated restart admission,
 * and automatic reload after daemon upgrade.
 */
export class ReinsUpdateSource {
  /** Observable snapshot store driving the Reins settings row and restart modal. */
  readonly store = createSnapshotStore<ReinsUpdateView>({
    available: false,
    dialogOpen: false,
    checking: false,
    applying: false,
  })

  private readonly fetchImpl: typeof fetch | undefined
  private readonly reloadPage: () => void
  private readonly idlePollMs: number
  private readonly activePollMs: number
  private readonly probeRetryMs: number
  private readonly onAvailable: (() => void) | undefined
  private readonly presentationListeners = new Set<(state: DesktopUpdatePresentation) => void>()
  private live = true
  private unsupported = false
  private probeFailures = 0
  private notifiedAvailable = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private installingFromVersion: string | undefined
  private sawRestartDisconnect = false
  private readonly onVisibilityChange: () => void

  constructor(options: ReinsUpdateSourceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined)
    this.reloadPage = options.reloadPage ?? (() => { window.location.reload() })
    this.idlePollMs = options.idlePollMs ?? IDLE_POLL_MS
    this.activePollMs = options.activePollMs ?? ACTIVE_POLL_MS
    this.probeRetryMs = options.probeRetryMs ?? PROBE_RETRY_MS
    this.onAvailable = options.onAvailable
    this.onVisibilityChange = () => {
      if (!this.live || this.unsupported) return
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void this.refresh()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange)
    }
    void this.probe()
  }

  /**
   * Expose a `DesktopUpdateBridge`-compatible adapter so the shared sidebar
   * footer button and collapsed-sidebar badge render Reins ready/installing states.
   * @returns Bridge adapter backed by this source.
   */
  asDesktopBridge(): DesktopUpdateBridge {
    return {
      status: () => {
        const snapshot = this.store.getSnapshot()
        return Promise.resolve(toSidebarPresentation(snapshot.status, snapshot.applying))
      },
      open: () => {
        this.openDialog()
        return Promise.resolve()
      },
      subscribe: (listener) => {
        this.presentationListeners.add(listener)
        return () => {
          this.presentationListeners.delete(listener)
        }
      },
    }
  }

  /** Open the install-and-restart dialog and fetch fresh active-task counts. */
  openDialog(): void {
    if (!this.live) return
    const prev = this.store.getSnapshot()
    this.store.set({
      ...prev,
      dialogOpen: true,
      actionError: undefined,
      blockedTasks: prev.status?.tasks.busy === true ? prev.status.tasks : undefined,
    })
    void this.refresh()
  }

  /** Close the confirmation dialog unless a restart is actively underway. */
  closeDialog(): void {
    if (!this.live) return
    const prev = this.store.getSnapshot()
    if (prev.applying) return
    this.store.set({ ...prev, dialogOpen: false, actionError: undefined })
  }

  private isAlive(): boolean {
    return this.live
  }

  /**
   * Fetch `/api/reins/update/status` immediately and reschedule polling.
   * @returns Parsed status payload when reachable, or undefined otherwise.
   */
  async refresh(): Promise<ReinsUpdateStatusResponse | undefined> {
    if (!this.isAlive() || this.fetchImpl === undefined) return undefined
    try {
      const response = await this.fetchImpl(STATUS_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!this.isAlive()) return undefined
      if (response.status === 404 || response.status === 405) {
        this.unsupported = true
        this.clearTimer()
        this.updateView({ available: false, dialogOpen: false, checking: false, applying: false })
        return undefined
      }
      if (!response.ok) {
        const snapshot = this.store.getSnapshot()
        if (snapshot.applying) this.sawRestartDisconnect = true
        else if (!snapshot.available) this.probeFailures += 1
        this.scheduleNextPoll()
        return undefined
      }
      const raw: unknown = await response.json()
      if (!this.isAlive()) return undefined
      const parsed = parseStatusResponse(raw)
      if (parsed === undefined) {
        if (!this.store.getSnapshot().available) this.probeFailures += 1
        this.scheduleNextPoll()
        return undefined
      }
      this.probeFailures = 0

      const prev = this.store.getSnapshot()
      if (prev.applying && this.installingFromVersion !== undefined) {
        const versionChanged = parsed.currentVersion !== this.installingFromVersion
        const recoveredIdle = this.sawRestartDisconnect && parsed.phase !== 'installing'
        if (versionChanged || recoveredIdle) {
          this.clearTimer()
          this.reloadPage()
          return parsed
        }
        if (parsed.phase === 'error') {
          this.installingFromVersion = undefined
          this.sawRestartDisconnect = false
          this.updateView({
            ...prev,
            available: true,
            status: parsed,
            applying: false,
            actionError: parsed.error,
          })
          this.scheduleNextPoll()
          return parsed
        }
      }

      this.updateView({
        ...prev,
        available: true,
        status: parsed,
        checking: parsed.phase === 'checking' ? prev.checking : false,
        blockedTasks: parsed.tasks.busy ? parsed.tasks : undefined,
      })
      this.scheduleNextPoll()
      return parsed
    } catch (error) {
      // Transient network drops during daemon restart are expected while applying an update.
      void error
      if (!this.isAlive()) return undefined
      if (this.store.getSnapshot().applying) {
        this.sawRestartDisconnect = true
        this.scheduleNextPoll()
      } else if (!this.unsupported) {
        if (!this.store.getSnapshot().available) this.probeFailures += 1
        this.scheduleNextPoll()
      }
      return undefined
    }
  }

  /** Ask the supervisor to check CVM/GitHub immediately and stage any newer release. */
  async checkNow(): Promise<void> {
    if (!this.isAlive() || this.fetchImpl === undefined) return
    const prev = this.store.getSnapshot()
    if (!prev.available || prev.checking || prev.applying) return
    this.updateView({ ...prev, checking: true, actionError: undefined })
    try {
      const response = await this.fetchImpl(CHECK_PATH, {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (!this.isAlive()) return
      if (!response.ok) {
        this.updateView({ ...this.store.getSnapshot(), checking: false, actionError: 'check-failed' })
        return
      }
      await this.refresh()
    } catch (error) {
      void error
      if (!this.isAlive()) return
      this.updateView({ ...this.store.getSnapshot(), checking: false, actionError: 'check-failed' })
    }
  }

  /**
   * Request task-gated activation and daemon restart.
   * When the Host reports active sessions or jobs (`409 busy`), records `blockedTasks`
   * so the modal warns the user to wait before retrying.
   */
  async applyUpdate(): Promise<void> {
    if (!this.isAlive() || this.fetchImpl === undefined) return
    const prev = this.store.getSnapshot()
    if (!prev.available || prev.applying) return
    this.updateView({ ...prev, applying: true, actionError: undefined, blockedTasks: undefined })
    try {
      const response = await this.fetchImpl(APPLY_PATH, {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (!this.isAlive()) return
      const body = await response.json().catch(() => undefined) as ReinsUpdateApplyResponse | undefined
      if (!this.isAlive()) return
      if (response.status === 409 && body !== undefined && !body.accepted) {
        if (body.reason === 'busy') {
          this.updateView({
            ...this.store.getSnapshot(),
            applying: false,
            blockedTasks: body.tasks,
          })
          return
        }
        this.updateView({
          ...this.store.getSnapshot(),
          applying: false,
          actionError: body.error,
        })
        return
      }
      if (!response.ok) {
        this.updateView({
          ...this.store.getSnapshot(),
          applying: false,
          actionError: 'apply-failed',
        })
        return
      }
      this.installingFromVersion = prev.status?.currentVersion
      this.sawRestartDisconnect = false
      this.scheduleNextPoll()
    } catch (error) {
      void error
      if (!this.isAlive()) return
      this.updateView({
        ...this.store.getSnapshot(),
        applying: false,
        actionError: 'apply-failed',
      })
    }
  }

  /** Stop timers, DOM listeners, and ignore late responses. */
  dispose(): void {
    this.live = false
    this.clearTimer()
    this.presentationListeners.clear()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange)
    }
  }

  private async probe(): Promise<void> {
    await this.refresh()
  }

  private updateView(next: ReinsUpdateView): void {
    this.store.set(next)
    if (next.available && !this.notifiedAvailable) {
      this.notifiedAvailable = true
      this.onAvailable?.()
    }
    const presentation = toSidebarPresentation(next.status, next.applying)
    for (const listener of this.presentationListeners) {
      listener(presentation)
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private scheduleNextPoll(): void {
    this.clearTimer()
    if (!this.live || this.unsupported) return
    const snapshot = this.store.getSnapshot()
    const phase = snapshot.status?.phase
    const fast = snapshot.applying
      || phase === 'checking'
      || phase === 'downloading'
      || phase === 'verifying'
      || phase === 'installing'
    const delay = !snapshot.available && !snapshot.applying
      ? Math.min(this.idlePollMs, this.probeRetryMs * Math.min(4, Math.max(1, this.probeFailures)))
      : fast
        ? this.activePollMs
        : this.idlePollMs
    this.timer = setTimeout(() => {
      if (!this.live) return
      if (!fast && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.scheduleNextPoll()
        return
      }
      void this.refresh()
    }, delay)
  }
}
