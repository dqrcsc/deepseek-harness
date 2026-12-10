/**
 * Host-owned user preference for lightweight auxiliary model routing across
 * session title generation, background memory extraction, and post-turn input suggestions.
 *
 * @module @deepseek-ai/dsh-agent-default-model/auxiliary
 */
import type {} from '@deepseek-ai/dsh-settings'
import type { Volatile } from '@deepseek-ai/cordis'
import { Context, Service } from '@deepseek-ai/cordis'
import type { AuxiliaryModelPurpose, AuxiliaryModelResolver, AuxiliaryModelRoute } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

/** Schema validating one optional `{ provider, model }` route pair. */
const AuxiliaryRouteSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
})

/** Optional live settings for background auxiliary tasks; omission falls back to each session's route. */
export interface AuxiliaryConfig {
  /** Shared lightweight model route used by all auxiliary tasks unless overridden per purpose. */
  defaultRoute: Volatile<AuxiliaryModelRoute | undefined>
  /** Optional override for session title generation. */
  titleRoute: Volatile<AuxiliaryModelRoute | undefined>
  /** Optional override for background cross-project memory extraction. */
  memoryExtractionRoute: Volatile<AuxiliaryModelRoute | undefined>
  /** Optional override for post-turn predictive ghost input suggestions. */
  inputSuggestionRoute: Volatile<AuxiliaryModelRoute | undefined>
}

function normalizeRoute(route: AuxiliaryModelRoute | undefined): AuxiliaryModelRoute | undefined {
  if (route === undefined) return undefined
  const provider = route.provider.trim()
  const model = route.model.trim()
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Resolves user-configured lightweight routes for background auxiliary tasks.
 * Invalid or removed providers automatically fall back to the caller's session route.
 */
export class AuxiliaryModelSelectionConfig extends Service implements AuxiliaryModelResolver {
  static Config = z.object({
    defaultRoute: (AuxiliaryRouteSchema as z<AuxiliaryModelRoute | undefined>).default(undefined).volatile(),
    titleRoute: (AuxiliaryRouteSchema as z<AuxiliaryModelRoute | undefined>).default(undefined).volatile(),
    memoryExtractionRoute: (AuxiliaryRouteSchema as z<AuxiliaryModelRoute | undefined>).default(undefined).volatile(),
    inputSuggestionRoute: (AuxiliaryRouteSchema as z<AuxiliaryModelRoute | undefined>).default(undefined).volatile(),
  })

  /**
   * @param ctx - Host context registering `ctx.auxiliaryModel`.
   * @param config - live volatile preference fields persisted via `ctx.settings`.
   */
  constructor(ctx: Context, private readonly config: AuxiliaryConfig) {
    super(ctx, 'auxiliaryModel')
  }

  /**
   * Resolve the preferred route for one auxiliary purpose, falling back when unset or unavailable.
   * @param purpose - auxiliary task kind (`title`, `memoryExtraction`, or `inputSuggestion`).
   * @param fallback - caller's session or default route fallback.
   * @returns detached validated route, or `fallback` when none is configured or available.
   */
  resolveRoute(purpose: AuxiliaryModelPurpose, fallback?: AuxiliaryModelRoute): AuxiliaryModelRoute | undefined {
    const specific = purpose === 'title'
      ? this.config.titleRoute.get()
      : purpose === 'memoryExtraction'
        ? this.config.memoryExtractionRoute.get()
        : this.config.inputSuggestionRoute.get()
    const candidate = normalizeRoute(specific) ?? normalizeRoute(this.config.defaultRoute.get())
    if (candidate === undefined) {
      return fallback === undefined ? undefined : { provider: fallback.provider, model: fallback.model }
    }
    const llm = this.ctx.get('llm')
    if (llm !== undefined) {
      const available = llm.listProviders().some(provider => provider.id === candidate.provider)
      if (!available) {
        return fallback === undefined ? undefined : { provider: fallback.provider, model: fallback.model }
      }
    }
    return candidate
  }
}

export const name = 'auxiliary-model-selection'
export default AuxiliaryModelSelectionConfig
