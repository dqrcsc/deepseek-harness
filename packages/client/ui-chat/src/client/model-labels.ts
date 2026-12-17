/** Lazy Host-generation model alias cache backing TurnUsagePanel route display. */
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Mapping from `"${provider}/${model}"` to its distinct display alias. */
export type ChatModelLabelMap = Readonly<Record<string, string | undefined>>

/** Shared empty alias map used before catalog resolution or on fallback. */
export const EMPTY_CHAT_MODEL_LABELS: ChatModelLabelMap = {}

interface CatalogLike {
  readonly groups: readonly {
    readonly id: string
    readonly models: readonly { readonly id: string; readonly name: string }[]
  }[]
}

/** Lazy catalog alias store shared by every TurnUsagePanel in this Client. */
export interface ChatModelLabelStore {
  /** Reactive map of distinct aliases keyed by `"provider/model"`. */
  readonly store: ObservableSnapshot<ChatModelLabelMap>
  /** Request an initial load once a detailed turn-usage control mounts. */
  readonly ensureLoaded: () => void
  /** Unsubscribe invalidation listeners and ignore late responses. */
  readonly dispose: () => void
}

/**
 * Format one billed turn route as `"Alias (provider/model)"` when a distinct alias is known.
 * @param route - Billed provider and wire model ID.
 * @param labels - Optional alias map keyed by `"provider/model"`.
 * @returns Dual-formatted label, or plain `"provider/model"`.
 */
export function formatTurnUsageRoute(
  route: { readonly provider: string; readonly model: string },
  labels?: ChatModelLabelMap,
): string {
  const real = `${route.provider}/${route.model}`
  const alias = labels?.[real]?.trim()
  return alias !== undefined && alias.length > 0 && alias !== route.model
    ? `${alias} (${real})`
    : real
}

function buildMap(catalog: CatalogLike): ChatModelLabelMap {
  const next: Record<string, string> = {}
  for (const group of catalog.groups) {
    for (const model of group.models) {
      const trimmed = model.name.trim()
      if (trimmed.length > 0 && trimmed !== model.id) {
        next[`${group.id}/${model.id}`] = trimmed
      }
    }
  }
  return next
}

/**
 * Create a lazy, invalidation-aware alias store over `ctx.remote.models.catalog()`.
 * Never fails chat rendering when `remote.models` is absent or catalog loading fails.
 * @param ctx - Client root context.
 * @returns Shared store handle with lazy load trigger and disposer.
 */
export function createChatModelLabelStore(ctx: Context): ChatModelLabelStore {
  const store = createSnapshotStore<ChatModelLabelMap>(EMPTY_CHAT_MODEL_LABELS)
  let requested = false
  let generation = 0
  let disposed = false

  interface ModelsRemoteLike {
    readonly catalog?: () => Promise<
      | { readonly ok: true; readonly value: CatalogLike }
      | { readonly ok: false }
    >
  }

  const resolveModelsRemote = (): ModelsRemoteLike | undefined => {
    const direct = (ctx as { get(name: string): unknown }).get('remote.models') as ModelsRemoteLike | undefined
    return typeof direct?.catalog === 'function' ? direct : undefined
  }

  const load = (): void => {
    if (disposed) return
    const catalogFn = resolveModelsRemote()?.catalog
    if (typeof catalogFn !== 'function') return
    const currentGen = ++generation
    void catalogFn().then((response) => {
      if (disposed || currentGen !== generation || !response.ok) return
      store.set(buildMap(response.value))
    }).catch((_error: unknown) => {
      // Catalog failure degrades silently to plain provider/model routes.
    })
  }

  const refreshIfRequested = (): void => {
    if (!requested) return
    load()
  }

  const modelsScope = (ctx as { inject?: (deps: string[], fn: () => void) => { dispose: () => void } })
    .inject?.(['remote.models'], refreshIfRequested)

  const disposers = [
    () => { modelsScope?.dispose() },
    ctx.on('connection/reset', () => {
      generation += 1
      store.set(EMPTY_CHAT_MODEL_LABELS)
      refreshIfRequested()
    }),
    ctx.remote.$on('llm/models-updated', refreshIfRequested),
    ctx.remote.$on('llm/adapters-updated', refreshIfRequested),
    ctx.remote.$on('settings/document-updated', refreshIfRequested),
  ]

  return {
    store,
    ensureLoaded: () => {
      if (disposed || requested) return
      requested = true
      load()
    },
    dispose: () => {
      disposed = true
      for (const dispose of disposers) dispose()
    },
  }
}
