/**
 * Per-Session predictive ghost input suggestion controller.
 *
 * Watches the Session's committed turn boundary while a composer view is mounted,
 * requests a same-Session model suggestion after a completed `turn/end` when the
 * user setting is enabled, and manages double-Enter arming, Tab one-key accept,
 * Escape dismissal, and post-accept submit cooldown.
 */
import type {
  SessionEventLikeEntry,
  SessionEventSource,
  SessionFace,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'

/** Maximum gap between the first and second Enter presses to accept a ghost suggestion. */
export const DOUBLE_ENTER_WINDOW_MS = 600

/** Brief cooldown after accepting a ghost suggestion so a stray third Enter does not submit. */
export const POST_ACCEPT_SUBMIT_COOLDOWN_MS = 200

/** Reactive ghost suggestion presentation state for one Session composer. */
export interface GhostSuggestionSnapshot {
  /** Predicted next user input text, or `null` when unavailable/dismissed. */
  readonly text: string | null
  /** Sequence number of the completed `turn/end` event this suggestion belongs to. */
  readonly turnSeq: SessionSeq | null
  /** Whether the first Enter of a double-Enter acceptance gesture is currently armed. */
  readonly armed: boolean
}

/** Result of arbitrating an unmodified Enter press against the ghost suggestion. */
export type GhostEnterOutcome = 'armed' | 'accepted' | 'cooldown' | 'pass'

/** Immutable empty ghost suggestion snapshot used when no Session or suggestion is active. */
export const ABSENT_GHOST_SUGGESTION: GhostSuggestionSnapshot = Object.freeze({
  text: null,
  turnSeq: null,
  armed: false,
})

/** Dependencies injected into `SessionInputSuggestionController`. */
export interface SessionInputSuggestionDeps {
  /** Backing Session face exposing lifecycle snapshot and optional `suggestInput`. */
  readonly session?: SessionFace
  /** Backing Session event window. */
  readonly events?: SessionEventSource
  /** Persisted user toggle controlling whether predictive suggestions run. */
  readonly enabled?: ObservableSnapshot<boolean>
  /** Called with accepted suggestion text to populate the composer draft (caret at end, undoable). */
  readonly onAccept: (text: string) => void
  /** Monotonic clock override for deterministic unit tests. */
  readonly now?: () => number
  /** Double-Enter arming window override in milliseconds. */
  readonly doubleEnterWindowMs?: number
  /** Post-accept submit cooldown override in milliseconds. */
  readonly postAcceptCooldownMs?: number
}

/**
 * Scan entries backwards to find the latest completed `turn/end` sequence number
 * when no newer `turn/start` or non-completed `turn/end` follows it.
 */
function tailCompletedTurnSeq(entries: readonly SessionEventLikeEntry[]): SessionSeq | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry === undefined || entry.type !== 'event') continue
    if (entry.event.type === 'turn/start') return null
    if (entry.event.type === 'turn/end') {
      return entry.event.data.reason.kind === 'completed' ? entry.event.seq : null
    }
  }
  return null
}

/**
 * Incrementally update the tail completed-turn sequence number from a window delta
 * without materializing full history on streaming chunk appends or history prepends.
 */
function nextCompletedTurnSeq(
  previous: SessionSeq | null,
  events: SessionEventSource,
): SessionSeq | null {
  const window = events.getSnapshot()
  switch (window.change.kind) {
    case 'prepend':
    case 'settle-assistant':
      return previous
    case 'append': {
      for (let i = window.change.entries.length - 1; i >= 0; i -= 1) {
        const entry = window.change.entries[i]
        if (entry === undefined || entry.type !== 'event') continue
        if (entry.event.type === 'turn/start') return null
        if (entry.event.type === 'turn/end') {
          return entry.event.data.reason.kind === 'completed' ? entry.event.seq : null
        }
      }
      return previous
    }
    case 'replace':
      return tailCompletedTurnSeq(window.entries)
  }
}

/** Per-Session ghost input suggestion manager. */
export class SessionInputSuggestionController {
  private readonly store: SnapshotStore<GhostSuggestionSnapshot> = createSnapshotStore(ABSENT_GHOST_SUGGESTION)
  private readonly now: () => number
  private readonly doubleEnterWindowMs: number
  private readonly postAcceptCooldownMs: number
  private readonly unsubscribers: (() => void)[] = []

  private mountedViews = 0
  private disposed = false
  private lastEventRevision = -1
  private latestCompletedTurnSeq: SessionSeq | null = null
  private requestedTurnSeq: SessionSeq | null = null
  private dismissedTurnSeq: SessionSeq | null = null
  private inFlight: { readonly turnSeq: SessionSeq; readonly controller: AbortController } | undefined
  private armedAt: number | undefined
  private armTimer: ReturnType<typeof setTimeout> | undefined
  private lastAcceptedAt: number | undefined

  /** Reactive ghost suggestion snapshot consumed by `InputBar`. */
  readonly state: ObservableSnapshot<GhostSuggestionSnapshot> = this.store

  /** @param deps - Session bindings, feature toggle, and draft-accept callback. */
  constructor(private readonly deps: SessionInputSuggestionDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.doubleEnterWindowMs = deps.doubleEnterWindowMs ?? DOUBLE_ENTER_WINDOW_MS
    this.postAcceptCooldownMs = deps.postAcceptCooldownMs ?? POST_ACCEPT_SUBMIT_COOLDOWN_MS

    if (deps.events !== undefined) {
      const initial = deps.events.getSnapshot()
      this.lastEventRevision = initial.revision
      this.latestCompletedTurnSeq = tailCompletedTurnSeq(initial.entries)
      this.unsubscribers.push(deps.events.subscribe(() => {
        this.onEventsChanged()
      }))
    }
    if (deps.session !== undefined) {
      this.unsubscribers.push(deps.session.subscribe(() => {
        this.sync()
      }))
    }
    if (deps.enabled !== undefined) {
      this.unsubscribers.push(deps.enabled.subscribe(() => {
        this.sync()
      }))
    }
  }

  /**
   * Bind one mounted composer view so suggestions fetch only while visible.
   * @returns unbind disposer.
   */
  bindView(): () => void {
    if (this.disposed) return () => {}
    this.mountedViews += 1
    this.sync()
    let released = false
    return () => {
      if (released) return
      released = true
      this.mountedViews = Math.max(0, this.mountedViews - 1)
      if (this.mountedViews === 0) {
        this.abortInFlight()
        this.disarm()
      }
    }
  }

  /**
   * Arbitrate an unmodified plain Enter press against the visible ghost suggestion.
   * @param canAccept - whether the composer is currently empty, editable, and unclaimed.
   * @returns `'armed'` on the first Enter, `'accepted'` on the second Enter within the window,
   * `'cooldown'` on a stray third Enter right after acceptance, or `'pass'` otherwise.
   */
  handleEnter(canAccept: boolean): GhostEnterOutcome {
    const currentNow = this.now()
    if (this.lastAcceptedAt !== undefined) {
      if (currentNow - this.lastAcceptedAt < this.postAcceptCooldownMs) {
        return 'cooldown'
      }
      this.lastAcceptedAt = undefined
    }
    if (!canAccept) {
      this.disarm()
      return 'pass'
    }
    const snapshot = this.store.getSnapshot()
    if (snapshot.text === null) return 'pass'

    if (snapshot.armed && this.armedAt !== undefined && currentNow - this.armedAt <= this.doubleEnterWindowMs) {
      this.acceptSnapshot(snapshot)
      return 'accepted'
    }

    this.arm(currentNow)
    return 'armed'
  }

  /**
   * Accept the visible ghost suggestion immediately (e.g. via plain Tab on an empty draft).
   * @param canAccept - whether the composer is currently empty, editable, and unclaimed.
   * @returns whether a suggestion was accepted.
   */
  accept(canAccept: boolean): boolean {
    if (!canAccept) return false
    const snapshot = this.store.getSnapshot()
    if (snapshot.text === null) return false
    this.acceptSnapshot(snapshot)
    return true
  }

  /**
   * Dismiss the current turn's ghost suggestion (e.g. via Escape).
   * @returns whether a visible suggestion was dismissed.
   */
  dismiss(): boolean {
    const snapshot = this.store.getSnapshot()
    if (snapshot.text === null) return false
    this.dismissedTurnSeq = snapshot.turnSeq
    this.clearArmTimer()
    this.store.set(ABSENT_GHOST_SUGGESTION)
    return true
  }

  /** Clear any armed double-Enter state without dismissing the suggestion text. */
  disarm(): void {
    this.clearArmTimer()
    const current = this.store.getSnapshot()
    if (current.armed) {
      this.store.set({ ...current, armed: false })
    }
  }

  /** Note an ordinary user draft edit: disarms pending Enter state and clears post-accept cooldown. */
  noteUserEdit(): void {
    this.disarm()
    this.lastAcceptedAt = undefined
  }

  /** Abort in-flight work, clear timers, and unsubscribe from all stores. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const stop of this.unsubscribers.splice(0)) stop()
    this.abortInFlight()
    this.clearArmTimer()
    this.store.set(ABSENT_GHOST_SUGGESTION)
  }

  private acceptSnapshot(snapshot: GhostSuggestionSnapshot): void {
    if (snapshot.text === null) return
    const text = snapshot.text
    this.dismissedTurnSeq = snapshot.turnSeq
    this.clearArmTimer()
    this.lastAcceptedAt = this.now()
    this.store.set(ABSENT_GHOST_SUGGESTION)
    this.deps.onAccept(text)
  }

  private arm(at: number): void {
    this.clearArmTimer()
    this.armedAt = at
    const current = this.store.getSnapshot()
    if (current.text === null) return
    this.store.set({ ...current, armed: true })
    this.armTimer = setTimeout(() => {
      this.armTimer = undefined
      this.armedAt = undefined
      const latest = this.store.getSnapshot()
      if (latest.armed) {
        this.store.set({ ...latest, armed: false })
      }
    }, this.doubleEnterWindowMs)
  }

  private clearArmTimer(): void {
    if (this.armTimer !== undefined) {
      clearTimeout(this.armTimer)
      this.armTimer = undefined
    }
    this.armedAt = undefined
  }

  private onEventsChanged(): void {
    const events = this.deps.events
    if (events === undefined) return
    const window = events.getSnapshot()
    if (window.revision === this.lastEventRevision) return
    this.lastEventRevision = window.revision
    const next = nextCompletedTurnSeq(this.latestCompletedTurnSeq, events)
    if (next !== this.latestCompletedTurnSeq) {
      this.latestCompletedTurnSeq = next
      if (next === null) {
        this.requestedTurnSeq = null
        this.dismissedTurnSeq = null
        this.abortInFlight()
        this.clearVisible()
      }
    }
    this.sync()
  }

  private sync(): void {
    if (this.disposed) return
    const isEnabled = this.deps.enabled?.getSnapshot() ?? true
    const session = this.deps.session
    const sessionSnapshot = session?.getSnapshot()

    if (
      !isEnabled
      || session === undefined
      || session.suggestInput === undefined
      || sessionSnapshot === undefined
      || sessionSnapshot.removed
      || sessionSnapshot.running
      || sessionSnapshot.subagent !== null
      || sessionSnapshot.openState !== 'open'
      || sessionSnapshot.pendingSubmissions.length > 0
    ) {
      this.abortInFlight()
      this.clearVisible()
      if (!isEnabled || sessionSnapshot?.running === true || (sessionSnapshot?.pendingSubmissions.length ?? 0) > 0) {
        this.requestedTurnSeq = null
      }
      return
    }

    const turnSeq = this.latestCompletedTurnSeq
    if (turnSeq === null) {
      this.abortInFlight()
      this.clearVisible()
      return
    }

    const current = this.store.getSnapshot()
    if (current.turnSeq !== null && current.turnSeq !== turnSeq) {
      this.clearVisible()
    }

    if (this.mountedViews === 0 || this.dismissedTurnSeq === turnSeq || this.requestedTurnSeq === turnSeq) {
      return
    }

    this.abortInFlight()
    const controller = new AbortController()
    const requestEntry = { turnSeq, controller }
    this.inFlight = requestEntry
    this.requestedTurnSeq = turnSeq

    void session.suggestInput(controller.signal).then((result) => {
      if (this.disposed || this.inFlight !== requestEntry || controller.signal.aborted) return
      this.inFlight = undefined
      if (!result.ok) return
      const { suggestion, turnSeq: resolvedSeq } = result.value
      if (
        suggestion === null
        || suggestion.trim().length === 0
        || resolvedSeq === null
        || this.latestCompletedTurnSeq !== turnSeq
        || this.dismissedTurnSeq === turnSeq
        || !(this.deps.enabled?.getSnapshot() ?? true)
      ) {
        return
      }
      const latestSession = session.getSnapshot()
      if (latestSession.running || latestSession.removed || latestSession.pendingSubmissions.length > 0) return
      this.store.set({ text: suggestion, turnSeq: resolvedSeq, armed: false })
    }, () => {
      if (this.inFlight === requestEntry) this.inFlight = undefined
    })
  }

  private abortInFlight(): void {
    if (this.inFlight === undefined) return
    const current = this.inFlight
    this.inFlight = undefined
    if (this.requestedTurnSeq === current.turnSeq) {
      this.requestedTurnSeq = null
    }
    current.controller.abort()
  }

  private clearVisible(): void {
    this.clearArmTimer()
    if (this.store.getSnapshot().text !== null || this.store.getSnapshot().armed) {
      this.store.set(ABSENT_GHOST_SUGGESTION)
    }
  }
}
