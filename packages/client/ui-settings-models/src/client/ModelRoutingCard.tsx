/**
 * Models page footer card for Plan Mode dedicated routing, circuit-breaker failover chain,
 * cooldown management, and 7d/30d cross-session model usage summary.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { en } from './locales.ts'
import css from './ModelRoutingCard.module.css'

interface ClientModelRouteRef {
  readonly provider: string
  readonly model: string
}

interface ClientRoutingSettings {
  readonly failoverEnabled: boolean
  readonly failoverChain: ClientModelRouteRef[]
  readonly triggerCodes: string[]
  readonly cooldownMs: number
  readonly planModeRoute?: ClientModelRouteRef
  readonly autoRestoreAfterPlan: boolean
}

interface ClientUsageRow {
  readonly provider: string
  readonly model: string
  readonly requests: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens?: number
  readonly totalInputTokens?: number
  readonly totalTokens?: number
  readonly cacheHitRate?: number | null
  readonly failovers: number
}

interface ClientUsageSummary {
  readonly days: number
  readonly rows: ClientUsageRow[]
}

interface RoutingPayload {
  readonly config?: ClientRoutingSettings
  readonly activeCooldowns?: { readonly provider: string; readonly model: string }[]
  readonly usage7d?: ClientUsageSummary
  readonly usage30d?: ClientUsageSummary
}

interface CatalogOption {
  readonly key: string
  readonly provider: string
  readonly model: string
  readonly modelName: string
  readonly label: string
}

/** Injected face for {@link ModelRoutingCard}. */
export interface ModelRoutingCardInjected {
  /** Load live configured provider/model options from the Host. */
  fetchCatalog: () => Promise<
    | { readonly ok: true; readonly value: { readonly groups: readonly ModelProviderGroup[] } }
    | { readonly ok: false }
  >
  /** Optional invalidation subscription refreshing catalog labels when model settings change. */
  subscribeCatalogInvalidation?: (listener: () => void) => () => void
  /** Optional callback closing Settings and opening the full-width daily Token Usage panel. */
  onOpenUsage?: () => void
  /** Localized Models settings dictionary lookup. */
  t: (key: keyof typeof en, params?: Record<string, string>) => string
}

/** Full component props for {@link ModelRoutingCard}. */
export type ModelRoutingCardProps =
  PropsRuntime<'settings.models.footer'>
  & InjectFace<ModelRoutingCardInjected>

function apiUrl(path: string): string {
  return new URL(path, typeof document === 'undefined' ? 'http://localhost/' : document.baseURI).toString()
}

function encodeRoute(route: ClientModelRouteRef | undefined): string {
  return route === undefined ? '' : JSON.stringify([route.provider, route.model])
}

function decodeRoute(key: string): ClientModelRouteRef | undefined {
  if (key.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(key)
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { provider: parsed[0], model: parsed[1] }
    }
  } catch (error: unknown) {
    // Unparseable select option falls back to unset.
    void error
  }
  return undefined
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(value)
}

function rowTotalInputTokens(row: ClientUsageRow): number {
  return row.totalInputTokens ?? (row.inputTokens + row.cacheReadTokens + (row.cacheWriteTokens ?? 0))
}

function rowTotalTokens(row: ClientUsageRow): number {
  return row.totalTokens ?? (rowTotalInputTokens(row) + row.outputTokens)
}

function formatCacheHitPercent(row: ClientUsageRow): string | null {
  const totalInput = rowTotalInputTokens(row)
  const ratio = row.cacheHitRate !== undefined
    ? row.cacheHitRate
    : (totalInput > 0 ? Math.min(1, row.cacheReadTokens / totalInput) : null)
  if (ratio === null || !Number.isFinite(ratio)) return null
  return `${String(Math.round(Math.max(0, Math.min(1, ratio)) * 100))}%`
}

function buildCatalogOptions(groups: readonly ModelProviderGroup[]): CatalogOption[] {
  const options: CatalogOption[] = []
  for (const group of groups) {
    for (const model of group.models) {
      options.push({
        key: encodeRoute({ provider: group.id, model: model.id }),
        provider: group.id,
        model: model.id,
        modelName: model.name,
        label: `${group.name} / ${model.name}`,
      })
    }
  }
  return options
}

/**
 * Render the Models settings footer card for Plan Mode routing, failover chain, and usage summary.
 * @param props - composed slot props.
 * @returns the routing card, or `null` when the host does not expose `/api/models.routing`.
 */
export function ModelRoutingCard({ fetchCatalog, subscribeCatalogInvalidation, onOpenUsage, t }: ModelRoutingCardProps) {
  const [unavailable, setUnavailable] = useState(false)
  const [config, setConfig] = useState<ClientRoutingSettings | null>(null)
  const [cooldownCount, setCooldownCount] = useState(0)
  const [usage7d, setUsage7d] = useState<ClientUsageSummary | null>(null)
  const [usage30d, setUsage30d] = useState<ClientUsageSummary | null>(null)
  const [usageWindow, setUsageWindow] = useState<7 | 30>(7)
  const [catalog, setCatalog] = useState<readonly CatalogOption[]>([])
  const [pendingAddKey, setPendingAddKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const catalogSeqRef = useRef(0)

  const refreshCatalog = useCallback(async () => {
    const seq = ++catalogSeqRef.current
    try {
      const catalogRes = await fetchCatalog()
      if (seq === catalogSeqRef.current && catalogRes.ok) {
        setCatalog(buildCatalogOptions(catalogRes.value.groups))
      }
    } catch (err: unknown) {
      // Failed catalog refresh preserves the last loaded labels.
      void err
    }
  }, [fetchCatalog])

  const loadAll = useCallback(async () => {
    if (typeof fetch !== 'function') {
      setUnavailable(true)
      return
    }
    const seq = ++catalogSeqRef.current
    try {
      const [routingRes, catalogRes] = await Promise.all([
        fetch(apiUrl('api/models.routing'), { method: 'GET', credentials: 'same-origin' }),
        fetchCatalog().catch(() => ({ ok: false as const })),
      ])
      if (routingRes.status === 404) {
        setUnavailable(true)
        return
      }
      if (routingRes.ok) {
        const data = (await routingRes.json()) as RoutingPayload
        if (data.config !== undefined) setConfig(data.config)
        setCooldownCount(Array.isArray(data.activeCooldowns) ? data.activeCooldowns.length : 0)
        setUsage7d(data.usage7d ?? null)
        setUsage30d(data.usage30d ?? null)
        setUnavailable(false)
      }
      if (seq === catalogSeqRef.current && catalogRes.ok) {
        setCatalog(buildCatalogOptions(catalogRes.value.groups))
      }
    } catch (err: unknown) {
      // Unreachable routing endpoint hides the optional card cleanly.
      void err
      setUnavailable(true)
    }
  }, [fetchCatalog])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    if (subscribeCatalogInvalidation === undefined) return
    return subscribeCatalogInvalidation(() => {
      void refreshCatalog()
    })
  }, [refreshCatalog, subscribeCatalogInvalidation])

  if (unavailable || config === null) return null

  const labelOf = (route: ClientModelRouteRef): string => {
    const found = catalog.find(item => item.provider === route.provider && item.model === route.model)
    return found?.label ?? `${route.provider} / ${route.model}`
  }

  const aliasOf = (provider: string, model: string): string | undefined => {
    const found = catalog.find(item => item.provider === provider && item.model === model)
    const trimmed = found?.modelName.trim()
    return trimmed !== undefined && trimmed.length > 0 && trimmed !== model ? trimmed : undefined
  }

  const titleOf = (route: ClientModelRouteRef): string => {
    const label = labelOf(route)
    const alias = aliasOf(route.provider, route.model)
    return alias === undefined ? label : `${label} (${route.provider} / ${route.model})`
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    setSavedNotice(false)
    try {
      const res = await fetch(apiUrl('api/models.routing'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(config),
      })
      if (!res.ok) {
        setError(t('routing.saveError'))
        return
      }
      const data = (await res.json()) as RoutingPayload
      if (data.config !== undefined) setConfig(data.config)
      setCooldownCount(Array.isArray(data.activeCooldowns) ? data.activeCooldowns.length : 0)
      setSavedNotice(true)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('routing.saveError'))
    } finally {
      setSaving(false)
    }
  }

  const handleResetCooldown = async (): Promise<void> => {
    await fetch(apiUrl('api/models.routing/resetCooldown'), {
      method: 'POST',
      credentials: 'same-origin',
    })
    setCooldownCount(0)
  }

  const addFallback = (): void => {
    const parsed = decodeRoute(pendingAddKey)
    if (parsed === undefined) return
    if (config.failoverChain.some(item => item.provider === parsed.provider && item.model === parsed.model)) {
      setPendingAddKey('')
      return
    }
    setConfig({ ...config, failoverChain: [...config.failoverChain, parsed] })
    setPendingAddKey('')
    setSavedNotice(false)
  }

  const moveFallback = (index: number, delta: -1 | 1): void => {
    const target = index + delta
    if (target < 0 || target >= config.failoverChain.length) return
    const next = [...config.failoverChain]
    const current = next[index]
    const swap = next[target]
    if (current === undefined || swap === undefined) return
    next[index] = swap
    next[target] = current
    setConfig({ ...config, failoverChain: next })
    setSavedNotice(false)
  }

  const removeFallback = (index: number): void => {
    setConfig({
      ...config,
      failoverChain: config.failoverChain.filter((_, i) => i !== index),
    })
    setSavedNotice(false)
  }

  const activeUsage = usageWindow === 7 ? usage7d : usage30d
  const usageRows = activeUsage?.rows ?? []

  return (
    <section className={css.card} data-model-routing-card="">
      <div className={css.header}>
        <h3 className={css.title}>{t('routing.title')}</h3>
        <p className={css.description}>{t('routing.description')}</p>
      </div>

      <div className={css.section}>
        <div className={css.row}>
          <div className={css.labelGroup}>
            <span className={css.label}>{t('routing.planModel.label')}</span>
            <p className={css.hint}>{t('routing.planModel.hint')}</p>
          </div>
          <select
            className={css.selectInput}
            aria-label={t('routing.planModel.label')}
            title={config.planModeRoute === undefined ? undefined : titleOf(config.planModeRoute)}
            value={encodeRoute(config.planModeRoute)}
            onChange={(event) => {
              const planModeRoute = decodeRoute(event.target.value)
              const { planModeRoute: _removed, ...rest } = config
              void _removed
              setConfig(planModeRoute === undefined ? rest : { ...rest, planModeRoute })
              setSavedNotice(false)
            }}
          >
            <option value="">{t('auxiliary.followSession')}</option>
            {catalog.map(option => (
              <option key={option.key} value={option.key}>{option.label}</option>
            ))}
          </select>
        </div>

        <label className={css.checkboxRow}>
          <input
            type="checkbox"
            checked={config.autoRestoreAfterPlan}
            onChange={(event) => {
              setConfig({ ...config, autoRestoreAfterPlan: event.target.checked })
              setSavedNotice(false)
            }}
          />
          <span>{t('routing.planAutoRestore')}</span>
        </label>
      </div>

      <div className={css.section}>
        <label className={css.checkboxRow}>
          <input
            type="checkbox"
            checked={config.failoverEnabled}
            onChange={(event) => {
              setConfig({ ...config, failoverEnabled: event.target.checked })
              setSavedNotice(false)
            }}
          />
          <span className={css.label}>{t('routing.failover.enable')}</span>
        </label>
        <p className={css.hint}>{t('routing.failover.hint')}</p>

        <div className={css.label}>{t('routing.failover.chainLabel')}</div>
        {config.failoverChain.length === 0 ? (
          <p className={css.empty}>{t('routing.failover.empty')}</p>
        ) : (
          <div className={css.chainList}>
            {config.failoverChain.map((route, index) => (
              <div key={`${route.provider}:${route.model}`} className={css.chainItem}>
                <span className={css.chainName} title={titleOf(route)}>{`${String(index + 1)}. ${labelOf(route)}`}</span>
                <div className={css.chainControls}>
                  <button
                    type="button"
                    className={css.btn}
                    disabled={index === 0}
                    onClick={() => { moveFallback(index, -1) }}
                  >
                    {t('routing.failover.moveUp')}
                  </button>
                  <button
                    type="button"
                    className={css.btn}
                    disabled={index === config.failoverChain.length - 1}
                    onClick={() => { moveFallback(index, 1) }}
                  >
                    {t('routing.failover.moveDown')}
                  </button>
                  <button
                    type="button"
                    className={css.btn}
                    onClick={() => { removeFallback(index) }}
                  >
                    {t('routing.failover.remove')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className={css.addRow}>
          <select
            className={css.selectInput}
            aria-label={t('routing.failover.addPlaceholder')}
            value={pendingAddKey}
            onChange={(event) => { setPendingAddKey(event.target.value) }}
          >
            <option value="">{t('routing.failover.addPlaceholder')}</option>
            {catalog.map(option => (
              <option key={option.key} value={option.key}>{option.label}</option>
            ))}
          </select>
          <button
            type="button"
            className={css.btn}
            disabled={pendingAddKey.length === 0}
            onClick={addFallback}
          >
            {t('routing.failover.add')}
          </button>
        </div>

        <div className={css.row}>
          <span className={css.hint}>{t('routing.failover.cooldownLabel')}</span>
          <input
            type="number"
            min={5}
            max={3600}
            className={css.numberInput}
            aria-label={t('routing.failover.cooldownLabel')}
            value={Math.round(config.cooldownMs / 1000)}
            onChange={(event) => {
              const seconds = Number(event.target.value)
              if (Number.isFinite(seconds)) {
                setConfig({ ...config, cooldownMs: Math.max(5, Math.min(3600, Math.round(seconds))) * 1000 })
                setSavedNotice(false)
              }
            }}
          />
        </div>

        <div className={css.footerBar}>
          <div className={css.addRow}>
            {cooldownCount > 0 && (
              <>
                <span className={css.statusBadge}>
                  {t('routing.failover.activeCooldowns', { count: String(cooldownCount) })}
                </span>
                <button type="button" className={css.btn} onClick={() => { void handleResetCooldown() }}>
                  {t('routing.failover.resetCooldown')}
                </button>
              </>
            )}
            {savedNotice && <span className={css.savedNote}>{t('routing.saved')}</span>}
          </div>
          <button
            type="button"
            className={css.primaryBtn}
            disabled={saving}
            onClick={() => { void handleSave() }}
          >
            {saving ? t('routing.saving') : t('routing.save')}
          </button>
        </div>
        {error !== null && <p className={css.error} role="alert">{error}</p>}
      </div>

      <div className={css.section}>
        <div className={css.usageHeader}>
          <span className={css.label}>{t('routing.usage.title')}</span>
          <div className={css.usageHeaderActions}>
            <div className={css.windowTabs}>
              <button
                type="button"
                className={usageWindow === 7 ? `${css.windowTab} ${css.windowTabActive}` : css.windowTab}
                onClick={() => { setUsageWindow(7) }}
              >
                {t('routing.usage.days7')}
              </button>
              <button
                type="button"
                className={usageWindow === 30 ? `${css.windowTab} ${css.windowTabActive}` : css.windowTab}
                onClick={() => { setUsageWindow(30) }}
              >
                {t('routing.usage.days30')}
              </button>
            </div>
            {onOpenUsage !== undefined && (
              <button
                type="button"
                className={css.windowTab}
                data-model-routing-open-usage=""
                onClick={onOpenUsage}
              >
                {t('routing.usage.openDashboard')}
              </button>
            )}
          </div>
        </div>

        {usageRows.length === 0 ? (
          <p className={css.empty}>{t('routing.usage.empty')}</p>
        ) : (
          <div className={css.tableWrap}>
            <table className={css.table}>
              <thead>
                <tr>
                  <th>{t('routing.usage.model')}</th>
                  <th className={css.numCell}>{t('routing.usage.requests')}</th>
                  <th className={css.numCell}>{t('routing.usage.total')}</th>
                  <th className={css.numCell}>{t('routing.usage.tokens')}</th>
                  <th className={css.numCell}>{t('routing.usage.cache')}</th>
                  <th className={css.numCell}>{t('routing.usage.failovers')}</th>
                </tr>
              </thead>
              <tbody>
                {usageRows.map((row) => {
                  const hitPct = formatCacheHitPercent(row)
                  const alias = aliasOf(row.provider, row.model)
                  const realRoute = `${row.provider} / ${row.model}`
                  return (
                    <tr key={`${row.provider}:${row.model}`}>
                      <td title={alias === undefined ? realRoute : undefined}>
                        {alias !== undefined ? (
                          <div className={css.modelCellDual} title={`${alias} (${realRoute})`}>
                            <span className={css.modelAlias}>{alias}</span>
                            <span className={css.modelRealId}>{realRoute}</span>
                          </div>
                        ) : (
                          realRoute
                        )}
                      </td>
                      <td className={css.numCell}>{row.requests}</td>
                      <td className={css.numCell}>{formatCompactTokens(rowTotalTokens(row))}</td>
                      <td className={css.numCell}>
                        {`${formatCompactTokens(row.inputTokens)} / ${formatCompactTokens(row.outputTokens)}`}
                      </td>
                      <td className={css.numCell}>
                        <span>{formatCompactTokens(row.cacheReadTokens)}</span>
                        {hitPct !== null && <span className={css.subNum}>{` (${hitPct})`}</span>}
                      </td>
                      <td className={css.numCell}>{row.failovers}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  )
}
