/**
 * Unified Security & Trust Overview card: aggregates default sandbox boundaries,
 * remembered approval prefix rules (with revoke/clear controls), and outbound network summary.
 */

import { useCallback, useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './SecurityOverviewCard.module.css'

interface ClientApprovalRule {
  readonly id: string
  readonly scope: 'session' | 'workspace'
  readonly sessionId?: string
  readonly workspaceRoot?: string
  readonly toolName: string
  readonly matchKind: 'command-prefix' | 'tool-exact'
  readonly pattern: string
  readonly maxSandboxMode?: string
  readonly createdAt: number
  readonly hitCount: number
}

interface SecurityOverviewPayload {
  readonly sandbox?: {
    readonly available: boolean
    readonly defaultMode?: string
    readonly workspaceRoot?: string
    readonly additionalWritableRoots?: string[]
  }
  readonly rules?: ClientApprovalRule[]
  readonly network?: {
    readonly available: boolean
    readonly mode?: string
    readonly activeNodeName?: string
    readonly subscriptionCount: number
    readonly nodeCount: number
  }
}

function apiUrl(path: string): string {
  return new URL(path, typeof document === 'undefined' ? 'http://localhost/' : document.baseURI).toString()
}

/** Full props for {@link SecurityOverviewCard}. */
export type SecurityOverviewCardProps =
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<'settings.permission'>

/**
 * Render the aggregated security and trust overview in General Settings.
 * @param props - composed slot props.
 * @returns the overview card, or `null` when the host does not expose `/api/security.overview`.
 */
export function SecurityOverviewCard({ t }: SecurityOverviewCardProps) {
  const [data, setData] = useState<SecurityOverviewPayload | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (typeof fetch !== 'function') {
      setUnavailable(true)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(apiUrl('api/security.overview'), {
        method: 'GET',
        credentials: 'same-origin',
      })
      if (res.status === 404) {
        setUnavailable(true)
        return
      }
      if (!res.ok) {
        setError(t('security.loadError'))
        return
      }
      const payload = (await res.json()) as SecurityOverviewPayload
      setUnavailable(false)
      setData(payload)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('security.loadError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  const handleRevoke = async (id: string): Promise<void> => {
    setBusyId(id)
    try {
      await fetch(apiUrl('api/approval.rules/delete'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      await load()
    } finally {
      setBusyId(null)
    }
  }

  const handleClearAll = async (): Promise<void> => {
    setBusyId('*')
    try {
      await fetch(apiUrl('api/approval.rules/delete'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'all' }),
      })
      await load()
    } finally {
      setBusyId(null)
    }
  }

  if (unavailable) return null

  const rules: readonly ClientApprovalRule[] = Array.isArray(data?.rules) ? data.rules : []
  const extraRoots: readonly string[] = Array.isArray(data?.sandbox?.additionalWritableRoots)
    ? data.sandbox.additionalWritableRoots
    : []

  const formatSandboxMode = (mode: string | undefined): string => {
    switch (mode) {
      case 'read-only': return t('preset.readOnly')
      case 'workspace-write': return t('preset.workspaceWrite')
      case 'danger-full-access': return t('preset.fullAccess')
      default: return mode ?? t('unavailable')
    }
  }

  return (
    <div className={css.card} data-security-overview="">
      <div className={css.header}>
        <div className={css.headerText}>
          <div className={css.title}>{t('security.title')}</div>
          <div className={css.desc}>{t('security.description')}</div>
        </div>
        <div className={css.actions}>
          <button
            type="button"
            className={css.actionBtn}
            disabled={loading || busyId !== null}
            onClick={() => { void load() }}
          >
            {t('security.refresh')}
          </button>
          {rules.length > 0 && (
            <button
              type="button"
              className={css.actionBtn}
              disabled={loading || busyId !== null}
              onClick={() => { void handleClearAll() }}
            >
              {t('security.clearAll')}
            </button>
          )}
        </div>
      </div>

      {error !== null && <p className={css.error} role="alert">{error}</p>}

      {data !== null && (
        <>
          <div className={css.summaryGrid}>
            {data.sandbox?.available === true && (
              <div className={css.summaryBox}>
                <div className={css.summaryLabel}>{t('security.sandboxLabel')}</div>
                <div className={css.summaryValue}>{formatSandboxMode(data.sandbox.defaultMode)}</div>
                <div className={css.summaryMeta}>
                  {t('security.extraRoots')}: {extraRoots.length === 0 ? t('security.none') : extraRoots.join(', ')}
                </div>
              </div>
            )}
            {data.network?.available === true && (
              <div className={css.summaryBox}>
                <div className={css.summaryLabel}>{t('security.networkLabel')}</div>
                <div className={css.summaryValue}>
                  {t('security.networkSummary', {
                    mode: data.network.mode ?? t('unavailable'),
                    subs: String(data.network.subscriptionCount),
                    nodes: String(data.network.nodeCount),
                  })}
                </div>
                {typeof data.network.activeNodeName === 'string' && data.network.activeNodeName.length > 0 && (
                  <div className={css.summaryMeta}>
                    {t('security.networkActiveNode', { name: data.network.activeNodeName })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className={css.rulesSection}>
            <div className={css.summaryLabel}>{t('security.rulesLabel', { count: String(rules.length) })}</div>
            {rules.length === 0 ? (
              <p className={css.empty}>{t('security.rulesEmpty')}</p>
            ) : (
              <div className={css.rulesList}>
                {rules.map(rule => (
                  <div key={rule.id} className={css.ruleRow} data-approval-rule-id={rule.id}>
                    <div className={css.ruleMain}>
                      <div className={css.ruleHeading}>
                        <span className={css.patternCode}>{rule.pattern}</span>
                        <span className={css.badge}>
                          {rule.scope === 'workspace' ? t('security.scopeWorkspace') : t('security.scopeSession')}
                        </span>
                        <span className={css.badge}>{rule.toolName}</span>
                        {rule.maxSandboxMode !== undefined && (
                          <span className={css.badge}>{formatSandboxMode(rule.maxSandboxMode)}</span>
                        )}
                      </div>
                      <div className={css.ruleMeta}>
                        {t('security.hitCount', { count: String(rule.hitCount) })}
                        {rule.workspaceRoot !== undefined ? ` · ${rule.workspaceRoot}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={css.actionBtn}
                      disabled={busyId !== null}
                      onClick={() => { void handleRevoke(rule.id) }}
                    >
                      {t('security.revoke')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
