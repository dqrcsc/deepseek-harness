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
import type { GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import {
  UNATTRIBUTED_SESSION_ID,
  buildUsageBreakdownReport,
  createEmptyUsageBucket,
  extractSessionTurnDetails,
  finalizeModelMap,
  finalizePurposeMap,
  finalizeUsageBucket,
  mergeUsageBucket,
  normalizeOptionalDateKey,
  normalizeUsageGroupBy,
  normalizeUsageKindFilter,
  normalizeUsageSessionId,
  normalizeUsageSortKey,
  parseSessionBucketKey,
  sessionBucketKey,
  type PersistedSessionRollupFileV1,
  type ResolvedScheduleMeta,
  type ResolvedSessionMeta,
  type UsageBreakdownQueryOptions,
  type UsageBreakdownReport,
  type UsageSessionDetailQueryOptions,
  type UsageSessionDetailReport,
  type UsageTurnDetailRow,
} from './usage-drilldown.ts'

export {
  UNATTRIBUTED_SESSION_ID,
  type UsageBreakdownFacetOption,
  type UsageBreakdownFacets,
  type UsageBreakdownItem,
  type UsageBreakdownQueryOptions,
  type UsageBreakdownReport,
  type UsageGroupBy,
  type UsageItemKind,
  type UsageKindFilter,
  type UsageLinkedSessionRow,
  type UsageSessionDetailQueryOptions,
  type UsageSessionDetailReport,
  type UsageSortKey,
  type UsageTurnDetailRow,
} from './usage-drilldown.ts'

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

/** Disjoint token accounting totals shared across daily, model, and purpose summaries. */
export interface UsageCounters {
  /** Completed model requests counted in the bucket. */
  readonly requests: number
  /** Uncached input tokens (excludes cache read and cache write). */
  readonly inputTokens: number
  /** Output tokens (includes reasoning tokens when reported by the provider). */
  readonly outputTokens: number
  /** Prompt-cache read tokens. */
  readonly cacheReadTokens: number
  /** Prompt-cache write tokens. */
  readonly cacheWriteTokens: number
  /** Reasoning token subset reported inside output tokens; never added to totals twice. */
  readonly reasoningTokens: number
  /** Full prompt input tokens (`inputTokens + cacheReadTokens + cacheWriteTokens`). */
  readonly totalInputTokens: number
  /** Full call tokens (`totalInputTokens + outputTokens`). */
  readonly totalTokens: number
  /** Fraction of prompt served from cache (`cacheReadTokens / totalInputTokens`), or `null` when no input. */
  readonly cacheHitRate: number | null
  /** Number of failover switches away from the route(s) in this bucket. */
  readonly failovers: number
}

/** Aggregated cross-session usage and failover counters for one `provider/model` pair. */
export interface ModelUsageRow extends UsageCounters {
  /** Provider id. */
  readonly provider: string
  /** Model id. */
  readonly model: string
}

/** Aggregated cross-session usage summary over a trailing day window. */
export interface ModelUsageSummary {
  /** Trailing day window size (`1..90`). */
  readonly days: number
  /** Per-model usage rows sorted by `totalTokens` descending. */
  readonly rows: readonly ModelUsageRow[]
  /** Aggregate totals across all rows. */
  readonly totals: UsageCounters
}

/** High-level scope filter for daily usage reports. */
export type UsageScopeFilter = 'all' | 'conversation' | 'auxiliary'

/** One local calendar day's usage totals and per-model breakdown. */
export interface DailyUsagePoint extends UsageCounters {
  /** Local calendar date (`YYYY-MM-DD`) under the requested timezone offset. */
  readonly date: string
  /** Per-model usage on this date, sorted by `totalTokens` descending. */
  readonly models: readonly ModelUsageRow[]
}

/** Aggregated usage totals for one LLM call purpose. */
export interface UsagePurposeRow extends UsageCounters {
  /** Purpose identifier (`"conversation"` or an auxiliary purpose such as `"memory-extract"`). */
  readonly purpose: string
  /** High-level group classification. */
  readonly group: 'conversation' | 'auxiliary'
}

/** Query parameters accepted by {@link ModelRoutingService.getDailyUsageReport}. */
export interface DailyUsageQueryOptions {
  /** Trailing window length in local calendar days (clamped to `1..90`, defaults to `30`). */
  readonly days?: number
  /** Timezone offset in minutes using `Date.prototype.getTimezoneOffset()` sign (defaults to host offset). */
  readonly tzOffset?: number
  /** Optional scope filter (`"all"`, `"conversation"`, or `"auxiliary"`). */
  readonly scope?: UsageScopeFilter
  /** Optional epoch timestamp override for deterministic tests. */
  readonly now?: number
}

/** Full cross-session daily token usage report served by `/api/models.usageDaily`. */
export interface DailyUsageReport {
  /** Requested trailing local-day window (`1..90`). */
  readonly days: number
  /** Applied scope filter. */
  readonly scope: UsageScopeFilter
  /** Applied timezone offset in minutes (`Date.prototype.getTimezoneOffset()` sign). */
  readonly tzOffset: number
  /** Local calendar date string (`YYYY-MM-DD`) for today under `tzOffset`. */
  readonly todayKey: string
  /** One-time historical session backfill progress. */
  readonly backfillStatus: 'idle' | 'running' | 'completed'
  /** Today's totals and comparison against the preceding 7-day daily average. */
  readonly today: UsageCounters & {
    /** Relative change `(today.totalTokens - trailing7dAvgTokens) / trailing7dAvgTokens`, or `null` without baseline. */
    readonly vs7dAvgRatio: number | null
    /** Average daily total tokens across the preceding 7 local calendar days. */
    readonly trailing7dAvgTokens: number
  }
  /** Aggregated totals across the selected window. */
  readonly totals: UsageCounters
  /** Activity and streak metrics. */
  readonly activity: {
    /** Local days in the selected window with at least one request. */
    readonly activeDays: number
    /** Consecutive active local days ending on today (or yesterday when today has no activity yet). */
    readonly currentStreakDays: number
    /** Highest-token day in the selected window, or `null` when total tokens are zero. */
    readonly peakDay: { readonly date: string; readonly totalTokens: number } | null
  }
  /** Continuous chronological daily series (`days` entries, oldest to newest). */
  readonly series: readonly DailyUsagePoint[]
  /** Per-model totals in the selected window, sorted by `totalTokens` descending. */
  readonly byModel: readonly ModelUsageRow[]
  /** Per-purpose totals in the selected window, sorted by `totalTokens` descending. */
  readonly byPurpose: readonly UsagePurposeRow[]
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
const MS_PER_DAY = 86_400_000
const MS_PER_MINUTE = 60_000
const MIN_TZ_OFFSET_MINUTES = -840
const MAX_TZ_OFFSET_MINUTES = 840
const CONVERSATION_PURPOSE = 'conversation'
const UTC_HOUR_KEY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/u
const UTC_DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u

interface UsageBucket {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  failovers: number
}

interface PersistedRollupFileV1 {
  readonly version?: number
  readonly days?: Record<string, Record<string, Partial<UsageBucket>>>
}

interface PersistedRollupFileV2 {
  readonly version: 2
  readonly ledgerStartedAt: number
  readonly backfillCompleted: boolean
  readonly backfilledSessionIds: readonly string[]
  readonly hours: Record<string, Record<string, UsageBucket>>
}

interface SessionHeaderLike {
  readonly id: string
  readonly createdAt?: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly origin?: string
  readonly delegationDepth?: number
}

interface SessionPersistenceHandleLike {
  readonly inheritedEventCount: number
  read(offset?: number, length?: number): Promise<{ readonly events: readonly unknown[] }>
  close(): Promise<void>
}

interface SessionPersistenceLike {
  list(): Promise<readonly { readonly header: SessionHeaderLike }[]>
  open(id: string, access: 'read'): Promise<SessionPersistenceHandleLike>
}

interface LiveSessionsLike {
  list?(): readonly { readonly header?: SessionHeaderLike }[]
}

interface ProjectionCacheLike {
  checkpointRowsForHeader?(
    header: SessionHeaderLike,
    options?: { readonly acceptLowerFormatVersion?: boolean },
  ): Readonly<Record<string, { readonly val?: unknown }>> | undefined
}

interface WorkspaceLike {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds?: readonly string[]
}

interface WorkspaceRegistryLike {
  list?(): readonly WorkspaceLike[]
}

interface ScheduleEntryLike {
  readonly id: string
  readonly title: string
  readonly status?: 'active' | 'paused' | 'ended'
  readonly target?: {
    readonly kind?: string
    readonly sessionId?: string
  }
  readonly lastDelivery?: {
    readonly targetSessionId?: string
  }
}

interface ScheduleServiceLike {
  list?(request?: { readonly limit?: number; readonly offset?: number }): Promise<{
    readonly items?: readonly ScheduleEntryLike[]
    readonly total?: number
  }>
  history?(request: { readonly id: string; readonly limit: number }): Promise<{
    readonly records?: readonly { readonly targetSessionId?: string }[]
  }>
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

function normalizePurpose(purpose: unknown): string {
  if (typeof purpose !== 'string') return CONVERSATION_PURPOSE
  const trimmed = purpose.trim()
  return trimmed.length > 0 ? trimmed : CONVERSATION_PURPOSE
}

function purposeGroup(purpose: string): 'conversation' | 'auxiliary' {
  return purpose === CONVERSATION_PURPOSE ? 'conversation' : 'auxiliary'
}

function matchesScope(purpose: string, scope: UsageScopeFilter): boolean {
  if (scope === 'all') return true
  return purposeGroup(purpose) === scope
}

function bucketKey(provider: string, model: string, purpose: string): string {
  return `${provider}\0${model}\0${normalizePurpose(purpose)}`
}

function parseBucketKey(key: string): { readonly provider: string; readonly model: string; readonly purpose: string } | undefined {
  const first = key.indexOf('\0')
  if (first <= 0) return undefined
  const second = key.indexOf('\0', first + 1)
  if (second === -1) {
    const model = key.slice(first + 1)
    if (model.length === 0) return undefined
    return { provider: key.slice(0, first), model, purpose: CONVERSATION_PURPOSE }
  }
  const model = key.slice(first + 1, second)
  const purpose = key.slice(second + 1)
  if (model.length === 0 || purpose.length === 0) return undefined
  return { provider: key.slice(0, first), model, purpose }
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function emptyBucket(): UsageBucket {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    failovers: 0,
  }
}

function addIntoBucket(target: UsageBucket, delta: Partial<UsageBucket>): void {
  target.requests += finiteNonNegative(delta.requests)
  target.inputTokens += finiteNonNegative(delta.inputTokens)
  target.outputTokens += finiteNonNegative(delta.outputTokens)
  target.cacheReadTokens += finiteNonNegative(delta.cacheReadTokens)
  target.cacheWriteTokens += finiteNonNegative(delta.cacheWriteTokens)
  target.reasoningTokens += finiteNonNegative(delta.reasoningTokens)
  target.failovers += finiteNonNegative(delta.failovers)
}

function finalizeCounters(bucket: UsageBucket): UsageCounters {
  const totalInputTokens = bucket.inputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens
  const totalTokens = totalInputTokens + bucket.outputTokens
  const cacheHitRate = totalInputTokens > 0 ? Math.min(1, bucket.cacheReadTokens / totalInputTokens) : null
  return {
    requests: bucket.requests,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    reasoningTokens: bucket.reasoningTokens,
    totalInputTokens,
    totalTokens,
    cacheHitRate,
    failovers: bucket.failovers,
  }
}

function utcHourKey(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 13)
}

function hourKeyToEpochMs(hourKey: string): number {
  return Date.parse(`${hourKey}:00:00.000Z`)
}

function clampTzOffset(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return new Date().getTimezoneOffset()
  return Math.max(MIN_TZ_OFFSET_MINUTES, Math.min(MAX_TZ_OFFSET_MINUTES, Math.trunc(raw)))
}

function normalizeScope(raw: unknown): UsageScopeFilter {
  if (raw === 'conversation' || raw === 'auxiliary') return raw
  return 'all'
}

function localDateKey(epochMs: number, tzOffsetMinutes: number): string {
  return new Date(epochMs - tzOffsetMinutes * MS_PER_MINUTE).toISOString().slice(0, 10)
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const midnightMs = Date.parse(`${dateKey}T00:00:00.000Z`)
  return new Date(midnightMs + deltaDays * MS_PER_DAY).toISOString().slice(0, 10)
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
  private readonly sessionRollupFile: string | undefined
  private settings: ModelRoutingSettings = { ...DEFAULT_MODEL_ROUTING_SETTINGS }
  private readonly cooldowns = new Map<string, ActiveModelCooldown>()
  private readonly rollup = new Map<string, Map<string, UsageBucket>>()
  private readonly sessionRollup = new Map<string, Map<string, UsageBucket>>()
  private readonly sessionLastActive = new Map<string, number>()
  private readonly discoveredTitles = new Map<string, string>()
  private readonly sessionsWithImages = new WeakSet<Session>()
  private readonly planTrackers = new WeakMap<Session, PlanRouteTracker>()
  private readonly sessionAgents = new WeakMap<Session, Agent>()
  private readonly stepTriedRoutes = new WeakMap<Session, { readonly stepKey: string; readonly tried: Set<string> }>()
  private ledgerStartedAt: number = Date.now()
  private backfillCompleted = false
  private backfillStatus: 'idle' | 'running' | 'completed' = 'idle'
  private readonly backfilledSessionIds = new Set<string>()
  private backfillPromise: Promise<void> | undefined
  private sessionLedgerStartedAt: number = Date.now()
  private sessionBackfillCompleted = false
  private sessionBackfillStatus: 'idle' | 'running' | 'completed' = 'idle'
  private readonly sessionBackfilledIds = new Set<string>()
  private sessionBackfillPromise: Promise<void> | undefined
  private loaded = false
  private loadPromise: Promise<void> | undefined
  private writeQueue: Promise<void> = Promise.resolve()
  private rollupTimer: ReturnType<typeof setTimeout> | undefined
  private rollupDirty = false
  private sessionRollupTimer: ReturnType<typeof setTimeout> | undefined
  private sessionRollupDirty = false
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
    this.sessionRollupFile = baseDir === undefined ? undefined : join(baseDir, 'usage-sessions.json')
  }

  protected [Service.init](): void {
    // Eagerly hydrate persisted settings and usage rollup before the first model call arrives.
    void this.ensureLoaded()
    this.ctx.on('llm/stream', (options, next) => this.observeLlmStream(options, next()))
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
      if (this.sessionRollupTimer !== undefined) {
        clearTimeout(this.sessionRollupTimer)
        this.sessionRollupTimer = undefined
      }
      if (this.rollupDirty) {
        await this.flushRollup().catch((error: unknown) => {
          // Shutdown flush is best-effort so disposal never hangs on filesystem errors.
          void error
        })
      }
      if (this.sessionRollupDirty) {
        await this.flushSessionRollup().catch((error: unknown) => {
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

  private mergeIntoRollup(hourKey: string, key: string, delta: Partial<UsageBucket>): void {
    let hourMap = this.rollup.get(hourKey)
    if (hourMap === undefined) {
      hourMap = new Map()
      this.rollup.set(hourKey, hourMap)
    }
    const bucket = hourMap.get(key) ?? emptyBucket()
    addIntoBucket(bucket, delta)
    hourMap.set(key, bucket)
  }

  private mergeIntoSessionRollup(hourKey: string, key: string, delta: Partial<UsageBucket>): void {
    let hourMap = this.sessionRollup.get(hourKey)
    if (hourMap === undefined) {
      hourMap = new Map()
      this.sessionRollup.set(hourKey, hourMap)
    }
    const bucket = hourMap.get(key) ?? emptyBucket()
    addIntoBucket(bucket, delta)
    hourMap.set(key, bucket)
  }

  private bumpSessionLastActive(sessionId: string, epochMs: number): void {
    if (!Number.isFinite(epochMs) || epochMs <= 0) return
    const prev = this.sessionLastActive.get(sessionId)
    if (prev === undefined || epochMs > prev) {
      this.sessionLastActive.set(sessionId, epochMs)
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
        const raw: unknown = JSON.parse(text)
        if (raw !== null && typeof raw === 'object') {
          const parsedV2 = raw as Partial<PersistedRollupFileV2>
          if (parsedV2.version === 2 && parsedV2.hours !== undefined && typeof parsedV2.hours === 'object') {
            if (typeof parsedV2.ledgerStartedAt === 'number' && Number.isFinite(parsedV2.ledgerStartedAt) && parsedV2.ledgerStartedAt > 0) {
              this.ledgerStartedAt = Math.min(this.ledgerStartedAt, parsedV2.ledgerStartedAt)
            }
            if (parsedV2.backfillCompleted === true) {
              this.backfillCompleted = true
              this.backfillStatus = 'completed'
            }
            if (Array.isArray(parsedV2.backfilledSessionIds)) {
              for (const sessionId of parsedV2.backfilledSessionIds) {
                if (typeof sessionId === 'string' && sessionId.length > 0) {
                  this.backfilledSessionIds.add(sessionId)
                }
              }
            }
            for (const [hour, rawEntries] of Object.entries(parsedV2.hours as Record<string, unknown>)) {
              if (!UTC_HOUR_KEY_RE.test(hour) || rawEntries === null || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) continue
              for (const [key, rawBucket] of Object.entries(rawEntries as Record<string, unknown>)) {
                const parsedKey = parseBucketKey(key)
                if (parsedKey === undefined || rawBucket === null || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
                const normalizedKey = bucketKey(parsedKey.provider, parsedKey.model, parsedKey.purpose)
                this.mergeIntoRollup(hour, normalizedKey, rawBucket)
              }
            }
          } else {
            const parsedV1 = raw as PersistedRollupFileV1
            if (parsedV1.days !== undefined && typeof parsedV1.days === 'object') {
              let earliestV1Day: string | undefined
              let migrated = false
              for (const [day, rawRoutes] of Object.entries(parsedV1.days as Record<string, unknown>)) {
                if (!UTC_DAY_KEY_RE.test(day) || rawRoutes === null || typeof rawRoutes !== 'object' || Array.isArray(rawRoutes)) continue
                if (earliestV1Day === undefined || day < earliestV1Day) earliestV1Day = day
                const hourKey = `${day}T00`
                for (const [key, rawBucket] of Object.entries(rawRoutes as Record<string, unknown>)) {
                  const ref = parseRouteKey(key)
                  if (ref === undefined || rawBucket === null || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
                  this.mergeIntoRollup(hourKey, bucketKey(ref.provider, ref.model, CONVERSATION_PURPOSE), rawBucket)
                  migrated = true
                }
              }
              if (earliestV1Day !== undefined) {
                const earliestMs = Date.parse(`${earliestV1Day}T00:00:00.000Z`)
                if (Number.isFinite(earliestMs)) {
                  this.ledgerStartedAt = Math.min(this.ledgerStartedAt, earliestMs)
                }
              }
              if (migrated) {
                this.scheduleRollupFlush()
              }
            }
          }
        }
      } catch (error: unknown) {
        // Missing or corrupted usage rollup starts fresh without interrupting routing.
        void error
      }
    }

    if (this.sessionRollupFile !== undefined) {
      try {
        const text = await readFile(this.sessionRollupFile, 'utf8')
        const raw: unknown = JSON.parse(text)
        if (raw !== null && typeof raw === 'object') {
          const parsed = raw as Partial<PersistedSessionRollupFileV1>
          if (parsed.version === 1 && parsed.hours !== undefined && typeof parsed.hours === 'object') {
            if (typeof parsed.ledgerStartedAt === 'number' && Number.isFinite(parsed.ledgerStartedAt) && parsed.ledgerStartedAt > 0) {
              this.sessionLedgerStartedAt = Math.min(this.sessionLedgerStartedAt, parsed.ledgerStartedAt)
            }
            if (parsed.backfillCompleted === true) {
              this.sessionBackfillCompleted = true
              this.sessionBackfillStatus = 'completed'
            }
            if (Array.isArray(parsed.backfilledSessionIds)) {
              for (const sessionId of parsed.backfilledSessionIds) {
                if (typeof sessionId === 'string' && sessionId.length > 0) {
                  this.sessionBackfilledIds.add(sessionId)
                }
              }
            }
            if (parsed.sessionLastActive !== undefined && typeof parsed.sessionLastActive === 'object' && !Array.isArray(parsed.sessionLastActive)) {
              for (const [sessionId, ts] of Object.entries(parsed.sessionLastActive as Record<string, unknown>)) {
                if (sessionId.length > 0 && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
                  this.bumpSessionLastActive(sessionId, ts)
                }
              }
            }
            for (const [hour, rawEntries] of Object.entries(parsed.hours as Record<string, unknown>)) {
              if (!UTC_HOUR_KEY_RE.test(hour) || rawEntries === null || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) continue
              for (const [key, rawBucket] of Object.entries(rawEntries as Record<string, unknown>)) {
                const parsedKey = parseSessionBucketKey(key)
                if (parsedKey === undefined || rawBucket === null || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue
                const normalizedKey = sessionBucketKey(parsedKey.sessionId, parsedKey.provider, parsedKey.model, parsedKey.purpose)
                this.mergeIntoSessionRollup(hour, normalizedKey, rawBucket)
              }
            }
          }
        }
      } catch (error: unknown) {
        // Missing or corrupted session usage rollup starts fresh without interrupting routing.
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
   * Perform one-time idempotent backfill of persisted pre-upgrade sessions into the 90-day hourly ledger.
   * Skips fork-inherited prefixes (`seq < inheritedEventCount`) and events at or after `ledgerStartedAt`
   * so historical backfill never double-counts forked sessions or live `llm/stream` traffic.
   * @param now - optional epoch timestamp override for deterministic tests.
   */
  async ensureBackfilled(now: number = Date.now()): Promise<void> {
    await this.ensureLoaded()
    if (this.backfillCompleted || this.disposed) return
    if (this.backfillPromise !== undefined) return this.backfillPromise

    const persistence = getOptionalService(this.ctx, 'sessionPersistence') as SessionPersistenceLike | undefined
    if (persistence === undefined || typeof persistence.list !== 'function' || typeof persistence.open !== 'function') {
      return
    }

    this.backfillStatus = 'running'
    this.backfillPromise = (async () => {
      const minTime = now - MAX_ROLLUP_DAYS * MS_PER_DAY
      const maxTime = this.ledgerStartedAt
      let snapshots: readonly { readonly header: { readonly id: string; readonly createdAt?: number } }[]
      try {
        snapshots = await persistence.list()
      } catch (error: unknown) {
        // Unreadable persistence directory leaves backfill retryable without failing usage queries.
        void error
        this.backfillStatus = 'idle'
        return
      }

      let importedAny = false
      for (const snapshot of snapshots) {
        if (this.disposed) return
        const sessionId = snapshot.header.id
        if (this.backfilledSessionIds.has(sessionId)) continue

        let handle: SessionPersistenceHandleLike | undefined
        try {
          handle = await persistence.open(sessionId, 'read')
          const startOffset = Math.max(0, finiteNonNegative(handle.inheritedEventCount))
          const { events } = await handle.read(startOffset)
          for (const rawEvent of events) {
            if (rawEvent === null || typeof rawEvent !== 'object') continue
            const ev = rawEvent as {
              readonly type?: unknown
              readonly time?: unknown
              readonly data?: {
                readonly message?: { readonly source?: { readonly provider?: unknown; readonly model?: unknown } }
                readonly usage?: unknown
              }
            }
            if (ev.type !== 'assistant/message') continue
            if (typeof ev.time !== 'number' || !Number.isFinite(ev.time)) continue
            if (ev.time < minTime || ev.time >= maxTime) continue
            const provider = ev.data?.message?.source?.provider
            const model = ev.data?.message?.source?.model
            const rawUsage = ev.data?.usage
            if (typeof provider !== 'string' || typeof model !== 'string' || provider.length === 0 || model.length === 0) {
              continue
            }
            if (rawUsage === undefined || rawUsage === null || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) continue
            const usage = rawUsage as Partial<TokenUsage>
            this.recordUsage(provider, model, CONVERSATION_PURPOSE, {
              requests: 1,
              inputTokens: finiteNonNegative(usage.inputTokens),
              outputTokens: finiteNonNegative(usage.outputTokens),
              cacheReadTokens: finiteNonNegative(usage.cacheReadTokens),
              cacheWriteTokens: finiteNonNegative(usage.cacheWriteTokens),
              reasoningTokens: finiteNonNegative(usage.reasoningTokens),
            }, ev.time, false)
            importedAny = true
          }
          this.backfilledSessionIds.add(sessionId)
        } catch (error: unknown) {
          // One unreadable or concurrently deleted session never blocks remaining backfill entries.
          void error
        } finally {
          if (handle !== undefined) {
            await handle.close().catch((closeError: unknown) => {
              // Handle close error during backfill is non-fatal.
              void closeError
            })
          }
        }
      }

      this.backfillCompleted = true
      this.backfillStatus = 'completed'
      if (importedAny || this.backfilledSessionIds.size > 0 || this.rollupFile !== undefined) {
        this.pruneOldRollupHours(now)
        this.scheduleRollupFlush()
      }
    })()

    try {
      await this.backfillPromise
    } finally {
      this.backfillPromise = undefined
    }
  }

  /**
   * Perform one-time idempotent backfill of persisted pre-upgrade sessions into the 90-day
   * session-indexed ledger (`usage-sessions.json`). Skips fork-inherited prefixes and events
   * at or after `sessionLedgerStartedAt` so historical backfill never double-counts live calls.
   * @param now - optional epoch timestamp override for deterministic tests.
   */
  async ensureSessionBackfilled(now: number = Date.now()): Promise<void> {
    await this.ensureLoaded()
    if (this.sessionBackfillCompleted || this.disposed) return
    if (this.sessionBackfillPromise !== undefined) return this.sessionBackfillPromise

    const persistence = getOptionalService(this.ctx, 'sessionPersistence') as SessionPersistenceLike | undefined
    if (persistence === undefined || typeof persistence.list !== 'function' || typeof persistence.open !== 'function') {
      return
    }

    this.sessionBackfillStatus = 'running'
    this.sessionBackfillPromise = (async () => {
      const minTime = now - MAX_ROLLUP_DAYS * MS_PER_DAY
      const maxTime = this.sessionLedgerStartedAt
      let snapshots: readonly { readonly header: SessionHeaderLike }[]
      try {
        snapshots = await persistence.list()
      } catch (error: unknown) {
        // Unreadable persistence directory leaves session backfill retryable without failing queries.
        void error
        this.sessionBackfillStatus = 'idle'
        return
      }

      let importedAny = false
      for (const snapshot of snapshots) {
        if (this.disposed) return
        const sessionId = snapshot.header.id
        if (this.sessionBackfilledIds.has(sessionId)) continue

        let handle: SessionPersistenceHandleLike | undefined
        try {
          handle = await persistence.open(sessionId, 'read')
          const startOffset = Math.max(0, finiteNonNegative(handle.inheritedEventCount))
          const { events } = await handle.read(startOffset)
          let titleFromLog: string | undefined
          for (const rawEvent of events) {
            if (rawEvent === null || typeof rawEvent !== 'object') continue
            const ev = rawEvent as {
              readonly type?: unknown
              readonly time?: unknown
              readonly data?: Record<string, unknown>
            }
            if (ev.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim().length > 0) {
              titleFromLog = ev.data.title.trim()
              continue
            }
            if (ev.type !== 'assistant/message') continue
            if (typeof ev.time !== 'number' || !Number.isFinite(ev.time)) continue
            if (ev.time < minTime || ev.time >= maxTime) continue
            const msg = ev.data?.message as { readonly source?: { readonly provider?: unknown; readonly model?: unknown } } | undefined
            const provider = msg?.source?.provider
            const model = msg?.source?.model
            const rawUsage = ev.data?.usage
            if (typeof provider !== 'string' || typeof model !== 'string' || provider.length === 0 || model.length === 0) {
              continue
            }
            if (rawUsage === undefined || rawUsage === null || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) continue
            const usage = rawUsage as Partial<TokenUsage>
            this.recordSessionUsage(sessionId, provider, model, CONVERSATION_PURPOSE, {
              requests: 1,
              inputTokens: finiteNonNegative(usage.inputTokens),
              outputTokens: finiteNonNegative(usage.outputTokens),
              cacheReadTokens: finiteNonNegative(usage.cacheReadTokens),
              cacheWriteTokens: finiteNonNegative(usage.cacheWriteTokens),
              reasoningTokens: finiteNonNegative(usage.reasoningTokens),
            }, ev.time, false)
            importedAny = true
          }
          if (titleFromLog !== undefined) {
            this.discoveredTitles.set(sessionId, titleFromLog)
          }
          this.sessionBackfilledIds.add(sessionId)
        } catch (error: unknown) {
          // One unreadable or concurrently deleted session never blocks remaining backfill entries.
          void error
        } finally {
          if (handle !== undefined) {
            await handle.close().catch((closeError: unknown) => {
              // Handle close error during session backfill is non-fatal.
              void closeError
            })
          }
        }
      }

      this.sessionBackfillCompleted = true
      this.sessionBackfillStatus = 'completed'
      if (importedAny || this.sessionBackfilledIds.size > 0 || this.sessionRollupFile !== undefined) {
        this.pruneOldSessionRollupHours(now)
        this.scheduleSessionRollupFlush()
      }
    })()

    try {
      await this.sessionBackfillPromise
    } finally {
      this.sessionBackfillPromise = undefined
    }
  }

  /**
   * Aggregate cross-session usage and failover metrics over the trailing `days` window.
   * @param days - trailing window length (clamped to `1..90`, defaults to `7`).
   * @param now - optional epoch timestamp override.
   * @returns per-model rows and totals using canonical disjoint token accounting.
   */
  async getUsageSummary(days: number = 7, now: number = Date.now()): Promise<ModelUsageSummary> {
    const report = await this.getDailyUsageReport({ days, scope: 'all', now })
    return {
      days: report.days,
      rows: report.byModel,
      totals: report.totals,
    }
  }

  /**
   * Build a local-timezone daily token usage report over the trailing `days` window.
   * @param options - window length, timezone offset, scope filter, and optional clock override.
   * @returns continuous daily series, today KPIs, activity streak, and per-model/per-purpose breakdowns.
   */
  async getDailyUsageReport(options: DailyUsageQueryOptions = {}): Promise<DailyUsageReport> {
    const now = options.now ?? Date.now()
    await this.ensureBackfilled(now)

    const windowDays = Math.min(MAX_ROLLUP_DAYS, Math.max(1, Math.floor(options.days ?? 30)))
    const tzOffset = clampTzOffset(options.tzOffset)
    const scope = normalizeScope(options.scope)
    const todayKey = localDateKey(now, tzOffset)
    const startKey = shiftDateKey(todayKey, -(windowDays - 1))
    const prev7StartKey = shiftDateKey(todayKey, -7)
    const yesterdayKey = shiftDateKey(todayKey, -1)

    const dayTotals = new Map<string, UsageBucket>()
    const dayModels = new Map<string, Map<string, UsageBucket>>()
    const windowModels = new Map<string, UsageBucket>()
    const windowPurposes = new Map<string, UsageBucket>()
    const windowTotals = emptyBucket()
    const activeLocalDays = new Set<string>()
    let prev7dTotalTokens = 0

    for (const [hourKey, entries] of this.rollup.entries()) {
      const hourEpoch = hourKeyToEpochMs(hourKey)
      if (!Number.isFinite(hourEpoch)) continue
      const dateKey = localDateKey(hourEpoch, tzOffset)
      for (const [rawKey, bucket] of entries.entries()) {
        const parsed = parseBucketKey(rawKey)
        if (parsed === undefined || !matchesScope(parsed.purpose, scope)) continue

        if (bucket.requests > 0) {
          activeLocalDays.add(dateKey)
        }

        if (dateKey >= prev7StartKey && dateKey <= yesterdayKey) {
          prev7dTotalTokens += bucket.inputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens + bucket.outputTokens
        }

        if (dateKey < startKey || dateKey > todayKey) continue

        let dayAcc = dayTotals.get(dateKey)
        if (dayAcc === undefined) {
          dayAcc = emptyBucket()
          dayTotals.set(dateKey, dayAcc)
        }
        addIntoBucket(dayAcc, bucket)

        const modelKey = routeKey(parsed.provider, parsed.model)
        let modelsForDay = dayModels.get(dateKey)
        if (modelsForDay === undefined) {
          modelsForDay = new Map()
          dayModels.set(dateKey, modelsForDay)
        }
        let dayModelAcc = modelsForDay.get(modelKey)
        if (dayModelAcc === undefined) {
          dayModelAcc = emptyBucket()
          modelsForDay.set(modelKey, dayModelAcc)
        }
        addIntoBucket(dayModelAcc, bucket)

        let winModelAcc = windowModels.get(modelKey)
        if (winModelAcc === undefined) {
          winModelAcc = emptyBucket()
          windowModels.set(modelKey, winModelAcc)
        }
        addIntoBucket(winModelAcc, bucket)

        let winPurposeAcc = windowPurposes.get(parsed.purpose)
        if (winPurposeAcc === undefined) {
          winPurposeAcc = emptyBucket()
          windowPurposes.set(parsed.purpose, winPurposeAcc)
        }
        addIntoBucket(winPurposeAcc, bucket)

        addIntoBucket(windowTotals, bucket)
      }
    }

    const toSortedModelRows = (map: ReadonlyMap<string, UsageBucket> | undefined): ModelUsageRow[] => {
      if (map === undefined) return []
      const rows: ModelUsageRow[] = []
      for (const [key, bucket] of map.entries()) {
        const ref = parseRouteKey(key)
        if (ref === undefined) continue
        rows.push({
          provider: ref.provider,
          model: ref.model,
          ...finalizeCounters(bucket),
        })
      }
      rows.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.model.localeCompare(b.model))
      return rows
    }

    const series: DailyUsagePoint[] = []
    let activeDays = 0
    let peakDay: { readonly date: string; readonly totalTokens: number } | null = null

    for (let offset = -(windowDays - 1); offset <= 0; offset += 1) {
      const date = shiftDateKey(todayKey, offset)
      const bucket = dayTotals.get(date) ?? emptyBucket()
      const counters = finalizeCounters(bucket)
      if (counters.requests > 0) activeDays += 1
      if (counters.totalTokens > 0 && (peakDay === null || counters.totalTokens > peakDay.totalTokens)) {
        peakDay = { date, totalTokens: counters.totalTokens }
      }
      series.push({
        date,
        ...counters,
        models: toSortedModelRows(dayModels.get(date)),
      })
    }

    const byModel = toSortedModelRows(windowModels)
    const byPurpose: UsagePurposeRow[] = []
    for (const [purpose, bucket] of windowPurposes.entries()) {
      byPurpose.push({
        purpose,
        group: purposeGroup(purpose),
        ...finalizeCounters(bucket),
      })
    }
    byPurpose.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.purpose.localeCompare(b.purpose))

    let currentStreakDays = 0
    let cursor = activeLocalDays.has(todayKey)
      ? todayKey
      : (activeLocalDays.has(yesterdayKey) ? yesterdayKey : undefined)
    while (cursor !== undefined && activeLocalDays.has(cursor) && currentStreakDays < MAX_ROLLUP_DAYS) {
      currentStreakDays += 1
      cursor = shiftDateKey(cursor, -1)
    }

    const todayCounters = finalizeCounters(dayTotals.get(todayKey) ?? emptyBucket())
    const trailing7dAvgTokens = Math.round(prev7dTotalTokens / 7)
    const vs7dAvgRatio = trailing7dAvgTokens > 0
      ? (todayCounters.totalTokens - trailing7dAvgTokens) / trailing7dAvgTokens
      : null

    return {
      days: windowDays,
      scope,
      tzOffset,
      todayKey,
      backfillStatus: this.backfillStatus,
      today: {
        ...todayCounters,
        vs7dAvgRatio,
        trailing7dAvgTokens,
      },
      totals: finalizeCounters(windowTotals),
      activity: {
        activeDays,
        currentStreakDays,
        peakDay,
      },
      series,
      byModel,
      byPurpose,
    }
  }

  private async collectSessionMetadata(): Promise<{
    readonly metaBySession: Map<string, ResolvedSessionMeta>
    readonly schedulesById: Map<string, ResolvedScheduleMeta>
  }> {
    const headersById = new Map<string, SessionHeaderLike>()
    const persistence = getOptionalService(this.ctx, 'sessionPersistence') as SessionPersistenceLike | undefined
    if (persistence !== undefined && typeof persistence.list === 'function') {
      try {
        for (const snap of await persistence.list()) {
          if (snap.header.id.length > 0) headersById.set(snap.header.id, snap.header)
        }
      } catch (error: unknown) {
        // Persistence listing error degrades gracefully to ledger-only metadata.
        void error
      }
    }

    const liveSessions = getOptionalService(this.ctx, 'sessions') as LiveSessionsLike | undefined
    if (liveSessions !== undefined && typeof liveSessions.list === 'function') {
      try {
        for (const live of liveSessions.list()) {
          if (live.header !== undefined && live.header.id.length > 0 && !headersById.has(live.header.id)) {
            headersById.set(live.header.id, live.header)
          }
        }
      } catch (error: unknown) {
        // Live session listing error degrades gracefully without failing usage queries.
        void error
      }
    }

    const workspaceBySession = new Map<string, { readonly id: string; readonly title: string; readonly path: string }>()
    const workspaceByPath = new Map<string, { readonly id: string; readonly title: string; readonly path: string }>()
    const workspaceRegistry = getOptionalService(this.ctx, 'workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (workspaceRegistry !== undefined && typeof workspaceRegistry.list === 'function') {
      try {
        for (const ws of workspaceRegistry.list()) {
          const info = { id: ws.id, title: ws.title, path: ws.path }
          workspaceByPath.set(ws.path, info)
          if (ws.sessionIds !== undefined) {
            for (const sid of ws.sessionIds) {
              workspaceBySession.set(sid, info)
            }
          }
        }
      } catch (error: unknown) {
        // Workspace registry lookup error degrades gracefully to unassigned workspaces.
        void error
      }
    }

    const schedulesById = new Map<string, ResolvedScheduleMeta>()
    const scheduleBySession = new Map<string, ResolvedScheduleMeta>()
    const scheduleService = getOptionalService(this.ctx, 'schedule') as ScheduleServiceLike | undefined
    if (scheduleService !== undefined && typeof scheduleService.list === 'function') {
      try {
        let offset = 0
        const pageSize = 100
        const maxPages = 5
        for (let page = 0; page < maxPages; page += 1) {
          const res = await scheduleService.list({ limit: pageSize, offset })
          const items = res.items ?? []
          for (const entry of items) {
            if (entry.id.length === 0) continue
            const status = entry.status === 'paused' || entry.status === 'ended' ? entry.status : 'active'
            const meta: ResolvedScheduleMeta = {
              id: entry.id,
              title: typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : entry.id,
              status,
            }
            schedulesById.set(meta.id, meta)
            if (
              (entry.target?.kind === 'session' || entry.target?.kind === 'new_once')
              && typeof entry.target.sessionId === 'string'
              && entry.target.sessionId.length > 0
            ) {
              scheduleBySession.set(entry.target.sessionId, meta)
            }
            if (typeof entry.lastDelivery?.targetSessionId === 'string' && entry.lastDelivery.targetSessionId.length > 0) {
              scheduleBySession.set(entry.lastDelivery.targetSessionId, meta)
            }
            if (entry.target?.kind === 'new' && typeof scheduleService.history === 'function') {
              try {
                const hist = await scheduleService.history({ id: entry.id, limit: 100 })
                for (const rec of hist.records ?? []) {
                  if (typeof rec.targetSessionId === 'string' && rec.targetSessionId.length > 0) {
                    scheduleBySession.set(rec.targetSessionId, meta)
                  }
                }
              } catch (histError: unknown) {
                // One unreadable schedule history never blocks usage metadata assembly.
                void histError
              }
            }
          }
          if (items.length < pageSize) break
          offset += pageSize
        }
      } catch (error: unknown) {
        // Schedule service listing error degrades gracefully to session-only grouping.
        void error
      }
    }

    const projectionCache = getOptionalService(this.ctx, 'sessionProjectionCache') as ProjectionCacheLike | undefined
    const resolveTitleForHeader = (header: SessionHeaderLike): string => {
      if (projectionCache !== undefined && typeof projectionCache.checkpointRowsForHeader === 'function') {
        try {
          const rows = projectionCache.checkpointRowsForHeader(header, { acceptLowerFormatVersion: true })
          const titleVal = rows?.title?.val as { readonly title?: unknown } | null | undefined
          if (typeof titleVal?.title === 'string' && titleVal.title.trim().length > 0) {
            return titleVal.title.trim()
          }
          const inputVal = rows?.titleInput?.val as { readonly first?: { readonly text?: unknown } | null } | null | undefined
          if (typeof inputVal?.first?.text === 'string' && inputVal.first.text.trim().length > 0) {
            const snippet = inputVal.first.text.replace(/\s+/gu, ' ').trim()
            return snippet.length > 80 ? `${snippet.slice(0, 79)}…` : snippet
          }
        } catch (cacheError: unknown) {
          // Projection cache read error falls back cleanly to discovered titles or session id.
          void cacheError
        }
      }
      const discovered = this.discoveredTitles.get(header.id)
      if (discovered !== undefined && discovered.length > 0) return discovered
      return header.id.length > 20 ? `${header.id.slice(0, 8)}…${header.id.slice(-6)}` : header.id
    }

    const metaBySession = new Map<string, ResolvedSessionMeta>()
    for (const [sid, header] of headersById.entries()) {
      const ws = workspaceBySession.get(sid) ?? (header.cwd !== undefined ? workspaceByPath.get(header.cwd) : undefined)
      const sched = scheduleBySession.get(sid)
      metaBySession.set(sid, {
        sessionId: sid,
        title: resolveTitleForHeader(header),
        origin: typeof header.origin === 'string' && header.origin.length > 0 ? header.origin : null,
        parentSessionId: typeof header.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : null,
        cwd: typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : null,
        createdAt: typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : null,
        workspaceId: ws?.id ?? null,
        workspaceTitle: ws?.title ?? null,
        workspacePath: ws?.path ?? header.cwd ?? null,
        scheduleId: sched?.id ?? null,
        scheduleTitle: sched?.title ?? null,
        scheduleStatus: sched?.status ?? null,
        openable: true,
      })
    }

    return { metaBySession, schedulesById }
  }

  /**
   * Build a searchable, filterable task-grouped or session-level token usage breakdown.
   * @param options - window, optional single-day lock, grouping, search/facet filters, sort, and pagination.
   * @returns matched totals, filter facets, and paginated {@link UsageBreakdownItem} rows.
   */
  async getUsageBreakdown(options: UsageBreakdownQueryOptions = {}): Promise<UsageBreakdownReport> {
    const now = options.now ?? Date.now()
    await this.ensureSessionBackfilled(now)

    const windowDays = Math.min(MAX_ROLLUP_DAYS, Math.max(1, Math.floor(options.days ?? 30)))
    const tzOffset = clampTzOffset(options.tzOffset)
    const scope = normalizeScope(options.scope)
    const todayKey = localDateKey(now, tzOffset)
    const dateLock = normalizeOptionalDateKey(options.date)
    const startKey = dateLock ?? shiftDateKey(todayKey, -(windowDays - 1))
    const endKey = dateLock ?? todayKey
    const groupBy = normalizeUsageGroupBy(options.groupBy)
    const sort = normalizeUsageSortKey(options.sort)
    const kind = normalizeUsageKindFilter(options.kind)
    const q = typeof options.q === 'string' ? options.q : ''
    const workspaceId = typeof options.workspaceId === 'string' && options.workspaceId.trim().length > 0 && options.workspaceId !== 'all'
      ? options.workspaceId.trim()
      : null
    const model = typeof options.model === 'string' && options.model.trim().length > 0 && options.model !== 'all'
      ? options.model.trim()
      : null
    const limit = typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : 50
    const offset = typeof options.offset === 'number' && Number.isFinite(options.offset) ? options.offset : 0

    const aggregates = new Map<string, {
      readonly sessionId: string
      readonly bucket: UsageBucket
      readonly models: Map<string, UsageBucket>
      readonly purposes: Map<string, UsageBucket>
      lastActiveAt: number | null
    }>()
    for (const [hourKey, entries] of this.sessionRollup.entries()) {
      const hourEpoch = hourKeyToEpochMs(hourKey)
      if (!Number.isFinite(hourEpoch)) continue
      const dateKey = localDateKey(hourEpoch, tzOffset)
      if (dateKey < startKey || dateKey > endKey) continue

      for (const [rawKey, bucket] of entries.entries()) {
        const parsed = parseSessionBucketKey(rawKey)
        if (parsed === undefined || !matchesScope(parsed.purpose, scope)) continue

        let agg = aggregates.get(parsed.sessionId)
        if (agg === undefined) {
          agg = {
            sessionId: parsed.sessionId,
            bucket: createEmptyUsageBucket(),
            models: new Map(),
            purposes: new Map(),
            lastActiveAt: this.sessionLastActive.get(parsed.sessionId) ?? hourEpoch,
          }
          aggregates.set(parsed.sessionId, agg)
        } else if (agg.lastActiveAt === null || hourEpoch > agg.lastActiveAt) {
          agg.lastActiveAt = hourEpoch
        }
        mergeUsageBucket(agg.bucket, bucket)

        const mKey = routeKey(parsed.provider, parsed.model)
        let modelAcc = agg.models.get(mKey)
        if (modelAcc === undefined) {
          modelAcc = createEmptyUsageBucket()
          agg.models.set(mKey, modelAcc)
        }
        mergeUsageBucket(modelAcc, bucket)

        let purposeAcc = agg.purposes.get(parsed.purpose)
        if (purposeAcc === undefined) {
          purposeAcc = createEmptyUsageBucket()
          agg.purposes.set(parsed.purpose, purposeAcc)
        }
        mergeUsageBucket(purposeAcc, bucket)
      }
    }

    const { metaBySession, schedulesById } = await this.collectSessionMetadata()
    return buildUsageBreakdownReport({
      days: windowDays,
      date: dateLock,
      scope,
      tzOffset,
      todayKey,
      groupBy,
      sort,
      backfillStatus: this.sessionBackfillStatus,
      q,
      workspaceId,
      kind,
      model,
      limit,
      offset,
      aggregates,
      metaBySession,
      schedulesById,
    })
  }

  /**
   * Read on-demand per-turn usage details and auxiliary purpose breakdowns for one session.
   * @param options - target `sessionId` and time-window parameters.
   * @returns lazy {@link UsageSessionDetailReport}.
   */
  async getSessionUsageDetail(options: UsageSessionDetailQueryOptions): Promise<UsageSessionDetailReport> {
    const now = options.now ?? Date.now()
    await this.ensureSessionBackfilled(now)

    const sessionId = normalizeUsageSessionId(options.sessionId)
    const windowDays = Math.min(MAX_ROLLUP_DAYS, Math.max(1, Math.floor(options.days ?? 30)))
    const tzOffset = clampTzOffset(options.tzOffset)
    const todayKey = localDateKey(now, tzOffset)
    const dateLock = normalizeOptionalDateKey(options.date)
    const startKey = dateLock ?? shiftDateKey(todayKey, -(windowDays - 1))
    const endKey = dateLock ?? todayKey

    const { metaBySession } = await this.collectSessionMetadata()
    const meta = metaBySession.get(sessionId)

    const ledgerTotal = createEmptyUsageBucket()
    const ledgerModels = new Map<string, UsageBucket>()
    const ledgerPurposes = new Map<string, UsageBucket>()
    for (const [hourKey, entries] of this.sessionRollup.entries()) {
      const hourEpoch = hourKeyToEpochMs(hourKey)
      if (!Number.isFinite(hourEpoch)) continue
      const dateKey = localDateKey(hourEpoch, tzOffset)
      if (dateKey < startKey || dateKey > endKey) continue
      for (const [rawKey, bucket] of entries.entries()) {
        const parsed = parseSessionBucketKey(rawKey)
        if (parsed === undefined || parsed.sessionId !== sessionId) continue
        mergeUsageBucket(ledgerTotal, bucket)
        const mKey = routeKey(parsed.provider, parsed.model)
        let modelAcc = ledgerModels.get(mKey)
        if (modelAcc === undefined) {
          modelAcc = createEmptyUsageBucket()
          ledgerModels.set(mKey, modelAcc)
        }
        mergeUsageBucket(modelAcc, bucket)

        let purposeAcc = ledgerPurposes.get(parsed.purpose)
        if (purposeAcc === undefined) {
          purposeAcc = createEmptyUsageBucket()
          ledgerPurposes.set(parsed.purpose, purposeAcc)
        }
        mergeUsageBucket(purposeAcc, bucket)
      }
    }

    let available = false
    let truncated = false
    let turns: readonly UsageTurnDetailRow[] = []

    const persistence = getOptionalService(this.ctx, 'sessionPersistence') as SessionPersistenceLike | undefined
    if (
      sessionId !== UNATTRIBUTED_SESSION_ID
      && persistence !== undefined
      && typeof persistence.open === 'function'
    ) {
      let handle: SessionPersistenceHandleLike | undefined
      try {
        handle = await persistence.open(sessionId, 'read')
        const startOffset = Math.max(0, finiteNonNegative(handle.inheritedEventCount))
        const { events } = await handle.read(startOffset)
        const extracted = extractSessionTurnDetails(events, startKey, endKey, tzOffset)
        turns = extracted.turns
        truncated = extracted.truncated
        available = true
      } catch (error: unknown) {
        // Deleted or unavailable persisted session returns ledger aggregates with `available: false`.
        void error
      } finally {
        if (handle !== undefined) {
          await handle.close().catch((closeError: unknown) => {
            // Handle close error during detail read is non-fatal.
            void closeError
          })
        }
      }
    }

    return {
      sessionId,
      title: meta?.title ?? (sessionId === UNATTRIBUTED_SESSION_ID ? 'Unattributed' : sessionId),
      origin: meta?.origin ?? null,
      parentSessionId: meta?.parentSessionId ?? null,
      workspaceId: meta?.workspaceId ?? null,
      workspaceTitle: meta?.workspaceTitle ?? null,
      scheduleId: meta?.scheduleId ?? null,
      scheduleTitle: meta?.scheduleTitle ?? null,
      scheduleStatus: meta?.scheduleStatus ?? null,
      openable: meta?.openable ?? false,
      available,
      days: windowDays,
      date: dateLock,
      tzOffset,
      truncated,
      turns,
      byModel: finalizeModelMap(ledgerModels),
      byPurpose: finalizePurposeMap(ledgerPurposes),
      totals: finalizeUsageBucket(ledgerTotal),
    }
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

  private async * observeLlmStream(
    options: GenerateOptions,
    source: AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    let lastUsage: TokenUsage | undefined
    let terminalError = false
    try {
      for await (const chunk of source) {
        if (chunk.type === 'usage') {
          lastUsage = chunk.usage
        } else if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
          terminalError = true
        }
        yield chunk
      }
    } finally {
      if (lastUsage !== undefined && options.provider.length > 0 && options.model.length > 0) {
        const inputTokens = finiteNonNegative(lastUsage.inputTokens)
        const outputTokens = finiteNonNegative(lastUsage.outputTokens)
        const cacheReadTokens = finiteNonNegative(lastUsage.cacheReadTokens)
        const cacheWriteTokens = finiteNonNegative(lastUsage.cacheWriteTokens)
        const reasoningTokens = finiteNonNegative(lastUsage.reasoningTokens)
        const hasTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens > 0
        if (!terminalError || hasTokens) {
          const observedAt = Date.now()
          const purpose = normalizePurpose(options.purpose)
          const delta: Partial<UsageBucket> = {
            requests: 1,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            reasoningTokens,
          }
          this.recordUsage(
            options.provider,
            options.model,
            purpose,
            delta,
            observedAt,
          )
          this.recordSessionUsage(
            normalizeUsageSessionId(options.sessionId),
            options.provider,
            options.model,
            purpose,
            delta,
            observedAt,
          )
        }
      }
    }
  }

  private recordUsage(
    provider: string,
    model: string,
    purpose: string,
    delta: Partial<UsageBucket>,
    epochMs = Date.now(),
    scheduleFlush = true,
  ): void {
    const hour = utcHourKey(epochMs)
    this.mergeIntoRollup(hour, bucketKey(provider, model, purpose), delta)
    if (scheduleFlush) {
      this.pruneOldRollupHours(epochMs)
      this.scheduleRollupFlush()
    }
  }

  private recordSessionUsage(
    sessionId: string,
    provider: string,
    model: string,
    purpose: string,
    delta: Partial<UsageBucket>,
    epochMs = Date.now(),
    scheduleFlush = true,
  ): void {
    const normalizedSession = normalizeUsageSessionId(sessionId)
    const hour = utcHourKey(epochMs)
    this.mergeIntoSessionRollup(hour, sessionBucketKey(normalizedSession, provider, model, purpose), delta)
    this.bumpSessionLastActive(normalizedSession, epochMs)
    if (scheduleFlush) {
      this.pruneOldSessionRollupHours(epochMs)
      this.scheduleSessionRollupFlush()
    }
  }

  private pruneOldRollupHours(now: number): void {
    const cutoff = utcHourKey(now - (MAX_ROLLUP_DAYS + 1) * MS_PER_DAY)
    for (const hour of this.rollup.keys()) {
      if (hour < cutoff) this.rollup.delete(hour)
    }
  }

  private pruneOldSessionRollupHours(now: number): void {
    const cutoff = utcHourKey(now - (MAX_ROLLUP_DAYS + 1) * MS_PER_DAY)
    for (const hour of this.sessionRollup.keys()) {
      if (hour < cutoff) this.sessionRollup.delete(hour)
    }
    const activeSessions = new Set<string>()
    for (const entries of this.sessionRollup.values()) {
      for (const key of entries.keys()) {
        const parsed = parseSessionBucketKey(key)
        if (parsed !== undefined) activeSessions.add(parsed.sessionId)
      }
    }
    for (const sid of this.sessionLastActive.keys()) {
      if (!activeSessions.has(sid)) this.sessionLastActive.delete(sid)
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

  private scheduleSessionRollupFlush(): void {
    if (this.sessionRollupFile === undefined || this.disposed) return
    this.sessionRollupDirty = true
    if (this.sessionRollupTimer !== undefined) return
    this.sessionRollupTimer = setTimeout(() => {
      this.sessionRollupTimer = undefined
      void this.flushSessionRollup().catch((error: unknown) => {
        // Background session usage rollup write errors are non-fatal to live sessions.
        void error
      })
    }, ROLLUP_FLUSH_DELAY_MS)
  }

  private async flushRollup(): Promise<void> {
    if (this.rollupFile === undefined) return
    await this.ensureLoaded()
    if (!this.rollupDirty) return
    this.rollupDirty = false
    const target = this.rollupFile
    const hoursObj: Record<string, Record<string, UsageBucket>> = {}
    for (const [hour, entries] of this.rollup.entries()) {
      hoursObj[hour] = Object.fromEntries(entries.entries())
    }
    const payload: PersistedRollupFileV2 = {
      version: 2,
      ledgerStartedAt: this.ledgerStartedAt,
      backfillCompleted: this.backfillCompleted,
      backfilledSessionIds: [...this.backfilledSessionIds],
      hours: hoursObj,
    }
    this.writeQueue = this.writeQueue.then(() => atomicWriteJson(target, payload), () => atomicWriteJson(target, payload))
    await this.writeQueue
  }

  private async flushSessionRollup(): Promise<void> {
    if (this.sessionRollupFile === undefined) return
    await this.ensureLoaded()
    if (!this.sessionRollupDirty) return
    this.sessionRollupDirty = false
    const target = this.sessionRollupFile
    const hoursObj: Record<string, Record<string, UsageBucket>> = {}
    for (const [hour, entries] of this.sessionRollup.entries()) {
      hoursObj[hour] = Object.fromEntries(entries.entries())
    }
    const payload: PersistedSessionRollupFileV1 = {
      version: 1,
      ledgerStartedAt: this.sessionLedgerStartedAt,
      backfillCompleted: this.sessionBackfillCompleted,
      backfilledSessionIds: [...this.sessionBackfilledIds],
      sessionLastActive: Object.fromEntries(this.sessionLastActive.entries()),
      hours: hoursObj,
    }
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
      case 'model/selection': {
        const tracker = this.planTrackers.get(session)
        if (tracker !== undefined && tracker.active && !tracker.internalSelecting) {
          tracker.userOverrode = true
        }
        return
      }
      case 'session/title': {
        const data = event.data as { readonly title?: unknown }
        if (typeof data.title === 'string' && data.title.trim().length > 0) {
          this.discoveredTitles.set(session.id, data.title.trim())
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
    this.recordUsage(fromProvider, fromModel, CONVERSATION_PURPOSE, { failovers: 1 }, now)
    this.recordSessionUsage(session.id, fromProvider, fromModel, CONVERSATION_PURPOSE, { failovers: 1 }, now)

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

      scope.effect(() => connection.fetch.register({
        path: '/api/models.usageDaily',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          const rawDays = Number(url.searchParams.get('days') ?? '30')
          const rawTz = url.searchParams.get('tzOffset')
          const parsedTz = rawTz === null ? undefined : Number(rawTz)
          const scopeParam = normalizeScope(url.searchParams.get('scope'))
          const report = await this.getDailyUsageReport({
            days: Number.isFinite(rawDays) ? rawDays : 30,
            ...(parsedTz !== undefined && Number.isFinite(parsedTz) ? { tzOffset: parsedTz } : {}),
            scope: scopeParam,
          })
          return jsonResponse(report)
        },
      }), 'model-routing: daily usage route')

      scope.effect(() => connection.fetch.register({
        path: '/api/models.usageBreakdown',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          const rawDays = Number(url.searchParams.get('days') ?? '30')
          const rawTz = url.searchParams.get('tzOffset')
          const parsedTz = rawTz === null ? undefined : Number(rawTz)
          const rawLimit = Number(url.searchParams.get('limit') ?? '50')
          const rawOffset = Number(url.searchParams.get('offset') ?? '0')
          const dateParam = url.searchParams.get('date')
          const qParam = url.searchParams.get('q')
          const workspaceParam = url.searchParams.get('workspaceId')
          const modelParam = url.searchParams.get('model')
          const report = await this.getUsageBreakdown({
            days: Number.isFinite(rawDays) ? rawDays : 30,
            ...(dateParam !== null ? { date: dateParam } : {}),
            ...(parsedTz !== undefined && Number.isFinite(parsedTz) ? { tzOffset: parsedTz } : {}),
            scope: normalizeScope(url.searchParams.get('scope')),
            groupBy: normalizeUsageGroupBy(url.searchParams.get('groupBy')),
            ...(qParam !== null ? { q: qParam } : {}),
            ...(workspaceParam !== null ? { workspaceId: workspaceParam } : {}),
            kind: normalizeUsageKindFilter(url.searchParams.get('kind')),
            ...(modelParam !== null ? { model: modelParam } : {}),
            sort: normalizeUsageSortKey(url.searchParams.get('sort')),
            limit: Number.isFinite(rawLimit) ? rawLimit : 50,
            offset: Number.isFinite(rawOffset) ? rawOffset : 0,
          })
          return jsonResponse(report)
        },
      }), 'model-routing: usage breakdown route')

      scope.effect(() => connection.fetch.register({
        path: '/api/models.usageSessionDetail',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const url = new URL(request.url)
          const sessionId = url.searchParams.get('sessionId')
          if (sessionId === null || sessionId.trim().length === 0) {
            return jsonResponse({ error: 'missing sessionId' }, 400)
          }
          const rawDays = Number(url.searchParams.get('days') ?? '30')
          const rawTz = url.searchParams.get('tzOffset')
          const parsedTz = rawTz === null ? undefined : Number(rawTz)
          const dateParam = url.searchParams.get('date')
          const detail = await this.getSessionUsageDetail({
            sessionId,
            days: Number.isFinite(rawDays) ? rawDays : 30,
            ...(dateParam !== null ? { date: dateParam } : {}),
            ...(parsedTz !== undefined && Number.isFinite(parsedTz) ? { tzOffset: parsedTz } : {}),
          })
          return jsonResponse(detail)
        },
      }), 'model-routing: session usage detail route')
    })
  }
}

export default ModelRoutingService
