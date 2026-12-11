/**
 * Browser-side state manager for Reins in-app Changelog & What's New modal,
 * tracking modal mode, bundled offline release notes, and `localStorage` read watermark.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import rawChangelog from '../reins-changelog.json'
import {
  compareReinsVersions,
  isValidReinsVersion,
  parseReinsChangelog,
  resolveWhatsNewReleases,
  type ReinsChangelogRelease,
} from '../changelog.ts'

/** `localStorage` key recording the highest Reins version whose release notes were seen. */
export const REINS_CHANGELOG_STORAGE_KEY = 'reins.changelog.lastSeenVersion'

/** Display mode of the shared changelog modal. */
export type ReinsChangelogModalMode = 'whats-new' | 'history'

/** Observable UI state for {@link ReinsChangelogModal}. */
export interface ReinsChangelogView {
  /** Whether the modal is currently open. */
  readonly open: boolean
  /** Active display mode (`whats-new` after upgrade, `history` full timeline). */
  readonly mode: ReinsChangelogModalMode
  /** Active running Reins version (`vX.Y.Z`), when resolved. */
  readonly currentVersion: string | undefined
  /** Read watermark captured before opening, used to tag unread entries with `NEW`. */
  readonly lastSeenVersion: string | undefined
  /** Full bundled release timeline sorted newest-first. */
  readonly allReleases: readonly ReinsChangelogRelease[]
  /** Unread releases shown in `whats-new` mode. */
  readonly whatsNewReleases: readonly ReinsChangelogRelease[]
}

/** Storage adapter accepted by {@link ReinsChangelogSource} for deterministic testing. */
export interface ReinsChangelogStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** Configuration options for {@link ReinsChangelogSource}. */
export interface ReinsChangelogSourceOptions {
  /** Override bundled releases list (defaults to `src/reins-changelog.json`). */
  readonly releases?: readonly ReinsChangelogRelease[]
  /** Override storage implementation (defaults to `globalThis.localStorage`). */
  readonly storage?: ReinsChangelogStorage | null
}

/** Validated offline release notes bundled directly into the browser client. */
export const BUNDLED_REINS_RELEASES: readonly ReinsChangelogRelease[] =
  parseReinsChangelog(rawChangelog)?.releases ?? []

function defaultStorage(): ReinsChangelogStorage | undefined {
  try {
    return typeof globalThis.localStorage === 'object' ? globalThis.localStorage : undefined
  } catch (error) {
    // Restricted browser contexts (such as private iframe storage blocks) degrade to in-memory state.
    void error
    return undefined
  }
}

function readWatermark(storage: ReinsChangelogStorage | undefined): string | undefined {
  if (storage === undefined) return undefined
  try {
    const raw = storage.getItem(REINS_CHANGELOG_STORAGE_KEY)?.trim()
    return raw !== undefined && raw !== '' && isValidReinsVersion(raw) ? raw : undefined
  } catch (error) {
    // Storage read failure degrades cleanly without surfacing an error modal.
    void error
    return undefined
  }
}

function writeWatermark(storage: ReinsChangelogStorage | undefined, version: string): void {
  if (storage === undefined || !isValidReinsVersion(version)) return
  try {
    storage.setItem(REINS_CHANGELOG_STORAGE_KEY, version)
  } catch (error) {
    // Quota or read-only storage errors must not block closing the modal.
    void error
  }
}

/**
 * Coordinates automatic post-upgrade What's New popups, manual history browsing,
 * and `localStorage` read watermark persistence.
 */
export class ReinsChangelogSource {
  /** Reactive snapshot store backing the changelog modal and unread state. */
  readonly store: ReturnType<typeof createSnapshotStore<ReinsChangelogView>>

  private readonly storage: ReinsChangelogStorage | undefined
  private autoEvaluatedForVersion: string | undefined

  /**
   * @param options - Optional bundled release list and storage overrides for tests.
   */
  constructor(options: ReinsChangelogSourceOptions = {}) {
    this.storage = options.storage === null ? undefined : (options.storage ?? defaultStorage())
    const releases = options.releases ?? BUNDLED_REINS_RELEASES
    this.store = createSnapshotStore<ReinsChangelogView>({
      open: false,
      mode: 'history',
      currentVersion: undefined,
      lastSeenVersion: readWatermark(this.storage),
      allReleases: releases,
      whatsNewReleases: [],
    })
  }

  /**
   * Open the full release-history timeline modal.
   * @param currentVersion - Active running version used to badge the current release.
   */
  openHistory(currentVersion?: string): void {
    const prev = this.store.getSnapshot()
    const resolvedCurrent = currentVersion !== undefined && isValidReinsVersion(currentVersion)
      ? currentVersion
      : prev.currentVersion ?? prev.allReleases[0]?.version
    this.store.set({
      ...prev,
      open: true,
      mode: 'history',
      currentVersion: resolvedCurrent,
      lastSeenVersion: readWatermark(this.storage) ?? prev.lastSeenVersion,
    })
  }

  /**
   * Switch an open What's New modal in-place to the full release-history timeline.
   */
  switchToHistory(): void {
    const prev = this.store.getSnapshot()
    if (!prev.open) return
    this.store.set({
      ...prev,
      mode: 'history',
    })
  }

  /**
   * Close the modal and persist the active version as seen so What's New will not reopen for it.
   */
  closeAndMarkSeen(): void {
    const prev = this.store.getSnapshot()
    const versionToMark = prev.currentVersion ?? prev.whatsNewReleases[0]?.version
    if (versionToMark !== undefined && isValidReinsVersion(versionToMark)) {
      writeWatermark(this.storage, versionToMark)
    }
    const nextSeen = versionToMark !== undefined && isValidReinsVersion(versionToMark)
      ? versionToMark
      : prev.lastSeenVersion
    this.store.set({
      ...prev,
      open: false,
      lastSeenVersion: nextSeen,
      whatsNewReleases: [],
    })
  }

  /**
   * Mark the current version as read right before executing a highlight's quick-try action.
   */
  markSeenAndClose(): void {
    this.closeAndMarkSeen()
  }

  /**
   * Evaluate whether What's New should auto-open once for the active running version.
   * Respects onboarding, busy modals, and fresh-install silent watermark initialization.
   * @param context - Running version and current shell readiness flags.
   */
  evaluateAutoOpen(context: {
    readonly currentVersion: string
    readonly onboardingActive: boolean
    readonly hasExistingSessions: boolean
    readonly modalBusy: boolean
  }): void {
    if (!isValidReinsVersion(context.currentVersion)) return
    if (this.autoEvaluatedForVersion === context.currentVersion) return

    const prev = this.store.getSnapshot()
    const lastSeenVersion = readWatermark(this.storage)
    const decision = resolveWhatsNewReleases({
      releases: prev.allReleases,
      currentVersion: context.currentVersion,
      lastSeenVersion,
      onboardingActive: context.onboardingActive,
      hasExistingSessions: context.hasExistingSessions,
      modalBusy: context.modalBusy || prev.open,
    })

    if (decision.silentMarkVersion !== undefined) {
      writeWatermark(this.storage, decision.silentMarkVersion)
      this.autoEvaluatedForVersion = context.currentVersion
      this.store.set({
        ...prev,
        currentVersion: context.currentVersion,
        lastSeenVersion: decision.silentMarkVersion,
      })
      return
    }

    // While onboarding or another modal owns focus, keep waiting until the coast is clear.
    if (context.onboardingActive || context.modalBusy || prev.open) return

    this.autoEvaluatedForVersion = context.currentVersion
    if (decision.releases.length > 0) {
      this.store.set({
        ...prev,
        open: true,
        mode: 'whats-new',
        currentVersion: context.currentVersion,
        lastSeenVersion,
        whatsNewReleases: decision.releases,
      })
    } else if (prev.currentVersion !== context.currentVersion) {
      this.store.set({
        ...prev,
        currentVersion: context.currentVersion,
        lastSeenVersion,
      })
    }
  }

  /**
   * Check whether a release version is newer than the persisted watermark.
   * @param version - Release version string.
   * @returns True when `lastSeenVersion` is set and `version > lastSeenVersion`.
   */
  isUnread(version: string): boolean {
    const seen = this.store.getSnapshot().lastSeenVersion
    if (seen === undefined || !isValidReinsVersion(seen) || !isValidReinsVersion(version)) return false
    return compareReinsVersions(version, seen) > 0
  }
}
