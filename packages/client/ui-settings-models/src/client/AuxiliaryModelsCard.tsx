/**
 * Models page footer card configuring the shared lightweight model slot
 * for background auxiliary tasks (session titles, memory extraction, and
 * post-turn input suggestions) with optional per-task overrides.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconChevronDownOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { en } from './locales.ts'
import css from './AuxiliaryModelsCard.module.css'

/** Host settings namespace backing auxiliary model routing. */
export const AUXILIARY_MODELS_NS = 'auxiliary-model-selection'

/** Exact provider and model pair stored in the auxiliary settings section. */
export interface AuxiliaryRouteValue {
  readonly provider: string
  readonly model: string
}

/** Settings fields persisted under `auxiliary-model-selection`. */
export interface AuxiliaryModelSettingsValue {
  readonly defaultRoute?: AuxiliaryRouteValue
  readonly titleRoute?: AuxiliaryRouteValue
  readonly memoryExtractionRoute?: AuxiliaryRouteValue
  readonly inputSuggestionRoute?: AuxiliaryRouteValue
}

/** One flattened catalog option displayed in auxiliary route menus. */
export interface AuxiliaryCatalogOption {
  readonly key: string
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly modelName: string
}

/** Reactive state backing {@link AuxiliaryModelsCard}. */
export interface AuxiliaryModelsState {
  readonly settings: AuxiliaryModelSettingsValue
  readonly writable: boolean
  readonly ready: boolean
  readonly options: readonly AuxiliaryCatalogOption[]
  readonly saving: boolean
  readonly error: boolean
}

/** Injected face for {@link AuxiliaryModelsCard}. */
export interface AuxiliaryModelsCardInjected {
  hooks: {
    auxiliary: SnapshotStore<AuxiliaryModelsState>
  }
  loadCatalog: () => void
  setField: (field: keyof AuxiliaryModelSettingsValue, route: AuxiliaryRouteValue | undefined) => void
  t: (key: keyof typeof en) => string
}

function routeKey(route: AuxiliaryRouteValue | undefined): string {
  return route === undefined ? '' : JSON.stringify([route.provider, route.model])
}

function flattenCatalog(groups: readonly ModelProviderGroup[]): AuxiliaryCatalogOption[] {
  const options: AuxiliaryCatalogOption[] = []
  for (const group of groups) {
    for (const model of group.models) {
      options.push({
        key: routeKey({ provider: group.id, model: model.id }),
        provider: group.id,
        providerName: group.name,
        model: model.id,
        modelName: model.name,
      })
    }
  }
  return options
}

/**
 * Controller bridging `auxiliary-model-selection` ConfigForm and `models.catalog()`.
 */
export class AuxiliaryModelsController {
  readonly store: SnapshotStore<AuxiliaryModelsState>
  private options: readonly AuxiliaryCatalogOption[] = []
  private catalogRequested = false
  private catalogGeneration = 0
  private saving = false
  private error = false
  private disposed = false
  private readonly unsubscribeForm: () => void

  constructor(
    private readonly form: ConfigForm<AuxiliaryModelSettingsValue>,
    private readonly fetchCatalog: () => Promise<
      | { readonly ok: true; readonly value: { readonly groups: readonly ModelProviderGroup[] } }
      | { readonly ok: false }
    >,
  ) {
    this.store = createSnapshotStore(this.snapshot())
    this.unsubscribeForm = form.subscribe(() => { this.publish() })
  }

  /** Refresh live catalog choices from the Host. */
  loadCatalog(): void {
    if (this.disposed) return
    this.catalogRequested = true
    const generation = ++this.catalogGeneration
    void this.fetchCatalog().then((response) => {
      if (this.disposed || generation !== this.catalogGeneration) return
      if (response.ok) {
        this.options = flattenCatalog(response.value.groups)
        this.publish()
      }
    }).catch(() => { /* catalog retry happens on next invalidation */ })
  }

  /** Reload catalog choices only after the card has opened at least once. */
  refreshIfLoaded(): void {
    if (!this.catalogRequested) return
    this.loadCatalog()
  }

  /**
   * Persist one auxiliary route field through the shared ConfigForm.
   * @param field - settings field to update.
   * @param route - selected `{ provider, model }` route, or `undefined` to clear/inherit.
   */
  setField(field: keyof AuxiliaryModelSettingsValue, route: AuxiliaryRouteValue | undefined): void {
    const current = this.form.getSnapshot()
    if (this.disposed || current.status !== 'ready' || !current.writable || this.saving) return
    this.saving = true
    this.error = false
    this.publish()
    void this.form.set(field, route)
      .then((outcome) => {
        if (this.disposed) return
        this.error = !outcome
      })
      .catch(() => {
        if (!this.disposed) this.error = true
      })
      .finally(() => {
        if (this.disposed) return
        this.saving = false
        this.publish()
      })
  }

  /** Release form subscription and ignore in-flight catalog replies. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeForm()
  }

  private snapshot(): AuxiliaryModelsState {
    const formState = this.form.getSnapshot()
    return {
      settings: formState.value ?? {},
      writable: formState.writable,
      ready: formState.status === 'ready',
      options: this.options,
      saving: this.saving,
      error: this.error,
    }
  }

  private publish(): void {
    this.store.set(this.snapshot())
  }
}

function RouteSelector({
  label,
  hint,
  inheritLabel,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string
  hint: string
  inheritLabel: string
  value: AuxiliaryRouteValue | undefined
  options: readonly AuxiliaryCatalogOption[]
  disabled: boolean
  onChange: (next: AuxiliaryRouteValue | undefined) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const selectedKey = routeKey(value)
  const selectedOption = options.find(opt => opt.key === selectedKey)
  const displayLabel = value === undefined
    ? inheritLabel
    : selectedOption === undefined
      ? `${value.provider} / ${value.model}`
      : `${selectedOption.providerName} · ${selectedOption.modelName}`
  const displayTitle = value === undefined
    ? inheritLabel
    : selectedOption !== undefined && selectedOption.modelName !== selectedOption.model
      ? `${displayLabel} (${selectedOption.model})`
      : displayLabel

  const items = useMemo<MenuEntry[]>(() => {
    const list: MenuEntry[] = [{ id: '', label: inheritLabel }]
    let currentProvider: string | undefined
    for (const option of options) {
      if (option.provider !== currentProvider) {
        currentProvider = option.provider
        list.push({ type: 'label', id: `group:${option.provider}`, text: option.providerName })
      }
      list.push({ id: option.key, label: option.modelName })
    }
    return list
  }, [inheritLabel, options])

  const closeMenu = useCallback((): void => { setOpen(false) }, [])
  const handleSelect = useCallback((key: string): void => {
    setOpen(false)
    if (key === '') {
      onChange(undefined)
      return
    }
    const matched = options.find(opt => opt.key === key)
    if (matched !== undefined) onChange({ provider: matched.provider, model: matched.model })
  }, [onChange, options])

  return (
    <div className={css.row}>
      <div className={css.labelGroup}>
        <label className={css.label} htmlFor={id}>{label}</label>
        <p className={css.hint}>{hint}</p>
      </div>
      <Menu
        portal
        align="end"
        autoFocus
        minWidthFromAnchor
        open={open}
        onClose={closeMenu}
        items={items}
        selectedId={selectedKey}
        onSelect={handleSelect}
        anchor={(
          <button
            type="button"
            id={id}
            className={css.select}
            title={displayTitle}
            disabled={disabled}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => { setOpen(prev => !prev) }}
          >
            <span className={css.selectValue}>{displayLabel}</span>
            <IconChevronDownOutlineRegular size={12} />
          </button>
        )}
      />
    </div>
  )
}

/**
 * Render the Models page footer card for shared and per-purpose auxiliary model routing.
 * @param props - slot runtime props and injected controller face.
 * @returns the auxiliary model selection card, or null while unavailable.
 */
export function AuxiliaryModelsCard({
  useAuxiliary, loadCatalog, setField, t,
}: PropsRuntime<'settings.models.footer'> & InjectFace<AuxiliaryModelsCardInjected>) {
  const state = useAuxiliary(s => s)
  const hasOverrides = state.settings.titleRoute !== undefined
    || state.settings.memoryExtractionRoute !== undefined
    || state.settings.inputSuggestionRoute !== undefined
  const [expanded, setExpanded] = useState(hasOverrides)

  useEffect(() => {
    loadCatalog()
  }, [loadCatalog])

  const handleDefaultChange = useCallback((route: AuxiliaryRouteValue | undefined) => {
    setField('defaultRoute', route)
  }, [setField])
  const handleTitleChange = useCallback((route: AuxiliaryRouteValue | undefined) => {
    setField('titleRoute', route)
  }, [setField])
  const handleMemoryChange = useCallback((route: AuxiliaryRouteValue | undefined) => {
    setField('memoryExtractionRoute', route)
  }, [setField])
  const handleSuggestionChange = useCallback((route: AuxiliaryRouteValue | undefined) => {
    setField('inputSuggestionRoute', route)
  }, [setField])

  if (!state.ready) return null
  const disabled = !state.writable || state.saving

  return (
    <section className={css.card} aria-label={t('auxiliary.title')}>
      <div className={css.header}>
        <h3 className={css.title}>{t('auxiliary.title')}</h3>
        <p className={css.description}>{t('auxiliary.description')}</p>
      </div>

      <RouteSelector
        label={t('auxiliary.default.label')}
        hint={t('auxiliary.default.hint')}
        inheritLabel={t('auxiliary.followSession')}
        value={state.settings.defaultRoute}
        options={state.options}
        disabled={disabled}
        onChange={handleDefaultChange}
      />

      <button
        type="button"
        className={css.advancedToggle}
        aria-expanded={expanded}
        onClick={() => { setExpanded(prev => !prev) }}
      >
        <span>{expanded ? t('auxiliary.overrides.hide') : t('auxiliary.overrides.show')}</span>
      </button>

      {expanded && (
        <div className={css.overrides}>
          <RouteSelector
            label={t('auxiliary.titleTask.label')}
            hint={t('auxiliary.titleTask.hint')}
            inheritLabel={t('auxiliary.followDefault')}
            value={state.settings.titleRoute}
            options={state.options}
            disabled={disabled}
            onChange={handleTitleChange}
          />
          <RouteSelector
            label={t('auxiliary.memoryTask.label')}
            hint={t('auxiliary.memoryTask.hint')}
            inheritLabel={t('auxiliary.followDefault')}
            value={state.settings.memoryExtractionRoute}
            options={state.options}
            disabled={disabled}
            onChange={handleMemoryChange}
          />
          <RouteSelector
            label={t('auxiliary.suggestionTask.label')}
            hint={t('auxiliary.suggestionTask.hint')}
            inheritLabel={t('auxiliary.followDefault')}
            value={state.settings.inputSuggestionRoute}
            options={state.options}
            disabled={disabled}
            onChange={handleSuggestionChange}
          />
        </div>
      )}

      {state.error && <p className={css.error} role="alert">{t('auxiliary.saveError')}</p>}
    </section>
  )
}
