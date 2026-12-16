/** Type-only Electron update declarations shared by the settings UI and Desktop compatibility checks. */
import type { ReinsChangelogRelease } from './changelog.ts'

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-changed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Public semantic preload fields consumed by the settings row. */
export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: DesktopChannelState['error']
}

/** Optional carrier API; it cannot select artifacts or authorize installation. */
export interface DesktopUpdateBridge {
  readonly channels?: DesktopChannelBridge
  status(): Promise<DesktopUpdatePresentation>
  open(): Promise<void>
  subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
}

/** Shared carrier status for the account row and collapsed sidebar badge. */
export interface DesktopUpdateView {
  readonly presentation?: DesktopUpdatePresentation
  readonly failed: boolean
  readonly opening: boolean
}

/** Shell-owned channel choices exposed through the isolated preload. */
export type DesktopUpdateChannel = 'nightly' | 'stable' | 'develop'

/** Current runtime selection and application status; failure never implies a successful switch. */
export interface DesktopChannelState {
  readonly channel: DesktopUpdateChannel | null
  readonly unlocked: boolean
  readonly changing: boolean
  readonly error?: 'read' | 'format' | 'channel' | 'cleanup'
}

/** Outcome of one UI action; failures are not global updater state. */
export type DesktopChannelChangeResult =
  | { readonly kind: 'applied' | 'unchanged'; readonly state: DesktopChannelState }
  | { readonly kind: 'failed'; readonly state: DesktopChannelState; readonly reason: 'save' | 'format' | 'permission' | 'apply' | 'uncertain' }

/** UI choices persist in the shell configuration, independently of Host settings. */
export interface DesktopChannelBridge {
  /** @returns Current shell selection and application status, without reading disk again. */
  get(): Promise<DesktopChannelState>
  /**
   * @param channel - Explicit user choice to persist and apply.
   * @returns The resulting selection or failure; it does not authorize installation.
   */
  set(channel: DesktopUpdateChannel): Promise<DesktopChannelChangeResult>
  /** @returns The result of explicitly confirming nightly eligibility and selecting nightly. */
  unlockNightly(): Promise<DesktopChannelChangeResult>
  /**
   * @param listener - Receives changes made from any Desktop window.
   * @returns Removes this window's subscription.
   */
  subscribe(listener: (state: DesktopChannelState) => void): () => void
}

/** Background Reins self-update phase reported by the daemon supervisor. */
export type ReinsUpdatePhase = 'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'

/** Live Host workload summary guarding Reins service restart. */
export interface ReinsUpdateTasksSnapshot {
  /** True when stopping the service now would interrupt running sessions, queued messages, or background jobs. */
  readonly busy: boolean
  /** Number of running agents (including subagents and turns awaiting approval). */
  readonly activeAgentCount: number
  /** Number of queued user inbox messages waiting for execution. */
  readonly queuedMessageCount: number
  /** Number of running or stopping background jobs. */
  readonly activeJobCount: number
}

/** JSON payload returned by `GET /api/reins/update/status`. */
export interface ReinsUpdateStatusResponse {
  /** Current background updater phase. */
  readonly phase: ReinsUpdatePhase
  /** Active installed Reins version (such as `v1.0.9`). */
  readonly currentVersion: string
  /** Target update version when downloading, ready, or installing. */
  readonly targetVersion?: string
  /** Download progress percentage (`0..100`). */
  readonly percent?: number
  /** Label of the source serving the update (CVM mirror or GitHub). */
  readonly resolvedSource?: string
  /** ISO-8601 timestamp of the latest update check. */
  readonly checkedAt?: string
  /** ISO-8601 timestamp when the staged archive finished verification. */
  readonly downloadedAt?: string
  /** ISO-8601 timestamp of the latest state persistence. */
  readonly updatedAt: string
  /** Concise failure diagnostic when `phase === 'error'`. */
  readonly error?: string
  /** Live active-task summary on this Host. */
  readonly tasks: ReinsUpdateTasksSnapshot
  /** Cross-version release highlights in `(currentVersion, targetVersion]` read from the staged slot when `phase === 'ready'`. */
  readonly pendingReleases?: readonly ReinsChangelogRelease[]
}

/** JSON payload returned by `POST /api/reins/update/apply`. */
export type ReinsUpdateApplyResponse =
  | { readonly accepted: true; readonly targetVersion: string }
  | { readonly accepted: false; readonly reason: 'busy'; readonly tasks: ReinsUpdateTasksSnapshot }
  | { readonly accepted: false; readonly reason: 'not-ready' | 'already-installing' | 'invalid-target'; readonly error: string }
