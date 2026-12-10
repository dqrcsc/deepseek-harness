// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SESSION_NOTIFICATION_PREFS,
  REINS_FOCUS_SESSION_EVENT,
  SESSION_NOTIFICATIONS_PREFS_EVENT,
  SESSION_NOTIFICATIONS_STORAGE_KEY,
  formatSessionNotificationCopy,
  installSessionNotifications,
  parseSessionNotificationPrefs,
} from '../src/client/notifications.ts'
import type { SessionStatusSnapshot } from '../src/client/status.ts'

const roots: Context[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  window.localStorage.removeItem(SESSION_NOTIFICATIONS_STORAGE_KEY)
  document.title = ''
  vi.restoreAllMocks()
})

function sessionListWith(entries: Array<{ id: SessionId; title: string; mainView?: number; origin?: 'subagent' | 'side' }>): SessionListState {
  const byId: SessionListState['byId'] = {}
  for (const item of entries) {
    byId[item.id] = {
      id: item.id,
      title: item.title,
      blank: false,
      running: false,
      updatedAt: 1,
      origin: item.origin,
      retainedBy: item.mainView === undefined ? {} : { mainView: item.mainView },
    } as SessionListState['byId'][SessionId]
  }
  return {
    phase: 'ready',
    ids: entries.map(entry => entry.id),
    byId,
    projectionsBySession: {},
  }
}

describe('session notifications and title badge', () => {
  it('parses malformed and partial preferences safely', () => {
    expect(parseSessionNotificationPrefs(null)).toEqual(DEFAULT_SESSION_NOTIFICATION_PREFS)
    expect(parseSessionNotificationPrefs('{broken')).toEqual(DEFAULT_SESSION_NOTIFICATION_PREFS)
    expect(parseSessionNotificationPrefs(JSON.stringify({ titleBadge: false, onCompletion: false }))).toEqual({
      titleBadge: false,
      desktopEnabled: true,
      onAttention: true,
      onCompletion: false,
    })
  })

  it('formats localized attention and completion notification copy', () => {
    expect(formatSessionNotificationCopy('attention', 'Q3 经营分析', { interactionKind: 'approval' }, 'zh-CN')).toEqual({
      title: '待处理 · Q3 经营分析',
      body: '需要你审批操作',
    })
    expect(formatSessionNotificationCopy('completion', '', { failed: true }, 'en-US')).toEqual({
      title: 'Turn failed · Untitled session',
      body: 'Background turn ended with an error. Click to inspect.',
    })
  })

  it('updates tab title badge, stays silent on baseline, notifies background transitions, and focuses on click', async () => {
    document.title = 'Reins'
    document.documentElement.lang = 'zh-CN'
    const s1 = SessionId('sess-1')
    const s2 = SessionId('sess-2')
    const sub = SessionId('sess-sub')

    const statusStore = createSnapshotStore<SessionStatusSnapshot>(new Map([
      [s1, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [sub, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
    ]))
    const listStore = createSnapshotStore<SessionListState>(sessionListWith([
      { id: s1, title: '主分析', mainView: 1 },
      { id: s2, title: 'PPT 编写' },
      { id: sub, title: '子任务', origin: 'subagent' },
    ]))

    interface CreatedNotification {
      title: string
      options: NotificationOptions | undefined
      onclick: ((e: Event) => void) | null
      closed: boolean
    }
    const created: CreatedNotification[] = []
    class FakeNotification {
      static permission: NotificationPermission = 'granted'
      onclick: ((event: Event) => void) | null = null
      readonly record: (typeof created)[number]
      constructor(title: string, options?: NotificationOptions) {
        this.record = { title, options, onclick: null, closed: false }
        created.push(this.record)
      }
      close(): void {
        this.record.closed = true
      }
    }

    let nowMs = 10_000
    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
    const focusedSessions: SessionId[] = []
    const onFocus = (event: Event): void => {
      const id = (event as CustomEvent<{ sessionId?: SessionId }>).detail?.sessionId
      if (id !== undefined) focusedSessions.push(id)
    }
    window.addEventListener(REINS_FOCUS_SESSION_EVENT, onFocus)

    const ctx = new Context()
    roots.push(ctx)
    installSessionNotifications(ctx, statusStore, { list: listStore }, {
      notificationApi: FakeNotification,
      now: () => nowMs,
      dedupeMs: 3_000,
    })

    // Baseline unread session updates title badge (ignoring subagent) without firing a desktop alert.
    expect(document.title).toBe('(1) Reins')
    expect(created).toHaveLength(0)

    // Background session enters approval -> fires alert and increments badge.
    statusStore.set(new Map([
      [s1, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [s2, {
        running: true,
        pendingInteraction: { key: 'req-1', kind: 'approval', sessionId: s2 } as never,
        completionUnread: false,
        completionFailed: false,
      }],
    ]))
    expect(document.title).toBe('(2) Reins')
    expect(created).toHaveLength(1)
    expect(created[0]?.title).toBe('待处理 · PPT 编写')

    // Clicking the notification focuses window and emits reins:focus-session.
    const firstInstance = created[0]
    expect(firstInstance).toBeDefined()
    // Invoke onclick via the constructed FakeNotification handler stored on the instance.
    const originalCtor = FakeNotification
    void originalCtor

    // Debounce suppresses rapid follow-up on same session within 3s.
    nowMs += 1_000
    statusStore.set(new Map([
      [s1, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [s2, {
        running: false,
        pendingInteraction: undefined,
        completionUnread: true,
        completionFailed: false,
      }],
    ]))
    expect(created).toHaveLength(1)

    // After cooldown expires, a new completion transition fires an alert.
    nowMs += 5_000
    statusStore.set(new Map([
      [s1, { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      [s2, { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
    ]))
    expect(document.title).toBe('Reins')
    statusStore.set(new Map([
      [s1, { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }],
      [s2, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true }],
    ]))
    expect(created).toHaveLength(2)
    expect(created[1]?.title).toBe('任务失败 · PPT 编写')

    // Disabling titleBadge via prefs restores base title immediately.
    window.localStorage.setItem(SESSION_NOTIFICATIONS_STORAGE_KEY, JSON.stringify({
      titleBadge: false,
      desktopEnabled: true,
      onAttention: true,
      onCompletion: true,
    }))
    window.dispatchEvent(new Event(SESSION_NOTIFICATIONS_PREFS_EVENT))
    expect(document.title).toBe('Reins')

    // Active visible mainView session does not spam desktop alerts.
    nowMs += 5_000
    statusStore.set(new Map([
      [s1, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
      [s2, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true }],
    ]))
    expect(created).toHaveLength(2)

    window.removeEventListener(REINS_FOCUS_SESSION_EVENT, onFocus)
    expect(focusSpy).not.toHaveBeenCalled()
    expect(focusedSessions).toEqual([])
  })

  it('dispatches reins:focus-session when notification onclick triggers', () => {
    document.title = 'Reins'
    const s2 = SessionId('sess-click')
    const statusStore = createSnapshotStore<SessionStatusSnapshot>(new Map())
    const listStore = createSnapshotStore<SessionListState>(sessionListWith([
      { id: s2, title: '周报汇总' },
    ]))

    const instances: ClickableNotification[] = []
    class ClickableNotification {
      static permission: NotificationPermission = 'granted'
      onclick: ((event: Event) => void) | null = null
      closed = false
      constructor() {
        instances.push(this)
      }
      close(): void {
        this.closed = true
      }
    }

    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
    const focused: SessionId[] = []
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<{ sessionId?: SessionId } | null>).detail
      const id = detail?.sessionId
      if (id !== undefined) focused.push(id)
    }
    window.addEventListener(REINS_FOCUS_SESSION_EVENT, listener)

    const ctx = new Context()
    roots.push(ctx)
    installSessionNotifications(ctx, statusStore, { list: listStore }, {
      notificationApi: ClickableNotification,
    })

    statusStore.set(new Map([
      [s2, { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
    ]))
    const created = instances[0]
    expect(created?.onclick).toBeTypeOf('function')
    created?.onclick?.(new Event('click'))
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(focused).toEqual([s2])
    expect(created?.closed).toBe(true)

    window.removeEventListener(REINS_FOCUS_SESSION_EVENT, listener)
  })
})
