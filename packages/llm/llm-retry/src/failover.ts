/**
 * Scenario-based multi-model routing, circuit-breaker failover, Plan Mode dedicated model switching,
 * and cross-session daily usage/failover rollup (`ctx.modelRouting`).
 * Registers on `'agent/request-error'` after `llm-retry` so same-model retries exhaust first
 * (or delegate immediately on quota/long-retry-after failures) before switching to a fallback route.
 * @module @deepseek-ai/dsh-llm-retry/failover
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, ModelSelection, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'

/** Ignorable session plugin record logged whenever a request fails over to a backup model. */
export interface ModelFailoverRecord {
  readonly turn: number
  readonly step: number
  readonly fromProvider: string
  readonly fromModel: string
  readonly toProvider: string
  readonly toModel: string
  readonly failureCode: string
  readonly cooldownMs: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Ignorable audit record written when circuit-breaker failover switches to a fallback route. */
    'plugin:model-routing/failover': ModelFailoverRecord
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Multi-model failover, Plan Mode routing, and cross-session usage summary service. */
    modelRouting: ModelRoutingService
  }
}

/** Provider and model route pair. */
export interface ModelRouteRef {
  /** Registered LLM provider id (e.g. `"deepseek"`, `"openai"`). */
  readonly provider: string
  /** Provider model id (e.g. `"deepseek-reasoner"`, `"gpt-5.4"`). */
  readonly model: string
}

/** Persisted multi-model routing and circuit-breaker configuration. */
export interface ModelRoutingSettings {
  /** Whether automatic failover is enabled on qualifying failures. */
  readonly failoverEnabled: boolean
  /** Ordered fallback routes evaluated when the primary model fails. */
  readonly failoverChain: readonly ModelRouteRef[]
  /** Failure codes that trigger failover (e.g. `RATE_LIMIT`, `QUOTA`, `TIMEOUT`, `SERVER_ERROR`). */
  readonly triggerCodes: readonly string[]
  /** Cooldown window in milliseconds before retrying a failed route. */
  readonly cooldownMs: number
  /** Optional dedicated reasoning model used while Plan Mode is active. */
  readonly planModeRoute?: ModelRouteRef
  /** Whether to restore the pre-plan model when Plan Mode exits (unless overridden manually). */
  readonly autoRestoreAfterPlan: boolean
}

/** Active circuit-breaker cooldown entry for one failed route. */
export interface ActiveModelCooldown {
  /** Provider id currently in cooldown. */
  readonly provider: string
  /** Model id currently in cooldown. */
  readonly model: string
  /** Failure code that opened the circuit breaker. */
  readonly failureCode: string
  /** Epoch ms when cooldown expires. */
  readonly until: number
}

/** Aggregated cross-session usage and failover counters for one `provider/model` pair. */
export interface ModelUsageRow {
  /** Provider id. */
  readonly provider: string
  /** Model id. */
  readonly model: string
  /** Completed assistant responses counted in the window. */
  readonly requests: number
  /** Total input tokens across counted responses. */
  readonly inputTokens: number
  /** Total output tokens across counted responses. */
  readonly outputTokens: number
  /** Total prompt-cache read tokens across counted responses. */
  readonly cacheReadTokens: number
  /** Total prompt-cache write tokens across counted responses. */
  readonly cacheWriteTokens: number
  /** Number of failover switches away from this route. */
  readonly failovers: number
}

/** Aggregated cross-session usage summary over a trailing day window. */
export interface ModelUsageSummary {
  /** Trailing day window size (`7` or `30`). */
  readonly days: number
  /** Per-model usage rows sorted by total tokens descending. */
  readonly rows: readonly ModelUsageRow[]
  /** Aggregate totals across all rows. */
  readonly totals: {
    readonly requests: number
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
    readonly failovers: number
  }
}

/** Plugin configuration for {@link ModelRoutingService}. */
export interface ModelRoutingPluginConfig {
  /** Directory storing `routing-config.json` and `usage-rollup.json`; omitted keeps state in-memory. */
  readonly storageDir?: string
}

/** Default failure codes eligible for automatic failover. */
export const DEFAULT_FAILOVER_TRIGGER_CODES: readonly string[] = [
  'RATE_LIMIT',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'TIMEOUT',
  'SERVER_ERROR',
  'OVERLOADED',
  'TRANSPORT',
]

/** Default persisted routing configuration (failover disabled until user configures a fallback chain). */
export const DEFAULT_MODEL_ROUTING_SETTINGS: ModelRoutingSettings = {
  failoverEnabled: false,
  failoverChain: [],
  triggerCodes: DEFAULT_FAILOVER_TRIGGER_CODES,
  cooldownMs: 180_000,
  autoRestoreAfterPlan: true,
}

const MAX_CHAIN_LENGTH = 10
const MIN_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_MS = 3_600_000
const MAX_ROLLUP_DAYS = 90
const ROLLUP_FLUSH_DELAY_MS = 1_500

interface DailyUsageBucket {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  failovers: number
}

interface PersistedRollupFile {
  readonly version: number
  readonly days: Record<string, Record<string, DailyUsageBucket>>
}

interface PlanRouteTracker {
  active: boolean
  previousRoute?: ModelRouteRef | undefined
  switchedTo?: ModelRouteRef | undefined
  userOverrode: boolean
  internalSelecting: boolean
}

interface OptionalServiceLookup {
  get(name: string): unknown
  inject(deps: readonly string[], callback: (scope: Context) => void): unknown
}

interface LlmServiceLike {
  listProviders(): readonly { readonly id: string }[]
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ readonly inputModalities?: readonly string[] }>
}

interface AgentsRegistryLike {
  get?(id: unknown): Agent | undefined
  list?(): readonly Agent[]
}

interface ConnectionFetchLike {
  readonly fetch: {
    register(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response> | Response
    }): () => void
  }
}

function getOptionalService(ctx: Context, name: string): unknown {
  return (ctx as OptionalServiceLookup).get(name)
}

function routeKey(provider: string, model: string): string {
  return `${provider}\0${model}`
}

function parseRouteKey(key: string): ModelRouteRef | undefined {
  const sep = key.indexOf('\0')
  if (sep <= 0 || sep === key.length - 1) return undefined
  return { provider: key.slice(0, sep), model: key.slice(sep + 1) }
}

function utcDateKey(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10)
}

function sanitizeRouteRef(raw: unknown): ModelRouteRef | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const provider = typeof obj.provider === 'string' ? obj.provider.trim() : ''
  const model = typeof obj.model === 'string' ? obj.model.trim() : ''
  if (provider.length === 0 || model.length === 0) return undefined
  return { provider, model }
}

/**
 * Validate and normalize untrusted routing settings input (from disk or HTTP PUT).
 * @param raw - untrusted settings object.
 * @returns sanitized {@link ModelRoutingSettings}.
 */
export function sanitizeModelRoutingSettings(raw: unknown): ModelRoutingSettings {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_MODEL_ROUTING_SETTINGS }
  const obj = raw as Record<string, unknown>
  const failoverEnabled = obj.failoverEnabled === true
  const seen = new Set<string>()
  const failoverChain: ModelRouteRef[] = []
  if (Array.isArray(obj.failoverChain)) {
    for (const entry of obj.failoverChain) {
      const parsed = sanitizeRouteRef(entry)
      if (parsed === undefined) continue
      const key = routeKey(parsed.provider, parsed.model)
      if (seen.has(key)) continue
      seen.add(key)
      failoverChain.push(parsed)
      if (failoverChain.length >= MAX_CHAIN_LENGTH) break
    }
  }
  const triggerCodes: string[] = []
  if (Array.isArray(obj.triggerCodes)) {
    for (const code of obj.triggerCodes) {
      if (typeof code !== 'string') continue
      const normalized = code.trim().toUpperCase()
      if (normalized.length > 0 && !triggerCodes.includes(normalized)) {
        triggerCodes.push(normalized)
      }
    }
  }
  const rawCooldown = typeof obj.cooldownMs === 'number' && Number.isFinite(obj.cooldownMs)
    ? Math.floor(obj.cooldownMs)
    : DEFAULT_MODEL_ROUTING_SETTINGS.cooldownMs
  const cooldownMs = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, rawCooldown))
  const planModeRoute = sanitizeRouteRef(obj.planModeRoute)
  const autoRestoreAfterPlan = obj.autoRestoreAfterPlan !== false

  return {
    failoverEnabled,
    failoverChain,
    triggerCodes: triggerCodes.length > 0 ? triggerCodes : [...DEFAULT_FAILOVER_TRIGGER_CODES],
    cooldownMs,
    ...(planModeRoute === undefined ? {} : { planModeRoute }),
    autoRestoreAfterPlan,
  }
}

function contentHasImage(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { readonly type?: unknown }).type === 'image') {
      return true
    }
  }
  return false
}

async function atomicWriteJson(targetFile: string, payload: unknown): Promise<void> {
  await mkdir(dirname(targetFile), { recursive: true })
  const tmp = `${targetFile}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(tmp, targetFile)
  } catch (error) {
    await rm(tmp, { force: true }).catch((rmError: unknown) => {
      // Best-effort temp file cleanup after atomic write failure.
      void rmError
    })
    throw error
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Cordis service owning scenario-based multi-model routing, circuit-breaker failover,
 * Plan Mode model switching, and cross-session daily usage rollups.
 */
export class ModelRoutingService extends Service {
  static Config: z<ModelRoutingPluginConfig> = z.object({
    storageDir: z.string(),
  })

  private readonly configFile: string | undefined
  private readonly rollupFile: string | undefined
  private settings: ModelRoutingSettings = { ...DEFAULT_MODEL_ROUTING_SETTINGS }
  private readonly cooldowns = new Map<string, ActiveModelCooldown>()
  private readonly rollup = new Map<string, Map<string, DailyUsageBucket>>()
  private readonly sessionsWithImages = new WeakSet<Session>()
  private readonly planTrackers = new WeakMap<Session, PlanRouteTracker>()
  private readonly sessionAgents = new WeakMap<Session, Agent>()
  private readonly stepTriedRoutes = new WeakMap<Session, { readonly stepKey: string; readonly tried: Set<string> }>()
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private writeQueue: Promise<void> = Promise.resolve()
  private rollupTimer: ReturnType<typeof setTimeout> | undefined
  private rollupDirty = false
  private disposed = false

  /**
   * @param ctx - Cordis context.
   * @param config - validated plugin configuration.
   */
  constructor(ctx: Context, config: ModelRoutingPluginConfig = {}) {
    super(ctx, 'modelRouting')
    const baseDir = config.storageDir !== undefined && config.storageDir.trim().length > 0
      ? resolve(config.storageDir)
      : undefined
    this.configFile = baseDir === undefined ? undefined : join(baseDir, 'routing-config.json')
    this.rollupFile = baseDir === undefined ? undefined : join(baseDir, 'usage-rollup.json')
  }

  protected [Service.init](): void {
    this.ctx.on('session/event', (session, event) => {
      this.observeSessionEvent(session, event)
    })
    this.ctx.on('agent/pre-step', (payload, next) => {
      this.sessionAgents.set(payload.agent.session, payload.agent)
      return next()
    })
    this.ctx.on('agent/request-error', (payload, next) => this.handleRequestError(payload, next))
    this.ctx.effect(() => async () => {
      this.disposed = true
      if (this.rollupTimer !== undefined) {
        clearTimeout(this.rollupTimer)
        this.rollupTimer = undefined
      }
      if (this.rollupDirty) {
        await this.flushRollup().catch((error: unknown) => {
          // Shutdown flush is best-effort so disposal never hangs on filesystem errors.
          void error
        })
      }
    }, 'model-routing: flush usage rollup on dispose')
    this.registerHttpRoutes()
  }

  /**
   * Ensure persisted routing config and usage rollup are loaded from disk once.
   */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (this.loadPromise !== undefined) return this.loadPromise
    this.loadPromise = this.loadFromDisk()
    try {
      await this.loadPromise
    } finally {
      this.loaded = true
      this.loadPromise = undefined
    }
  }

  private async loadFromDisk(): Promise<void> {
    if (this.configFile !== undefined) {
      try {
        const text = await readFile(this.configFile, 'utf8')
        const parsed: unknown = JSON.parse(text)
        this.settings = sanitizeModelRoutingSettings(parsed)
      } catch (error: unknown) {
        // Missing or unreadable config file starts with safe default settings.
        void error
      }
    }

    if (this.rollupFile !== undefined) {
      try {
        const text = await readFile(this.rollupFile, 'utf8')
        const parsed = JSON.parse(text) as Partial<PersistedRollupFile>
        if (parsed.days !== undefined && typeof parsed.days === 'object') {
          for (const [day, routes] of Object.entries(parsed.days)) {
            if (typeof routes !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
            const dayMap = new Map<string, DailyUsageBucket>()
            for (const [key, bucket] of Object.entries(routes)) {
              if (parseRouteKey(key) === undefined || typeof bucket !== 'object') continue
              dayMap.set(key, {
                requests: typeof bucket.requests === 'number' && Number.isFinite(bucket.requests) ? bucket.requests : 0,
                inputTokens: typeof bucket.inputTokens === 'number' && Number.isFinite(bucket.inputTokens) ? bucket.inputTokens : 0,
                outputTokens: typeof bucket.outputTokens === 'number' && Number.isFinite(bucket.outputTokens) ? bucket.outputTokens : 0,
                cacheReadTokens: typeof bucket.cacheReadTokens === 'number' && Number.isFinite(bucket.cacheReadTokens)
                  ? bucket.cacheReadTokens
                  : 0,
                cacheWriteTokens: typeof bucket.cacheWriteTokens === 'number' && Number.isFinite(bucket.cacheWriteTokens)
                  ? bucket.cacheWriteTokens
                  : 0,
                failovers: typeof bucket.failovers === 'number' && Number.isFinite(bucket.failovers) ? bucket.failovers : 0,
              })
            }
            if (dayMap.size > 0) this.rollup.set(day, dayMap)
          }
        }
      } catch (error: unknown) {
        // Missing or corrupted usage rollup starts fresh without interrupting routing.
        void error
      }
    }
  }

  /**
   * Read the active routing and circuit-breaker settings.
   * @returns validated {@link ModelRoutingSettings}.
   */
  async getSettings(): Promise<ModelRoutingSettings> {
    await this.ensureLoaded()
    return this.settings
  }

  /**
   * Update and persist routing settings.
   * @param next - candidate routing configuration (sanitized before persisting).
   * @returns saved {@link ModelRoutingSettings}.
   */
  async updateSettings(next: unknown): Promise<ModelRoutingSettings> {
    await this.ensureLoaded()
    this.settings = sanitizeModelRoutingSettings(next)
    if (this.configFile !== undefined) {
      const target = this.configFile
      const snapshot = this.settings
      this.writeQueue = this.writeQueue.then(() => atomicWriteJson(target, snapshot), () => atomicWriteJson(target, snapshot))
      await this.writeQueue
    }
    return this.settings
  }

  /**
   * Return currently active (unexpired) circuit-breaker cooldown entries.
   * @param now - optional epoch timestamp override for deterministic tests.
   * @returns list of active cooldowns.
   */
  getActiveCooldowns(now: number = Date.now()): readonly ActiveModelCooldown[] {
    const active: ActiveModelCooldown[] = []
    for (const [key, entry] of this.cooldowns.entries()) {
      if (entry.until <= now) {
        this.cooldowns.delete(key)
      } else {
        active.push(entry)
      }
    }
    return active.sort((a, b) => a.until - b.until)
  }

  /**
   * Clear all active circuit-breaker cooldowns immediately.
   * @returns number of cleared cooldown entries.
   */
  resetCooldowns(): number {
    const count = this.cooldowns.size
    this.cooldowns.clear()
    return count
  }

  /**
   * Mark a route as failed for the configured cooldown duration.
   * @param provider - provider id.
   * @param model - model id.
   * @param failureCode - normalized failure code.
   * @param now - optional epoch timestamp override.
   */
  markRouteCooldown(provider: string, model: string, failureCode: string, now: number = Date.now()): void {
    const key = routeKey(provider, model)
    this.cooldowns.set(key, {
      provider,
      model,
      failureCode,
      until: now + this.settings.cooldownMs,
    })
  }

  /**
   * Aggregate cross-session usage and failover metrics over the trailing `days` window.
   * @param days - trailing window length (clamped to `1..90`, defaults to `7`).
   * @param now - optional epoch timestamp override.
   * @returns per-model rows and totals.
   */
  async getUsageSummary(days: number = 7, now: number = Date.now()): Promise<ModelUsageSummary> {
    await this.ensureLoaded()
    const windowDays = Math.min(MAX_ROLLUP_DAYS, Math.max(1, Math.floor(days)))
    const cutoff = utcDateKey(now - (windowDays - 1) * 86_400_000)
    const aggregated = new Map<string, DailyUsageBucket>()

    for (const [day, routes] of this.rollup.entries()) {
      if (day < cutoff) continue
      for (const [key, bucket] of routes.entries()) {
        const acc = aggregated.get(key) ?? {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          failovers: 0,
        }
        acc.requests += bucket.requests
        acc.inputTokens += bucket.inputTokens
        acc.outputTokens += bucket.outputTokens
        acc.cacheReadTokens += bucket.cacheReadTokens
        acc.cacheWriteTokens += bucket.cacheWriteTokens
        acc.failovers += bucket.failovers
        aggregated.set(key, acc)
      }
    }

    const rows: ModelUsageRow[] = []
    const totals = {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      failovers: 0,
    }

    for (const [key, bucket] of aggregated.entries()) {
      const ref = parseRouteKey(key)
      if (ref === undefined) continue
      rows.push({
        provider: ref.provider,
        model: ref.model,
        ...bucket,
      })
      totals.requests += bucket.requests
      totals.inputTokens += bucket.inputTokens
      totals.outputTokens += bucket.outputTokens
      totals.cacheReadTokens += bucket.cacheReadTokens
      totals.cacheWriteTokens += bucket.cacheWriteTokens
      totals.failovers += bucket.failovers
    }

    rows.sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))
    return { days: windowDays, rows, totals }
  }

  /**
   * Apply a Plan Mode enter/exit transition on a live agent outside `session.append()`.
   * Switches to `planModeRoute` on enter and restores the pre-plan route on exit unless overridden.
   * @param agent - live agent whose plan mode changed.
   * @param active - whether plan mode is now active.
   */
  applyPlanModeTransition(agent: Agent, active: boolean): void {
    const tracker = this.getOrCreatePlanTracker(agent.session)
    if (active) {
      tracker.active = true
      tracker.userOverrode = false
      const target = this.settings.planModeRoute
      if (target === undefined || !this.isProviderRegistered(target.provider)) return
      const current = agent.model.current()
      if (current !== undefined && current.provider === target.provider && current.model === target.model) {
        return
      }
      if (current !== undefined) {
        tracker.previousRoute = { provider: current.provider, model: current.model }
      }
      tracker.switchedTo = target
      tracker.internalSelecting = true
      try {
        agent.model.select({ provider: target.provider, model: target.model })
      } finally {
        tracker.internalSelecting = false
      }
      return
    }

    tracker.active = false
    const restore = tracker.previousRoute
    const shouldRestore = this.settings.autoRestoreAfterPlan && !tracker.userOverrode && restore !== undefined
    tracker.previousRoute = undefined
    tracker.switchedTo = undefined
    tracker.userOverrode = false
    if (!shouldRestore || !this.isProviderRegistered(restore.provider)) return
    const current = agent.model.current()
    if (current !== undefined && current.provider === restore.provider && current.model === restore.model) {
      return
    }
    tracker.internalSelecting = true
    try {
      agent.model.select({ provider: restore.provider, model: restore.model })
    } finally {
      tracker.internalSelecting = false
    }
  }

  private getOrCreatePlanTracker(session: Session): PlanRouteTracker {
    let tracker = this.planTrackers.get(session)
    if (tracker === undefined) {
      tracker = { active: false, userOverrode: false, internalSelecting: false }
      this.planTrackers.set(session, tracker)
    }
    return tracker
  }

  private findLiveAgent(session: Session): Agent | undefined {
    const cached = this.sessionAgents.get(session)
    if (cached !== undefined) return cached
    const registry = getOptionalService(this.ctx, 'agents') as AgentsRegistryLike | undefined
    const direct = registry?.get?.(session.id)
    if (direct !== undefined) return direct
    const listed = registry?.list?.()
    return listed?.find(item => item.session === session)
  }

  private isProviderRegistered(provider: string): boolean {
    const llm = getOptionalService(this.ctx, 'llm') as LlmServiceLike | undefined
    if (llm === undefined || typeof llm.listProviders !== 'function') return true
    return llm.listProviders().some(item => item.id === provider)
  }

  private recordUsage(
    provider: string,
    model: string,
    delta: Partial<DailyUsageBucket>,
    epochMs = Date.now(),
  ): void {
    const day = utcDateKey(epochMs)
    let dayMap = this.rollup.get(day)
    if (dayMap === undefined) {
      dayMap = new Map()
      this.rollup.set(day, dayMap)
    }
    const key = routeKey(provider, model)
    const bucket = dayMap.get(key) ?? {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      failovers: 0,
    }
    bucket.requests += delta.requests ?? 0
    bucket.inputTokens += delta.inputTokens ?? 0
    bucket.outputTokens += delta.outputTokens ?? 0
    bucket.cacheReadTokens += delta.cacheReadTokens ?? 0
    bucket.cacheWriteTokens += delta.cacheWriteTokens ?? 0
    bucket.failovers += delta.failovers ?? 0
    dayMap.set(key, bucket)

    this.pruneOldRollupDays(epochMs)
    this.scheduleRollupFlush()
  }

  private pruneOldRollupDays(now: number): void {
    const cutoff = utcDateKey(now - MAX_ROLLUP_DAYS * 86_400_000)
    for (const day of this.rollup.keys()) {
      if (day < cutoff) this.rollup.delete(day)
    }
  }

  private scheduleRollupFlush(): void {
    if (this.rollupFile === undefined || this.disposed) return
    this.rollupDirty = true
    if (this.rollupTimer !== undefined) return
    this.rollupTimer = setTimeout(() => {
      this.rollupTimer = undefined
      void this.flushRollup().catch((error: unknown) => {
        // Background usage rollup write errors are non-fatal to live sessions.
        void error
      })
    }, ROLLUP_FLUSH_DELAY_MS)
  }

  private async flushRollup(): Promise<void> {
    if (this.rollupFile === undefined || !this.rollupDirty) return
    this.rollupDirty = false
    const target = this.rollupFile
    const daysObj: Record<string, Record<string, DailyUsageBucket>> = {}
    for (const [day, routes] of this.rollup.entries()) {
      daysObj[day] = Object.fromEntries(routes.entries())
    }
    const payload: PersistedRollupFile = { version: 1, days: daysObj }
    this.writeQueue = this.writeQueue.then(() => atomicWriteJson(target, payload), () => atomicWriteJson(target, payload))
    await this.writeQueue
  }

  private observeSessionEvent(session: Session, event: { readonly type: string; readonly time: number; readonly data: unknown }): void {
    switch (event.type) {
      case 'user/message': {
        const msg = event.data as { readonly content?: unknown }
        if (contentHasImage(msg.content)) {
          this.sessionsWithImages.add(session)
        }
        return
      }
      case 'tool/result': {
        const result = event.data as { readonly content?: unknown }
        if (contentHasImage(result.content)) {
          this.sessionsWithImages.add(session)
        }
        return
      }
      case 'assistant/message': {
        const data = event.data as {
          readonly message?: { readonly source?: { readonly provider?: string; readonly model?: string } }
          readonly usage?: {
            readonly inputTokens?: number
            readonly outputTokens?: number
            readonly cacheReadTokens?: number
            readonly cacheWriteTokens?: number
          }
        }
        const provider = data.message?.source?.provider
        const model = data.message?.source?.model
        if (typeof provider === 'string' && typeof model === 'string' && provider.length > 0 && model.length > 0) {
          this.recordUsage(provider, model, {
            requests: 1,
            inputTokens: typeof data.usage?.inputTokens === 'number' ? data.usage.inputTokens : 0,
            outputTokens: typeof data.usage?.outputTokens === 'number' ? data.usage.outputTokens : 0,
            cacheReadTokens: typeof data.usage?.cacheReadTokens === 'number' ? data.usage.cacheReadTokens : 0,
            cacheWriteTokens: typeof data.usage?.cacheWriteTokens === 'number' ? data.usage.cacheWriteTokens : 0,
          }, event.time)
        }
        return
      }
      case 'model/selection': {
        const tracker = this.planTrackers.get(session)
        if (tracker !== undefined && tracker.active && !tracker.internalSelecting) {
          tracker.userOverrode = true
        }
        return
      }
      case 'plan/mode': {
        const data = event.data as { readonly active?: boolean }
        const active = data.active === true
        queueMicrotask(() => {
          if (this.disposed) return
          const agent = this.findLiveAgent(session)
          if (agent === undefined) return
          this.applyPlanModeTransition(agent, active)
        })
        return
      }
      default:
        return
    }
  }

  private async handleRequestError(
    payload: {
      readonly agent: Agent
      readonly turn: number
      readonly step: number
      readonly provider: string
      readonly failure: { readonly code: string }
      readonly signal: AbortSignal
    },
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    await this.ensureLoaded()
    if (payload.signal.aborted || this.disposed) return next()
    if (!this.settings.failoverEnabled || this.settings.failoverChain.length === 0) return next()

    const code = payload.failure.code.toUpperCase()
    if (!this.settings.triggerCodes.includes(code)) return next()

    const session = payload.agent.session
    const fromProvider = payload.provider
    const fromModel = session.requestHeader()?.config.model ?? payload.agent.model.current()?.model ?? ''
    if (fromModel.length === 0) return next()

    const now = Date.now()
    this.markRouteCooldown(fromProvider, fromModel, code, now)

    const stepKey = `${payload.turn}:${payload.step}`
    let triedEntry = this.stepTriedRoutes.get(session)
    if (triedEntry?.stepKey !== stepKey) {
      triedEntry = { stepKey, tried: new Set<string>() }
      this.stepTriedRoutes.set(session, triedEntry)
    }
    triedEntry.tried.add(routeKey(fromProvider, fromModel))

    const needsImage = this.sessionsWithImages.has(session)
    const llm = getOptionalService(this.ctx, 'llm') as LlmServiceLike | undefined
    const registeredProviders = llm !== undefined && typeof llm.listProviders === 'function'
      ? new Set(llm.listProviders().map(item => item.id))
      : undefined

    let chosen: ModelRouteRef | undefined
    for (const candidate of this.settings.failoverChain) {
      const key = routeKey(candidate.provider, candidate.model)
      if (triedEntry.tried.has(key)) continue
      const cooldown = this.cooldowns.get(key)
      if (cooldown !== undefined && cooldown.until > now) continue
      if (registeredProviders !== undefined && !registeredProviders.has(candidate.provider)) continue

      if (needsImage && llm !== undefined && typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(candidate.provider, candidate.model, payload.signal)
          if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
            continue
          }
        } catch (error: unknown) {
          // If model metadata resolution fails for a candidate, skip it safely.
          void error
          continue
        }
      }

      chosen = candidate
      break
    }

    if (chosen === undefined) return next()

    triedEntry.tried.add(routeKey(chosen.provider, chosen.model))
    this.recordUsage(fromProvider, fromModel, { failovers: 1 }, now)

    try {
      appendPluginRecord(session, 'plugin:model-routing/failover', {
        turn: payload.turn,
        step: payload.step,
        fromProvider,
        fromModel,
        toProvider: chosen.provider,
        toModel: chosen.model,
        failureCode: code,
        cooldownMs: this.settings.cooldownMs,
      })
    } catch (error: unknown) {
      // Audit plugin record failure must not block recovery onto the fallback model.
      void error
    }

    const selection: Readonly<ModelSelection> = {
      provider: chosen.provider,
      model: chosen.model,
    }
    return { kind: 'retry', selection }
  }

  private registerHttpRoutes(): void {
    const lookup = this.ctx as OptionalServiceLookup
    lookup.inject(['connection'], (scope) => {
      const connection = getOptionalService(scope, 'connection') as ConnectionFetchLike | undefined
      if (connection?.fetch === undefined) return

      scope.effect(() => connection.fetch.register({
        path: '/api/models.routing',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            const config = await this.getSettings()
            const activeCooldowns = this.getActiveCooldowns()
            const usage7d = await this.getUsageSummary(7)
            const usage30d = await this.getUsageSummary(30)
            return jsonResponse({ config, activeCooldowns, usage7d, usage30d })
          }
          let body: unknown
          try {
            body = await request.json()
          } catch (error: unknown) {
            // Invalid JSON payload returns HTTP 400.
            void error
            return jsonResponse({ error: 'invalid JSON body' }, 400)
          }
          const saved = await this.updateSettings(body)
          return jsonResponse({ config: saved, activeCooldowns: this.getActiveCooldowns() })
        },
      }), 'model-routing: settings route')

      scope.effect(() => connection.fetch.register({
        path: '/api/models.routing/resetCooldown',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: () => {
          const cleared = this.resetCooldowns()
          return jsonResponse({ cleared, activeCooldowns: this.getActiveCooldowns() })
        },
      }), 'model-routing: reset cooldown route')

      scope.effect(() => connection.fetch.register({
        path: '/api/models.usageSummary',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          const rawDays = Number(url.searchParams.get('days') ?? '7')
          const summary = await this.getUsageSummary(Number.isFinite(rawDays) ? rawDays : 7)
          return jsonResponse(summary)
        },
      }), 'model-routing: usage summary route')
    })
  }
}

export default ModelRoutingService
