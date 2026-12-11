/** Optional Electron status presentation; the native shell owns actions and Web owns visible copy. */
import { IconDownloadOutlineRegular, IconLoadingOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './DesktopUpdateIndicator.module.css'
import type { DesktopUpdateFailureKind, DesktopUpdatePresentation, DesktopUpdateView } from '../types.ts'
import type { SettingsRootInjected } from './shell-contract.ts'

type SettingsTranslate = PropsLocale<'settings'>['t']

const BUSY_PHASES: ReadonlySet<DesktopUpdatePresentation['phase']> = new Set([
  'checking', 'downloading', 'verifying', 'installing',
])

const ALERT_PHASES: ReadonlySet<DesktopUpdatePresentation['phase']> = new Set([
  'available', 'ready',
])

/**
 * Determine whether the current update state merits a prominent red notification dot.
 * @param view - current desktop or Reins update carrier snapshot.
 * @returns `true` only when a new release is available or downloaded and ready to install.
 */
export function hasUpdateAlertDot(view: DesktopUpdateView): boolean {
  const { presentation: state, failed } = view
  return !failed && state !== undefined && state.configurationError === undefined && ALERT_PHASES.has(state.phase)
}

function updateCopy(state: DesktopUpdatePresentation, t: SettingsTranslate): { label: string; detail: string } {
  if (state.configurationError !== undefined) return { label: t('desktop.channel.unavailable'), detail: t(`desktop.update.configuration.${state.configurationError}`) }
  const labels: Readonly<Record<DesktopUpdatePresentation['phase'], string>> = {
    idle: '',
    checking: t('desktop.update.checking'),
    available: t('desktop.update.available'),
    downloading: t('desktop.update.progress', { percent: state.percent ?? 0 }),
    verifying: t('desktop.update.verifying'),
    installing: t('desktop.update.installing'),
    ready: t('desktop.update.ready'),
    error: t('desktop.update.retry'),
  }
  const label = labels[state.phase]
  if (state.phase === 'checking' || state.phase === 'verifying' || state.phase === 'installing') {
    return { label, detail: state.version ?? label }
  }
  if (state.phase === 'error') {
    const failures: Readonly<Record<DesktopUpdateFailureKind, string>> = {
      configuration: t('desktop.update.configurationFailed'),
      check: t('desktop.update.checkFailed'),
      'check-network': t('desktop.update.checkNetworkFailed'),
      download: t('desktop.update.downloadFailed'),
      'download-space': t('desktop.update.downloadSpaceFailed'),
      'download-permission': t('desktop.update.downloadPermissionFailed'),
      'download-busy': t('desktop.update.downloadBusyFailed'),
      'download-network': t('desktop.update.downloadNetworkFailed'),
      install: t('desktop.update.installFailed'),
      'install-network': t('desktop.update.installNetworkFailed'),
      'stop-failed': t('desktop.update.stopFailed'),
      'tasks-changed': t('desktop.update.tasksChanged'),
      'tasks-unavailable': t('desktop.update.tasksUnavailable'),
      'fullscreen-timeout': t('desktop.update.fullscreenTimeout'),
    }
    return { label, detail: failures[state.failure ?? 'install'] }
  }
  if (state.phase === 'downloading' && state.version !== undefined) {
    return { label, detail: t('desktop.update.downloadDetail', { percent: state.percent ?? 0, version: state.version }) }
  }
  return { label, detail: state.version === undefined
    ? label
    : t('desktop.update.versionDetail', { label, version: state.version }) }
}

/**
 * Render update status with connection-indicator geometry and brand-blue labels, including retries.
 * @param props - Connection priority, sidebar width, and localized bridge-failure copy.
 * @returns Desktop-only status beside the account button, or nothing in browsers.
 */
export function DesktopUpdateIndicator({ wide, hidden, t, view, onOpen }: {
  wide: boolean
  hidden: boolean
  t: SettingsTranslate
  view: DesktopUpdateView
  onOpen: () => void
}) {
  const { presentation: state, failed, opening } = view
  if (!wide || hidden || (!failed && (state === undefined || (state.phase === 'idle' && state.configurationError === undefined)))) return null
  const retryLabel = t('desktop.update.retry')
  const copy = state === undefined ? { label: retryLabel, detail: retryLabel } : updateCopy(state, t)
  const label = failed ? retryLabel : copy.label
  const error = failed || state?.phase === 'error' || state?.configurationError !== undefined
  const busy = opening || (state !== undefined && state.configurationError === undefined && BUSY_PHASES.has(state.phase))
  const showAlertDot = !error && !busy && hasUpdateAlertDot(view)
  const disabled = opening || (busy && state?.phase !== 'downloading')
  return <Tooltip label={failed ? retryLabel : copy.detail} side="top">
    <button type="button" className={showAlertDot ? `${css.indicator} ${css.indicatorAlert}` : css.indicator}
      aria-label={label} aria-disabled={disabled} onClick={() => { if (!disabled) onOpen() }}>
      <span className={css.icon} aria-hidden="true">
        {error ? <span className={css.errorDot} />
          : busy ? <IconLoadingOutlineRegular className={css.spinner} size={14} /> : <IconDownloadOutlineRegular size={14} />}
      </span>
      <span className={!error && state?.phase === 'downloading' ? css.progress : undefined}>{label}</span>
      {showAlertDot && <span className={css.alertDot} data-update-alert-dot="" aria-hidden="true" />}
    </button>
  </Tooltip>
}

type BadgeProps = PropsRuntime<'sidebar.toggle.badge'> & PropsLocale<'settings'>
  & Pick<InjectFace<SettingsRootInjected>, 'useDesktopUpdate' | 'useConnectionState'>

/**
 * @param props - Framework-bound carrier and connection state.
 * @returns A non-interactive brand-blue notification on the sidebar expand button.
 */
export function DesktopUpdateBadge({ useDesktopUpdate, useConnectionState, t }: BadgeProps) {
  const view = useDesktopUpdate(value => value)
  const { presentation: state, failed } = view
  const connection = useConnectionState(value => value)
  if (((connection === 'disconnected' || connection === 'connecting') && state?.phase !== 'installing')
    || (!failed && (state === undefined || (state.phase === 'idle' && state.configurationError === undefined)))) return null
  const retryLabel = t('desktop.update.retry')
  const copy = state === undefined ? { label: retryLabel, detail: retryLabel } : updateCopy(state, t)
  const label = failed ? retryLabel : copy.label
  const showAlert = hasUpdateAlertDot(view)
  return <Tooltip label={failed ? label : copy.detail} side="right">
    <span
      role="img"
      aria-label={label}
      data-update-badge-alert={showAlert ? 'true' : undefined}
      className={showAlert ? `${css.badge} ${css.badgeAlert}` : css.badge}
    />
  </Tooltip>
}
