/**
 * Browser desktop notifications and tab-title unread badge driven by `UiSessionStatus`.
 * Keeps baseline transitions silent so reloads and history restores never spam alerts.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionStatusSnapshot, UiSessionStatus } from './status.ts'
import { en, zh } from './locales.ts'

/** LocalStorage key shared between the runtime notifier and the General Settings controls. */
export const SESSION_NOTIFICATIONS_STORAGE_KEY = 'reins.sessionNotifications.v1'

/** Custom window event dispatched after settings updates so the active notifier refreshes immediately. */
export const SESSION_NOTIFICATIONS_PREFS_EVENT = 'reins:notification-prefs'

/** Custom window event dispatched when a user clicks a desktop notification to open its Session. */
export const REINS_FOCUS_SESSION_EVENT = 'reins:focus-session'

/** User preferences governing browser tab badges and desktop notifications. */
export interface SessionNotificationPrefs {
  /** Prefix `document.title` with `(N)` when sessions await action or carry unread completions. */
  readonly titleBadge: boolean
  /** Dispatch Web Notification API alerts for background session transitions. */
  readonly desktopEnabled: boolean
  /** Alert when a background session enters approval, plan review, or question input. */
  readonly onAttention: boolean
  /** Alert when a background session completes or fails a turn. */
  readonly onCompletion: boolean
}

/** Default notification settings: both tab badge and desktop notifications enabled (requires browser grant). */
export const DEFAULT_SESSION_NOTIFICATION_PREFS: SessionNotificationPrefs = {
  titleBadge: true,
  desktopEnabled: true,
  onAttention: true,
  onCompletion: true,
}

/** Minimal browser Notification constructor face accepted for deterministic testing. */
export interface NotificationConstructorLike {
  readonly permission: NotificationPermission
  new (title: string, options?: NotificationOptions): {
    onclick: ((event: Event) => void) | null
    close: () => void
  }
}

/** Injectable runtime dependencies for {@link installSessionNotifications}. */
export interface SessionNotificationsRuntime {
  readonly doc?: Document | undefined
  readonly win?: Window | undefined
  readonly storage?: Pick<Storage, 'getItem'> | undefined
  readonly notificationApi?: NotificationConstructorLike | undefined
  readonly now?: () => number
  readonly dedupeMs?: number
}

const BADGE_PREFIX_RE = /^\(\d+\)\s+/u
const DEFAULT_DEDUPE_MS = 3_000

/**
 * Parse stored notification preferences safely, filling defaults for missing or malformed fields.
 * @param raw - raw JSON string read from storage.
 * @returns validated preference record.
 */
export function parseSessionNotificationPrefs(raw: string | null): SessionNotificationPrefs {
  if (raw === null || raw.trim() === '') return DEFAULT_SESSION_NOTIFICATION_PREFS
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return DEFAULT_SESSION_NOTIFICATION_PREFS
    const record = parsed as Partial<Record<keyof SessionNotificationPrefs, unknown>>
    return {
      titleBadge: typeof record.titleBadge === 'boolean' ? record.titleBadge : DEFAULT_SESSION_NOTIFICATION_PREFS.titleBadge,
      desktopEnabled: typeof record.desktopEnabled === 'boolean' ? record.desktopEnabled : DEFAULT_SESSION_NOTIFICATION_PREFS.desktopEnabled,
      onAttention: typeof record.onAttention === 'boolean' ? record.onAttention : DEFAULT_SESSION_NOTIFICATION_PREFS.onAttention,
      onCompletion: typeof record.onCompletion === 'boolean' ? record.onCompletion : DEFAULT_SESSION_NOTIFICATION_PREFS.onCompletion,
    }
  } catch (error) {
    // Malformed local storage falls back to defaults without blocking startup.
    void error
    return DEFAULT_SESSION_NOTIFICATION_PREFS
  }
}

/**
 * Format a concise localized desktop notification title and body for one Session transition.
 * @param kind - transition reason (`attention` or `completion`).
 * @param sessionTitle - human-readable Session title, or empty string for untitled sessions.
 * @param detail - pending interaction discriminator or failure flag.
 * @param lang - active document language tag.
 * @returns title and body text for the browser Notification API.
 */
export function formatSessionNotificationCopy(
  kind: 'attention' | 'completion',
  sessionTitle: string,
  detail: { readonly interactionKind?: string | undefined; readonly failed?: boolean | undefined },
  lang: string,
): { readonly title: string; readonly body: string } {
  const dict = lang.toLowerCase().startsWith('zh') ? zh : en
  const name = sessionTitle.trim() === '' ? dict.untitled : sessionTitle.trim()
  if (kind === 'attention') {
    const body = detail.interactionKind === 'approval'
      ? dict.attentionApproval
      : detail.interactionKind === 'plan-review'
        ? dict.attentionPlanReview
        : dict.attentionQuestion
    return {
      title: dict.attentionTitle.replace('{name}', name),
      body,
    }
  }
  return {
    title: (detail.failed ? dict.completionFailureTitle : dict.completionSuccessTitle).replace('{name}', name),
    body: detail.failed ? dict.completionFailureBody : dict.completionSuccessBody,
  }
}

interface PreviousSessionState {
  readonly pendingKey: string | undefined
  readonly unread: boolean
}

function readPrefs(storage: Pick<Storage, 'getItem'> | undefined): SessionNotificationPrefs {
  if (storage === undefined) return DEFAULT_SESSION_NOTIFICATION_PREFS
  try {
    return parseSessionNotificationPrefs(storage.getItem(SESSION_NOTIFICATIONS_STORAGE_KEY))
  } catch (error) {
    // Restricted browser storage keeps default notification preferences.
    void error
    return DEFAULT_SESSION_NOTIFICATION_PREFS
  }
}

function resolveNotificationApi(win: Window | undefined): NotificationConstructorLike | undefined {
  if (win === undefined || !('Notification' in win)) return undefined
  const candidate = (win as Window & { Notification?: NotificationConstructorLike }).Notification
  return typeof candidate === 'function' ? candidate : undefined
}

/**
 * Install the browser tab-title badge and desktop notification listener onto `UiSessionStatus`.
 * @param ctx - Client root context for effect lifecycle disposal.
 * @param status - unified Session status table.
 * @param sessions - Session list provider used to resolve titles and main-view retention.
 * @param runtime - optional DOM/Notification overrides for unit tests.
 */
export function installSessionNotifications(
  ctx: Context,
  status: Pick<UiSessionStatus, 'getSnapshot' | 'subscribe'>,
  sessions: Pick<ISessions, 'list'>,
  runtime: SessionNotificationsRuntime = {},
): void {
  const doc = runtime.doc ?? (typeof document === 'undefined' ? undefined : document)
  const win = runtime.win ?? (typeof window === 'undefined' ? undefined : window)
  if (doc === undefined || win === undefined) return
  const storage = runtime.storage ?? (() => {
    try {
      return win.localStorage
    } catch (error) {
      // Sandboxed origins without localStorage fall back to in-memory defaults.
      void error
      return undefined
    }
  })()
  const now = runtime.now ?? (() => Date.now())
  const dedupeMs = runtime.dedupeMs ?? DEFAULT_DEDUPE_MS

  ctx.effect(() => {
    let prefs = readPrefs(storage)
    let baseTitle = doc.title.replace(BADGE_PREFIX_RE, '')
    let seeded = false
    const previous = new Map<SessionId, PreviousSessionState>()
    const lastNotifiedAt = new Map<SessionId, number>()

    const syncTitleBadge = (snapshot: SessionStatusSnapshot): void => {
      const currentRaw = doc.title
      if (!BADGE_PREFIX_RE.test(currentRaw)) {
        baseTitle = currentRaw
      }
      if (!prefs.titleBadge) {
        if (doc.title !== baseTitle) doc.title = baseTitle
        return
      }
      const list = sessions.list.getSnapshot()
      let count = 0
      for (const [id, entry] of snapshot) {
        const summary = list.byId[id]
        if (summary?.origin === 'subagent' || summary?.origin === 'side') continue
        if (entry.pendingInteraction !== undefined || entry.completionUnread) count += 1
      }
      const nextTitle = count > 0 ? `(${String(count)}) ${baseTitle}` : baseTitle
      if (doc.title !== nextTitle) doc.title = nextTitle
    }

    const emitDesktopNotification = (
      sessionId: SessionId,
      kind: 'attention' | 'completion',
      detail: { readonly interactionKind?: string | undefined; readonly failed?: boolean | undefined },
    ): void => {
      if (!prefs.desktopEnabled) return
      if (kind === 'attention' && !prefs.onAttention) return
      if (kind === 'completion' && !prefs.onCompletion) return
      const NotificationApi = runtime.notificationApi ?? resolveNotificationApi(win)
      if (NotificationApi === undefined || NotificationApi.permission !== 'granted') return

      const list = sessions.list.getSnapshot()
      const summary = list.byId[sessionId]
      if (summary?.origin === 'subagent' || summary?.origin === 'side') return
      const viewingActive = doc.visibilityState === 'visible' && (summary?.retainedBy.mainView ?? 0) > 0
      if (viewingActive) return

      const timestamp = now()
      const previousTime = lastNotifiedAt.get(sessionId)
      if (previousTime !== undefined && timestamp - previousTime < dedupeMs) return
      lastNotifiedAt.set(sessionId, timestamp)

      const lang = doc.documentElement.lang || 'zh'
      const copy = formatSessionNotificationCopy(kind, summary?.title ?? '', detail, lang)
      try {
        const notification = new NotificationApi(copy.title, {
          body: copy.body,
          tag: `reins-session-${sessionId}`,
        })
        notification.onclick = () => {
          win.focus()
          win.dispatchEvent(new CustomEvent(REINS_FOCUS_SESSION_EVENT, { detail: { sessionId } }))
          notification.close()
        }
      } catch (error) {
        // Notification construction can fail in restricted browser contexts; ignore without disrupting UI.
        void error
      }
    }

    const reconcile = (): void => {
      const snapshot = status.getSnapshot()
      syncTitleBadge(snapshot)

      if (!seeded) {
        for (const [id, entry] of snapshot) {
          previous.set(id, {
            pendingKey: entry.pendingInteraction?.key,
            unread: entry.completionUnread,
          })
        }
        seeded = true
        return
      }

      for (const [id, entry] of snapshot) {
        const prev = previous.get(id)
        const pendingKey = entry.pendingInteraction?.key
        if (pendingKey !== undefined && pendingKey !== prev?.pendingKey) {
          emitDesktopNotification(id, 'attention', { interactionKind: entry.pendingInteraction?.kind })
        } else if (entry.completionUnread && prev?.unread !== true) {
          emitDesktopNotification(id, 'completion', { failed: entry.completionFailed })
        }
        previous.set(id, { pendingKey, unread: entry.completionUnread })
      }
      for (const id of [...previous.keys()]) {
        if (!snapshot.has(id)) previous.delete(id)
      }
    }

    const reloadPrefs = (): void => {
      prefs = readPrefs(storage)
      syncTitleBadge(status.getSnapshot())
    }
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === SESSION_NOTIFICATIONS_STORAGE_KEY) reloadPrefs()
    }

    const unsubscribeStatus = status.subscribe(reconcile)
    const unsubscribeList = sessions.list.subscribe(() => { syncTitleBadge(status.getSnapshot()) })
    win.addEventListener(SESSION_NOTIFICATIONS_PREFS_EVENT, reloadPrefs)
    win.addEventListener('storage', onStorage)
    reconcile()

    return () => {
      unsubscribeStatus()
      unsubscribeList()
      win.removeEventListener(SESSION_NOTIFICATIONS_PREFS_EVENT, reloadPrefs)
      win.removeEventListener('storage', onStorage)
      if (doc.title !== baseTitle) doc.title = baseTitle
    }
  }, 'session-status: desktop notifications and title badge')
}
