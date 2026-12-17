/** Pure formatting helpers resolving live model catalog aliases alongside real provider/model IDs. */

/** Minimal catalog group fields needed to index display names. */
export interface CatalogGroupLike {
  readonly id: string
  readonly name: string
  readonly models: readonly { readonly id: string; readonly name: string }[]
}

/** Display metadata for one provider/model route. */
export interface ModelLabelEntry {
  readonly providerName: string
  readonly modelName: string
}

/** Lookup table mapping `"${provider}/${model}"` to its live catalog labels. */
export type ModelLabelMap = Readonly<Record<string, ModelLabelEntry | undefined>>

/** Empty label map shared as the default when no catalog has loaded. */
export const EMPTY_MODEL_LABELS: ModelLabelMap = {}

/**
 * Build the lookup key for one provider/model route.
 * @param provider - Provider route ID.
 * @param model - Wire model ID.
 * @returns Composite `"provider/model"` key.
 */
export function modelLabelKey(provider: string, model: string): string {
  return `${provider}/${model}`
}

/**
 * Index live catalog groups into a flat lookup table by `"provider/model"`.
 * @param groups - Provider groups from `models.catalog()`.
 * @returns Flat read-only lookup map.
 */
export function buildModelLabelMap(groups: readonly CatalogGroupLike[]): ModelLabelMap {
  const map: Record<string, ModelLabelEntry> = {}
  for (const group of groups) {
    for (const model of group.models) {
      map[modelLabelKey(group.id, model.id)] = {
        providerName: group.name,
        modelName: model.name,
      }
    }
  }
  return map
}

/**
 * Resolve a model's distinct display alias, or `undefined` when absent or identical to its wire ID.
 * @param labels - Live catalog label map.
 * @param provider - Provider route ID.
 * @param model - Wire model ID.
 * @returns Trimmed distinct alias, or `undefined`.
 */
export function resolveModelAlias(
  labels: ModelLabelMap | undefined,
  provider: string,
  model: string,
): string | undefined {
  if (labels === undefined) return undefined
  const entry = labels[modelLabelKey(provider, model)]
  if (entry === undefined) return undefined
  const trimmed = entry.modelName.trim()
  return trimmed.length > 0 && trimmed !== model ? trimmed : undefined
}

/**
 * Format a provider/model pair as inline dual text (`"Alias (provider/model)"`) when a distinct alias exists.
 * @param labels - Live catalog label map.
 * @param provider - Provider route ID.
 * @param model - Wire model ID.
 * @param separator - Separator between provider and model ID (defaults to `' / '`).
 * @returns Formatted dual label, or plain `"provider<sep>model"` when no distinct alias exists.
 */
export function formatDualModelInline(
  labels: ModelLabelMap | undefined,
  provider: string,
  model: string,
  separator: ' / ' | '/' = ' / ',
): string {
  const real = `${provider}${separator}${model}`
  const alias = resolveModelAlias(labels, provider, model)
  return alias === undefined ? real : `${alias} (${real})`
}

/**
 * Format a composite `"provider/model"` facet key using its first `/` boundary.
 * @param labels - Live catalog label map.
 * @param key - Composite key (for example `"openrouter/anthropic/claude-sonnet-4"`).
 * @returns Dual-formatted inline string, or the original key when unsplit or unaliased.
 */
export function formatDualModelKeyInline(
  labels: ModelLabelMap | undefined,
  key: string,
): string {
  const slash = key.indexOf('/')
  if (slash <= 0 || slash === key.length - 1) return key
  const provider = key.slice(0, slash)
  const model = key.slice(slash + 1)
  return formatDualModelInline(labels, provider, model, '/')
}
