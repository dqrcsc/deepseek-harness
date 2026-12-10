/** General Settings controls for browser tab badges and desktop session notifications. */
import { useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './SessionNotificationsRow.module.css'

const STORAGE_KEY = 'reins.sessionNotifications.v1'
const PREFS_EVENT = 'reins:notification-prefs'

/** Browser-local preferences mirrored with the runtime session notifier. */
export interface NotificationPreferences {
  readonly titleBadge: boolean
  readonly desktopEnabled: boolean
  readonly onAttention: boolean
  readonly onCompletion: boolean
}

const DEFAULTS: NotificationPreferences = {
  titleBadge: true,
  desktopEnabled: true,
  onAttention: true,
  onCompletion: true,
}

type PermissionState = NotificationPermission | 'unsupported'

function readPermission(): PermissionState {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported'
  return window.Notification.permission
}

function readStoredPrefs(): NotificationPreferences {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw === null || raw.trim() === '') return DEFAULTS
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return DEFAULTS
    const record = parsed as Partial<Record<keyof NotificationPreferences, unknown>>
    return {
      titleBadge: typeof record.titleBadge === 'boolean' ? record.titleBadge : DEFAULTS.titleBadge,
      desktopEnabled: typeof record.desktopEnabled === 'boolean' ? record.desktopEnabled : DEFAULTS.desktopEnabled,
      onAttention: typeof record.onAttention === 'boolean' ? record.onAttention : DEFAULTS.onAttention,
      onCompletion: typeof record.onCompletion === 'boolean' ? record.onCompletion : DEFAULTS.onCompletion,
    }
  } catch (error) {
    // Restricted or corrupt localStorage falls back to defaults.
    void error
    return DEFAULTS
  }
}

function writeStoredPrefs(next: NotificationPreferences): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch (error) {
    // Storage quota or privacy errors do not block in-tab notification updates.
    void error
  }
  window.dispatchEvent(new Event(PREFS_EVENT))
}

/**
 * Render the General -> Notifications preference rows and browser permission request control.
 * @param props - slot runtime props and localized copy helper.
 * @returns the notification controls block.
 */
export function SessionNotificationsRow({ t }: PropsRuntime<'settings.general.group.notifications.item'> & PropsLocale<'settings'>) {
  const [prefs, setPrefs] = useState<NotificationPreferences>(() => readStoredPrefs())
  const [permission, setPermission] = useState<PermissionState>(() => readPermission())
  const [requesting, setRequesting] = useState(false)

  const update = (patch: Partial<NotificationPreferences>): void => {
    const next = { ...prefs, ...patch }
    setPrefs(next)
    writeStoredPrefs(next)
  }

  const requestGrant = (): void => {
    if (typeof window === 'undefined' || !('Notification' in window)) return
    setRequesting(true)
    void window.Notification.requestPermission()
      .then((result) => { setPermission(result) })
      .catch(() => { setPermission(readPermission()) })
      .finally(() => { setRequesting(false) })
  }

  const permissionText = permission === 'granted'
    ? t('notifications.permission.granted')
    : permission === 'denied'
      ? t('notifications.permission.denied')
      : permission === 'unsupported'
        ? t('notifications.permission.unsupported')
        : t('notifications.permission.default')

  return (
    <div className={css.group}>
      <div className={css.row}>
        <div className={css.copy}>
          <div className={css.title}>{t('notifications.titleBadge.title')}</div>
          <div className={css.description}>{t('notifications.titleBadge.description')}</div>
        </div>
        <Switch
          checked={prefs.titleBadge}
          label={t('notifications.titleBadge.title')}
          onChange={(checked) => { update({ titleBadge: checked }) }}
        />
      </div>

      <div className={css.row}>
        <div className={css.copy}>
          <div className={css.title}>{t('notifications.desktop.title')}</div>
          <div className={css.description}>{t('notifications.desktop.description')}</div>
        </div>
        <Switch
          checked={prefs.desktopEnabled}
          label={t('notifications.desktop.title')}
          onChange={(checked) => {
            update({ desktopEnabled: checked })
            if (checked && permission === 'default') requestGrant()
          }}
        />
      </div>

      {prefs.desktopEnabled && (
        <>
          <div className={css.permissionRow}>
            <span className={css.permissionStatus}>{permissionText}</span>
            {permission === 'default' && (
              <Button size="sm" variant="outline" disabled={requesting} onClick={requestGrant}>
                {t('notifications.permission.request')}
              </Button>
            )}
          </div>
          <div className={css.row}>
            <div className={css.copy}>
              <div className={css.title}>{t('notifications.attention.title')}</div>
              <div className={css.description}>{t('notifications.attention.description')}</div>
            </div>
            <Switch
              checked={prefs.onAttention}
              label={t('notifications.attention.title')}
              onChange={(checked) => { update({ onAttention: checked }) }}
            />
          </div>
          <div className={css.row}>
            <div className={css.copy}>
              <div className={css.title}>{t('notifications.completion.title')}</div>
              <div className={css.description}>{t('notifications.completion.description')}</div>
            </div>
            <Switch
              checked={prefs.onCompletion}
              label={t('notifications.completion.title')}
              onChange={(checked) => { update({ onCompletion: checked }) }}
            />
          </div>
        </>
      )}
    </div>
  )
}
