/**
 * Session-attributed token usage aggregation, task-to-session grouping (main sessions +
 * subagents + sidechats + scheduled tasks), faceted search/filtering, and lazy per-turn
 * session drill-down helpers shared by {@link ModelRoutingService}.
 * @module @deepseek-ai/dsh-llm-retry/usage-drilldown
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'

/** Sentinel session id used when an external LLM call carries no `sessionId`. */
export const UNATTRIBUTED_SESSION_ID = '__unattributed__'

/** Maximum turns returned in one lazy session drill-down response. */
export const MAX_DETAIL_TURNS = 200

/** Grouping mode supported by `GET /api/models.usageBreakdown`. */
export type UsageGroupBy = 'task' | 'session'

/** Classification tag of one breakdown row. */
export type UsageItemKind = 'schedule' | 'session' | 'subagent' | 'side' | 'unattributed'

/** Kind filter accepted by `GET /api/models.usageBreakdown`. */
export type UsageKindFilter = 'all' | UsageItemKind

/** Sort criterion accepted by `GET /api/models.usageBreakdown`. */
export type UsageSortKey =
  | 'totalTokens'
  | 'inputTokens'
  | 'outputTokens'
  | 'requests'
  | 'cacheHitRate'
  | 'lastActiveAt'

/** Minimal shared counter shape matching `UsageCounters` in `failover.ts`. */
export interface DrilldownUsageCounters {
  readonly requests: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
  readonly totalInputTokens: number
  readonly totalTokens: number
  readonly cacheHitRate: number | null
  readonly failovers: number
}

/** Mutable counter bucket used internally during aggregation. */
export interface MutableUsageBucket {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  failovers: number
}

/** Per-model usage row matching `ModelUsageRow`. */
export interface DrilldownModelUsageRow extends DrilldownUsageCounters {
  readonly provider: string
  readonly model: string
}

/** Per-purpose usage row matching `UsagePurposeRow`. */
export interface DrilldownPurposeUsageRow extends DrilldownUsageCounters {
  readonly purpose: string
  readonly group: 'conversation' | 'auxiliary'
}

/** One individual session contributing to a task or standalone session row. */
export interface UsageLinkedSessionRow extends DrilldownUsageCounters {
  /** Session identifier (or {@link UNATTRIBUTED_SESSION_ID} for calls without a session). */
  readonly sessionId: string
  /** Resolved human-readable title (or truncated session id fallback). */
  readonly title: string
  /** Session origin (`"subagent"`, `"side"`, `"rewind"`, or `null` for ordinary sessions). */
  readonly origin: string | null
  /** Direct parent session id when present in the header. */
  readonly parentSessionId: string | null
  /** Owning workspace id when resolved. */
  readonly workspaceId: string | null
  /** Owning workspace display title when resolved. */
  readonly workspaceTitle: string | null
  /** Linked scheduled task id when targeted by a schedule. */
  readonly scheduleId: string | null
  /** Linked scheduled task title when targeted by a schedule. */
  readonly scheduleTitle: string | null
  /** Whether the session can be opened in the Web UI. */
  readonly openable: boolean
  /** Latest observed activity timestamp (epoch ms) within the ledger, or `null`. */
  readonly lastActiveAt: number | null
  /** Per-model totals for this session in the queried window, sorted by `totalTokens` descending. */
  readonly models: readonly DrilldownModelUsageRow[]
  /** Per-purpose totals for this session in the queried window, sorted by `totalTokens` descending. */
  readonly purposes: readonly DrilldownPurposeUsageRow[]
}

/** One task-grouped or session-level row returned by `GET /api/models.usageBreakdown`. */
export interface UsageBreakdownItem extends DrilldownUsageCounters {
  /** Stable row key (`schedule:<id>`, `session:<id>`, `<sessionId>`, or `__unattributed__`). */
  readonly id: string
  /** Classification of this row. */
  readonly groupKind: UsageItemKind
  /** Display title (schedule title, root session title, or session title). */
  readonly title: string
  /** Primary session id opened when clicking "Open session", or `null`. */
  readonly primarySessionId: string | null
  /** Whether `primarySessionId` can currently be opened in the Web UI. */
  readonly primarySessionOpenable: boolean
  /** Owning workspace id when resolved. */
  readonly workspaceId: string | null
  /** Owning workspace display title when resolved. */
  readonly workspaceTitle: string | null
  /** Canonical workspace directory path when resolved. */
  readonly workspacePath: string | null
  /** Linked scheduled task id when this row represents or belongs to a schedule. */
  readonly scheduleId: string | null
  /** Linked scheduled task title when present. */
  readonly scheduleTitle: string | null
  /** Linked scheduled task lifecycle status when present. */
  readonly scheduleStatus: 'active' | 'paused' | 'ended' | null
  /** Session origin for session-level rows, or `null`. */
  readonly origin: string | null
  /** Direct parent session id when present. */
  readonly parentSessionId: string | null
  /** Number of distinct sessions rolled up into this row. */
  readonly sessionCount: number
  /** Number of subagent child sessions rolled up into this row. */
  readonly subagentCount: number
  /** Number of sidechat sessions rolled up into this row. */
  readonly sidechatCount: number
  /** Most recent activity timestamp (epoch ms) across constituent sessions, or `null`. */
  readonly lastActiveAt: number | null
  /** Per-model breakdown sorted by `totalTokens` descending. */
  readonly models: readonly DrilldownModelUsageRow[]
  /** Per-purpose breakdown sorted by `totalTokens` descending. */
  readonly purposes: readonly DrilldownPurposeUsageRow[]
  /** Constituent sessions sorted by `totalTokens` descending. */
  readonly sessions: readonly UsageLinkedSessionRow[]
}

/** One filter dropdown option with matching counts and token volume. */
export interface UsageBreakdownFacetOption {
  readonly id: string
  readonly label: string
  readonly count: number
  readonly totalTokens: number
}

/** Available filter facets computed across the selected time window and scope. */
export interface UsageBreakdownFacets {
  readonly workspaces: readonly UsageBreakdownFacetOption[]
  readonly models: readonly UsageBreakdownFacetOption[]
  readonly kinds: readonly UsageBreakdownFacetOption[]
}

/** Query parameters accepted by {@link ModelRoutingService.getUsageBreakdown}. */
export interface UsageBreakdownQueryOptions {
  /** Trailing window length in local calendar days (`1..90`, defaults to `30`). */
  readonly days?: number
  /** Optional single local calendar day (`YYYY-MM-DD`) narrowing results to that date. */
  readonly date?: string
  /** Timezone offset in minutes (`Date.prototype.getTimezoneOffset()` sign). */
  readonly tzOffset?: number
  /** Call scope filter (`"all"`, `"conversation"`, or `"auxiliary"`). */
  readonly scope?: 'all' | 'conversation' | 'auxiliary'
  /** Grouping mode (`"task"` rolls up subagents/sidechats/schedules; `"session"` lists individual sessions). */
  readonly groupBy?: UsageGroupBy
  /** Free-text search query matching titles, session ids, schedule names, workspaces, and models. */
  readonly q?: string
  /** Optional workspace id filter. */
  readonly workspaceId?: string
  /** Optional row kind filter (`"all"`, `"schedule"`, `"session"`, `"subagent"`, `"side"`, `"unattributed"`). */
  readonly kind?: UsageKindFilter
  /** Optional `provider/model` route filter. */
  readonly model?: string
  /** Sort metric (defaults to `"totalTokens"`). */
  readonly sort?: UsageSortKey
  /** Maximum rows returned per page (`1..200`, defaults to `50`). */
  readonly limit?: number
  /** Pagination offset (`>= 0`, defaults to `0`). */
  readonly offset?: number
  /** Optional clock override for deterministic tests. */
  readonly now?: number
}

/** Full searchable task/session breakdown report served by `GET /api/models.usageBreakdown`. */
export interface UsageBreakdownReport {
  readonly days: number
  readonly date: string | null
  readonly scope: 'all' | 'conversation' | 'auxiliary'
  readonly tzOffset: number
  readonly todayKey: string
  readonly groupBy: UsageGroupBy
  readonly sort: UsageSortKey
  readonly backfillStatus: 'idle' | 'running' | 'completed'
  /** Total rows in the time window before applying search/facet filters. */
  readonly totalCount: number
  /** Total rows matching the active search and facet filters (before pagination). */
  readonly matchedCount: number
  readonly limit: number
  readonly offset: number
  /** Aggregated token counters across all `matchedCount` rows. */
  readonly filteredTotals: DrilldownUsageCounters
  /** Filter facet options computed over the time window and scope. */
  readonly facets: UsageBreakdownFacets
  /** Paginated result rows. */
  readonly items: readonly UsageBreakdownItem[]
}

/** One conversation turn's token and tool-activity breakdown inside a session. */
export interface UsageTurnDetailRow extends DrilldownUsageCounters {
  readonly turn: number
  readonly startedAt: number | null
  readonly promptPreview: string
  readonly steps: number
  readonly toolCalls: number
  readonly models: readonly DrilldownModelUsageRow[]
}

/** Query parameters accepted by {@link ModelRoutingService.getSessionUsageDetail}. */
export interface UsageSessionDetailQueryOptions {
  /** Target session id to inspect. */
  readonly sessionId: string
  /** Trailing window length in local calendar days (`1..90`, defaults to `30`). */
  readonly days?: number
  /** Optional single local calendar day (`YYYY-MM-DD`) narrowing turn rows. */
  readonly date?: string
  /** Timezone offset in minutes (`Date.prototype.getTimezoneOffset()` sign). */
  readonly tzOffset?: number
  /** Optional clock override for deterministic tests. */
  readonly now?: number
}

/** Lazy per-session turn-level breakdown served by `GET /api/models.usageSessionDetail`. */
export interface UsageSessionDetailReport {
  readonly sessionId: string
  readonly title: string
  readonly origin: string | null
  readonly parentSessionId: string | null
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly scheduleId: string | null
  readonly scheduleTitle: string | null
  readonly scheduleStatus: 'active' | 'paused' | 'ended' | null
  readonly openable: boolean
  /** Whether persisted turn events were readable for this session. */
  readonly available: boolean
  readonly days: number
  readonly date: string | null
  readonly tzOffset: number
  /** True when the session had more matching turns than {@link MAX_DETAIL_TURNS}. */
  readonly truncated: boolean
  readonly turns: readonly UsageTurnDetailRow[]
  readonly byModel: readonly DrilldownModelUsageRow[]
  readonly byPurpose: readonly DrilldownPurposeUsageRow[]
  readonly totals: DrilldownUsageCounters
}

/** Resolved metadata for one session id gathered from host registries. */
export interface ResolvedSessionMeta {
  readonly sessionId: string
  readonly title: string
  readonly origin: string | null
  readonly parentSessionId: string | null
  readonly cwd: string | null
  readonly createdAt: number | null
  readonly workspaceId: string | null
  readonly workspaceTitle: string | null
  readonly workspacePath: string | null
  readonly scheduleId: string | null
  readonly scheduleTitle: string | null
  readonly scheduleStatus: 'active' | 'paused' | 'ended' | null
  readonly openable: boolean
}

/** Resolved metadata for one scheduled task gathered from `ctx.schedule`. */
export interface ResolvedScheduleMeta {
  readonly id: string
  readonly title: string
  readonly status: 'active' | 'paused' | 'ended'
}

/** Aggregated raw usage for one session within a queried time window. */
export interface SessionWindowAggregate {
  readonly sessionId: string
  readonly bucket: MutableUsageBucket
  readonly models: Map<string, MutableUsageBucket>
  readonly purposes: Map<string, MutableUsageBucket>
  readonly lastActiveAt: number | null
}

/** Persisted `usage-sessions.json` v1 file structure. */
export interface PersistedSessionRollupFileV1 {
  readonly version: 1
  readonly ledgerStartedAt: number
  readonly backfillCompleted: boolean
  readonly backfilledSessionIds: readonly string[]
  readonly sessionLastActive: Record<string, number>
  readonly hours: Record<string, Record<string, MutableUsageBucket>>
}

const CONVERSATION_PURPOSE = 'conversation'
const MS_PER_MINUTE = 60_000
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u

function finiteNonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Create a zeroed mutable usage bucket.
 * @returns fresh empty {@link MutableUsageBucket}.
 */
export function createEmptyUsageBucket(): MutableUsageBucket {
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

/**
 * Add partial usage deltas into an accumulator bucket.
 * @param target - accumulator mutated in place.
 * @param delta - non-negative counter increments.
 */
export function mergeUsageBucket(target: MutableUsageBucket, delta: Partial<MutableUsageBucket>): void {
  target.requests += finiteNonNeg(delta.requests)
  target.inputTokens += finiteNonNeg(delta.inputTokens)
  target.outputTokens += finiteNonNeg(delta.outputTokens)
  target.cacheReadTokens += finiteNonNeg(delta.cacheReadTokens)
  target.cacheWriteTokens += finiteNonNeg(delta.cacheWriteTokens)
  target.reasoningTokens += finiteNonNeg(delta.reasoningTokens)
  target.failovers += finiteNonNeg(delta.failovers)
}

/**
 * Compute canonical disjoint token totals and prompt cache hit rate from a mutable bucket.
 * @param bucket - raw counter bucket.
 * @returns finalized {@link DrilldownUsageCounters}.
 */
export function finalizeUsageBucket(bucket: MutableUsageBucket): DrilldownUsageCounters {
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

/**
 * Normalize an optional session id to a safe ledger key (falling back to {@link UNATTRIBUTED_SESSION_ID}).
 * @param rawSessionId - raw session id from `GenerateOptions` or persistence.
 * @returns clean non-empty session id key free of NUL separators.
 */
export function normalizeUsageSessionId(rawSessionId: unknown): string {
  if (typeof rawSessionId !== 'string') return UNATTRIBUTED_SESSION_ID
  const cleaned = rawSessionId.replaceAll('\0', '').trim()
  return cleaned.length > 0 ? cleaned : UNATTRIBUTED_SESSION_ID
}

/**
 * Build a composite session ledger bucket key.
 * @param sessionId - normalized session id.
 * @param provider - LLM provider id.
 * @param model - LLM model id.
 * @param purpose - normalized call purpose.
 * @returns NUL-delimited ledger key.
 */
export function sessionBucketKey(sessionId: string, provider: string, model: string, purpose: string): string {
  const safeSession = normalizeUsageSessionId(sessionId)
  const safePurpose = purpose.trim().length > 0 ? purpose.trim() : CONVERSATION_PURPOSE
  return `${safeSession}\0${provider}\0${model}\0${safePurpose}`
}

/**
 * Parse a NUL-delimited session ledger bucket key.
 * @param key - stored ledger key.
 * @returns parsed tuple, or `undefined` when malformed.
 */
export function parseSessionBucketKey(key: string): {
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly purpose: string
} | undefined {
  const parts = key.split('\0')
  if (parts.length !== 4) return undefined
  const [sessionId, provider, model, purpose] = parts
  if (!sessionId || !provider || !model || !purpose) return undefined
  return { sessionId, provider, model, purpose }
}

/**
 * Normalize a grouping parameter to `"task"` or `"session"`.
 * @param raw - untrusted query string value.
 * @returns validated {@link UsageGroupBy}.
 */
export function normalizeUsageGroupBy(raw: unknown): UsageGroupBy {
  return raw === 'session' ? 'session' : 'task'
}

/**
 * Normalize a kind filter parameter.
 * @param raw - untrusted query string value.
 * @returns validated {@link UsageKindFilter}.
 */
export function normalizeUsageKindFilter(raw: unknown): UsageKindFilter {
  if (
    raw === 'schedule'
    || raw === 'session'
    || raw === 'subagent'
    || raw === 'side'
    || raw === 'unattributed'
  ) {
    return raw
  }
  return 'all'
}

/**
 * Normalize a sort key parameter.
 * @param raw - untrusted query string value.
 * @returns validated {@link UsageSortKey}.
 */
export function normalizeUsageSortKey(raw: unknown): UsageSortKey {
  if (
    raw === 'inputTokens'
    || raw === 'outputTokens'
    || raw === 'requests'
    || raw === 'cacheHitRate'
    || raw === 'lastActiveAt'
  ) {
    return raw
  }
  return 'totalTokens'
}

/**
 * Validate an optional `YYYY-MM-DD` date key parameter.
 * @param raw - untrusted query string value.
 * @returns valid date key, or `null` when absent or invalid.
 */
export function normalizeOptionalDateKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return DATE_KEY_RE.test(trimmed) ? trimmed : null
}

function modelPairKey(provider: string, model: string): string {
  return `${provider}\0${model}`
}

function parseModelPairKey(key: string): { readonly provider: string; readonly model: string } | undefined {
  const sep = key.indexOf('\0')
  if (sep <= 0 || sep === key.length - 1) return undefined
  return { provider: key.slice(0, sep), model: key.slice(sep + 1) }
}

function sortModelRows(map: ReadonlyMap<string, MutableUsageBucket>): DrilldownModelUsageRow[] {
  const rows: DrilldownModelUsageRow[] = []
  for (const [key, bucket] of map.entries()) {
    const parsed = parseModelPairKey(key)
    if (parsed === undefined) continue
    rows.push({
      provider: parsed.provider,
      model: parsed.model,
      ...finalizeUsageBucket(bucket),
    })
  }
  rows.sort((a, b) => (
    b.totalTokens - a.totalTokens
    || b.requests - a.requests
    || a.provider.localeCompare(b.provider)
    || a.model.localeCompare(b.model)
  ))
  return rows
}

function sortPurposeRows(map: ReadonlyMap<string, MutableUsageBucket>): DrilldownPurposeUsageRow[] {
  const rows: DrilldownPurposeUsageRow[] = []
  for (const [purpose, bucket] of map.entries()) {
    rows.push({
      purpose,
      group: purpose === CONVERSATION_PURPOSE ? 'conversation' : 'auxiliary',
      ...finalizeUsageBucket(bucket),
    })
  }
  rows.sort((a, b) => (
    b.totalTokens - a.totalTokens
    || b.requests - a.requests
    || a.purpose.localeCompare(b.purpose)
  ))
  return rows
}

function fallbackSessionTitle(sessionId: string): string {
  if (sessionId === UNATTRIBUTED_SESSION_ID) return 'Unattributed'
  return sessionId.length > 20 ? `${sessionId.slice(0, 8)}…${sessionId.slice(-6)}` : sessionId
}

function classifySingleSessionKind(meta: ResolvedSessionMeta): UsageItemKind {
  if (meta.sessionId === UNATTRIBUTED_SESSION_ID) return 'unattributed'
  if (meta.origin === 'subagent') return 'subagent'
  if (meta.origin === 'side') return 'side'
  if (meta.scheduleId !== null) return 'schedule'
  return 'session'
}

function resolveRootSessionId(
  sessionId: string,
  metaMap: ReadonlyMap<string, ResolvedSessionMeta>,
): string {
  let current = sessionId
  const visited = new Set<string>([current])
  while (true) {
    const meta = metaMap.get(current)
    if (meta === undefined) return current
    if (meta.origin !== 'subagent' && meta.origin !== 'side') return current
    const parent = meta.parentSessionId
    if (parent === null || parent.length === 0 || visited.has(parent)) return current
    visited.add(parent)
    current = parent
  }
}

function buildDefaultMeta(sessionId: string): ResolvedSessionMeta {
  return {
    sessionId,
    title: fallbackSessionTitle(sessionId),
    origin: null,
    parentSessionId: null,
    cwd: null,
    createdAt: null,
    workspaceId: null,
    workspaceTitle: null,
    workspacePath: null,
    scheduleId: null,
    scheduleTitle: null,
    scheduleStatus: null,
    openable: false,
  }
}

function matchesItemKind(item: UsageBreakdownItem, filter: UsageKindFilter): boolean {
  if (filter === 'all') return true
  if (item.groupKind === filter) return true
  if (filter === 'subagent' && item.subagentCount > 0) return true
  if (filter === 'side' && item.sidechatCount > 0) return true
  return false
}

function matchesSearchTokens(item: UsageBreakdownItem, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const parts: string[] = [
    item.title,
    item.id,
    item.primarySessionId ?? '',
    item.workspaceTitle ?? '',
    item.workspacePath ?? '',
    item.scheduleTitle ?? '',
    item.scheduleId ?? '',
    item.groupKind,
  ]
  for (const modelRow of item.models) {
    parts.push(modelRow.provider, modelRow.model, `${modelRow.provider}/${modelRow.model}`)
  }
  for (const session of item.sessions) {
    parts.push(session.title, session.sessionId)
    if (session.scheduleTitle !== null) parts.push(session.scheduleTitle)
    if (session.workspaceTitle !== null) parts.push(session.workspaceTitle)
  }
  const haystack = parts.join(' ').toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

function compareBreakdownItems(a: UsageBreakdownItem, b: UsageBreakdownItem, sort: UsageSortKey): number {
  let primary = 0
  switch (sort) {
    case 'inputTokens':
      primary = b.inputTokens - a.inputTokens
      break
    case 'outputTokens':
      primary = b.outputTokens - a.outputTokens
      break
    case 'requests':
      primary = b.requests - a.requests
      break
    case 'cacheHitRate':
      primary = (b.cacheHitRate ?? -1) - (a.cacheHitRate ?? -1)
      break
    case 'lastActiveAt':
      primary = (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)
      break
    case 'totalTokens':
    default:
      primary = b.totalTokens - a.totalTokens
      break
  }
  return (
    primary
    || (b.totalTokens - a.totalTokens)
    || ((b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
    || a.id.localeCompare(b.id)
  )
}

/**
 * Assemble task-grouped or session-level breakdown items, facets, filtered totals,
 * and paginated results from per-session window aggregates and resolved metadata.
 * @param params - window aggregates, metadata lookup, and query filters.
 * @returns complete {@link UsageBreakdownReport}.
 */
export function buildUsageBreakdownReport(params: {
  readonly days: number
  readonly date: string | null
  readonly scope: 'all' | 'conversation' | 'auxiliary'
  readonly tzOffset: number
  readonly todayKey: string
  readonly groupBy: UsageGroupBy
  readonly sort: UsageSortKey
  readonly backfillStatus: 'idle' | 'running' | 'completed'
  readonly q: string
  readonly workspaceId: string | null
  readonly kind: UsageKindFilter
  readonly model: string | null
  readonly limit: number
  readonly offset: number
  readonly aggregates: ReadonlyMap<string, SessionWindowAggregate>
  readonly metaBySession: ReadonlyMap<string, ResolvedSessionMeta>
  readonly schedulesById: ReadonlyMap<string, ResolvedScheduleMeta>
}): UsageBreakdownReport {
  interface GroupAccumulator {
    readonly id: string
    readonly groupKind: UsageItemKind
    readonly title: string
    readonly workspaceId: string | null
    readonly workspaceTitle: string | null
    readonly workspacePath: string | null
    readonly scheduleId: string | null
    readonly scheduleTitle: string | null
    readonly scheduleStatus: 'active' | 'paused' | 'ended' | null
    readonly origin: string | null
    readonly parentSessionId: string | null
    readonly bucket: MutableUsageBucket
    readonly models: Map<string, MutableUsageBucket>
    readonly purposes: Map<string, MutableUsageBucket>
    readonly sessions: UsageLinkedSessionRow[]
    subagentCount: number
    sidechatCount: number
    lastActiveAt: number | null
  }

  const groups = new Map<string, GroupAccumulator>()

  for (const agg of params.aggregates.values()) {
    const meta = params.metaBySession.get(agg.sessionId) ?? buildDefaultMeta(agg.sessionId)
    const sessionRow: UsageLinkedSessionRow = {
      sessionId: agg.sessionId,
      title: meta.title,
      origin: meta.origin,
      parentSessionId: meta.parentSessionId,
      workspaceId: meta.workspaceId,
      workspaceTitle: meta.workspaceTitle,
      scheduleId: meta.scheduleId,
      scheduleTitle: meta.scheduleTitle,
      openable: meta.openable,
      lastActiveAt: agg.lastActiveAt ?? meta.createdAt,
      ...finalizeUsageBucket(agg.bucket),
      models: sortModelRows(agg.models),
      purposes: sortPurposeRows(agg.purposes),
    }

    let groupKey: string
    let groupKind: UsageItemKind
    let title: string
    let workspaceId = meta.workspaceId
    let workspaceTitle = meta.workspaceTitle
    let workspacePath = meta.workspacePath
    let scheduleId = meta.scheduleId
    let scheduleTitle = meta.scheduleTitle
    let scheduleStatus = meta.scheduleStatus
    let origin = meta.origin
    let parentSessionId = meta.parentSessionId

    if (params.groupBy === 'session') {
      groupKey = agg.sessionId
      groupKind = classifySingleSessionKind(meta)
      title = meta.title
    } else if (agg.sessionId === UNATTRIBUTED_SESSION_ID) {
      groupKey = UNATTRIBUTED_SESSION_ID
      groupKind = 'unattributed'
      title = meta.title
    } else {
      const rootId = resolveRootSessionId(agg.sessionId, params.metaBySession)
      const rootMeta = params.metaBySession.get(rootId) ?? buildDefaultMeta(rootId)
      const effectiveScheduleId = rootMeta.scheduleId ?? meta.scheduleId
      const resolvedSchedule = effectiveScheduleId === null
        ? undefined
        : params.schedulesById.get(effectiveScheduleId)

      if (effectiveScheduleId !== null) {
        groupKey = `schedule:${effectiveScheduleId}`
        groupKind = 'schedule'
        title = resolvedSchedule?.title ?? rootMeta.scheduleTitle ?? meta.scheduleTitle ?? rootMeta.title
        scheduleId = effectiveScheduleId
        scheduleTitle = title
        scheduleStatus = resolvedSchedule?.status ?? rootMeta.scheduleStatus ?? meta.scheduleStatus
        workspaceId = rootMeta.workspaceId ?? meta.workspaceId
        workspaceTitle = rootMeta.workspaceTitle ?? meta.workspaceTitle
        workspacePath = rootMeta.workspacePath ?? meta.workspacePath
        origin = null
        parentSessionId = null
      } else {
        groupKey = `session:${rootId}`
        groupKind = classifySingleSessionKind(rootMeta)
        title = rootMeta.title
        workspaceId = rootMeta.workspaceId ?? meta.workspaceId
        workspaceTitle = rootMeta.workspaceTitle ?? meta.workspaceTitle
        workspacePath = rootMeta.workspacePath ?? meta.workspacePath
        scheduleId = null
        scheduleTitle = null
        scheduleStatus = null
        origin = rootMeta.origin
        parentSessionId = rootMeta.parentSessionId
      }
    }

    let acc = groups.get(groupKey)
    if (acc === undefined) {
      acc = {
        id: groupKey,
        groupKind,
        title,
        workspaceId,
        workspaceTitle,
        workspacePath,
        scheduleId,
        scheduleTitle,
        scheduleStatus,
        origin,
        parentSessionId,
        bucket: createEmptyUsageBucket(),
        models: new Map(),
        purposes: new Map(),
        sessions: [],
        subagentCount: 0,
        sidechatCount: 0,
        lastActiveAt: null,
      }
      groups.set(groupKey, acc)
    }

    mergeUsageBucket(acc.bucket, agg.bucket)
    for (const [modelKey, bucket] of agg.models.entries()) {
      let existing = acc.models.get(modelKey)
      if (existing === undefined) {
        existing = createEmptyUsageBucket()
        acc.models.set(modelKey, existing)
      }
      mergeUsageBucket(existing, bucket)
    }
    for (const [purpose, bucket] of agg.purposes.entries()) {
      let existing = acc.purposes.get(purpose)
      if (existing === undefined) {
        existing = createEmptyUsageBucket()
        acc.purposes.set(purpose, existing)
      }
      mergeUsageBucket(existing, bucket)
    }

    acc.sessions.push(sessionRow)
    if (meta.origin === 'subagent') acc.subagentCount += 1
    if (meta.origin === 'side') acc.sidechatCount += 1
    if (sessionRow.lastActiveAt !== null && (acc.lastActiveAt === null || sessionRow.lastActiveAt > acc.lastActiveAt)) {
      acc.lastActiveAt = sessionRow.lastActiveAt
    }
  }

  const allItems: UsageBreakdownItem[] = []
  for (const acc of groups.values()) {
    acc.sessions.sort((a, b) => (
      b.totalTokens - a.totalTokens
      || (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)
      || a.sessionId.localeCompare(b.sessionId)
    ))

    const rootCandidate = acc.sessions.find(s => s.origin !== 'subagent' && s.origin !== 'side' && s.openable)
      ?? acc.sessions.find(s => s.openable)
      ?? acc.sessions[0]
    const primarySessionId = rootCandidate === undefined || rootCandidate.sessionId === UNATTRIBUTED_SESSION_ID
      ? null
      : rootCandidate.sessionId
    const primarySessionOpenable = rootCandidate?.openable === true

    const fallbackWorkspace = acc.workspaceId === null
      ? acc.sessions.find(s => s.workspaceId !== null)
      : undefined

    allItems.push({
      id: acc.id,
      groupKind: acc.groupKind,
      title: acc.title,
      primarySessionId,
      primarySessionOpenable,
      workspaceId: acc.workspaceId ?? fallbackWorkspace?.workspaceId ?? null,
      workspaceTitle: acc.workspaceTitle ?? fallbackWorkspace?.workspaceTitle ?? null,
      workspacePath: acc.workspacePath,
      scheduleId: acc.scheduleId,
      scheduleTitle: acc.scheduleTitle,
      scheduleStatus: acc.scheduleStatus,
      origin: acc.origin,
      parentSessionId: acc.parentSessionId,
      sessionCount: acc.sessions.length,
      subagentCount: acc.subagentCount,
      sidechatCount: acc.sidechatCount,
      lastActiveAt: acc.lastActiveAt,
      ...finalizeUsageBucket(acc.bucket),
      models: sortModelRows(acc.models),
      purposes: sortPurposeRows(acc.purposes),
      sessions: acc.sessions,
    })
  }

  // Build filter facets across the entire time window before user search/facet narrowing.
  const workspaceFacets = new Map<string, { label: string; count: number; totalTokens: number }>()
  const modelFacets = new Map<string, { label: string; count: number; totalTokens: number }>()
  const kindFacets = new Map<UsageItemKind, { count: number; totalTokens: number }>()

  for (const item of allItems) {
    if (item.workspaceId !== null) {
      const existing = workspaceFacets.get(item.workspaceId)
      if (existing === undefined) {
        workspaceFacets.set(item.workspaceId, {
          label: item.workspaceTitle ?? item.workspaceId,
          count: 1,
          totalTokens: item.totalTokens,
        })
      } else {
        existing.count += 1
        existing.totalTokens += item.totalTokens
      }
    }
    for (const modelRow of item.models) {
      const key = `${modelRow.provider}/${modelRow.model}`
      const existing = modelFacets.get(key)
      if (existing === undefined) {
        modelFacets.set(key, { label: key, count: 1, totalTokens: modelRow.totalTokens })
      } else {
        existing.count += 1
        existing.totalTokens += modelRow.totalTokens
      }
    }
    const kindEntry = kindFacets.get(item.groupKind)
    if (kindEntry === undefined) {
      kindFacets.set(item.groupKind, { count: 1, totalTokens: item.totalTokens })
    } else {
      kindEntry.count += 1
      kindEntry.totalTokens += item.totalTokens
    }
  }

  const toFacetList = (map: ReadonlyMap<string, { label: string; count: number; totalTokens: number }>): UsageBreakdownFacetOption[] => (
    [...map.entries()]
      .map(([id, value]) => ({ id, label: value.label, count: value.count, totalTokens: value.totalTokens }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.count - a.count || a.label.localeCompare(b.label))
  )

  const facets: UsageBreakdownFacets = {
    workspaces: toFacetList(workspaceFacets),
    models: toFacetList(modelFacets),
    kinds: [...kindFacets.entries()]
      .map(([kind, value]) => ({ id: kind, label: kind, count: value.count, totalTokens: value.totalTokens }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.count - a.count || a.id.localeCompare(b.id)),
  }

  const queryTokens = params.q
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(token => token.length > 0)

  const matched = allItems.filter((item) => {
    if (params.workspaceId !== null && item.workspaceId !== params.workspaceId) return false
    if (!matchesItemKind(item, params.kind)) return false
    if (params.model !== null && !item.models.some(m => `${m.provider}/${m.model}` === params.model)) {
      return false
    }
    return matchesSearchTokens(item, queryTokens)
  })

  matched.sort((a, b) => compareBreakdownItems(a, b, params.sort))

  const filteredBucket = createEmptyUsageBucket()
  for (const item of matched) {
    mergeUsageBucket(filteredBucket, item)
  }

  const safeOffset = Math.max(0, Math.floor(params.offset))
  const safeLimit = Math.min(200, Math.max(1, Math.floor(params.limit)))
  const pagedItems = matched.slice(safeOffset, safeOffset + safeLimit)

  return {
    days: params.days,
    date: params.date,
    scope: params.scope,
    tzOffset: params.tzOffset,
    todayKey: params.todayKey,
    groupBy: params.groupBy,
    sort: params.sort,
    backfillStatus: params.backfillStatus,
    totalCount: allItems.length,
    matchedCount: matched.length,
    limit: safeLimit,
    offset: safeOffset,
    filteredTotals: finalizeUsageBucket(filteredBucket),
    facets,
    items: pagedItems,
  }
}

function localDateKeyForEpoch(epochMs: number, tzOffsetMinutes: number): string {
  return new Date(epochMs - tzOffsetMinutes * MS_PER_MINUTE).toISOString().slice(0, 10)
}

function extractPromptPreview(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const typed = block as { readonly type?: unknown; readonly text?: unknown }
    if (typed.type === 'text' && typeof typed.text === 'string' && typed.text.trim().length > 0) {
      parts.push(typed.text.trim())
    }
  }
  const merged = parts.join(' ').replace(/\s+/gu, ' ').trim()
  return merged.length > 120 ? `${merged.slice(0, 119)}…` : merged
}

function countToolCalls(content: unknown): number {
  if (!Array.isArray(content)) return 0
  let count = 0
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { readonly type?: unknown }).type === 'tool-call') {
      count += 1
    }
  }
  return count
}

/**
 * Extract chronological per-turn usage details from raw session events (post-`inheritedEventCount`).
 * @param events - raw persisted session events starting from `inheritedEventCount`.
 * @param startKey - inclusive local start date (`YYYY-MM-DD`).
 * @param endKey - inclusive local end date (`YYYY-MM-DD`).
 * @param tzOffset - local timezone offset in minutes (`Date.prototype.getTimezoneOffset()` sign).
 * @returns bounded turn list and truncation flag.
 */
export function extractSessionTurnDetails(
  events: readonly unknown[],
  startKey: string,
  endKey: string,
  tzOffset: number,
): { readonly turns: readonly UsageTurnDetailRow[]; readonly truncated: boolean } {
  interface TurnAcc {
    readonly turn: number
    startedAt: number | null
    promptPreview: string
    steps: number
    toolCalls: number
    readonly bucket: MutableUsageBucket
    readonly models: Map<string, MutableUsageBucket>
  }

  const turns = new Map<number, TurnAcc>()
  let currentTurn = 0

  const getOrCreateTurn = (turnNum: number): TurnAcc => {
    let acc = turns.get(turnNum)
    if (acc === undefined) {
      acc = {
        turn: turnNum,
        startedAt: null,
        promptPreview: '',
        steps: 0,
        toolCalls: 0,
        bucket: createEmptyUsageBucket(),
        models: new Map(),
      }
      turns.set(turnNum, acc)
    }
    return acc
  }

  for (const rawEvent of events) {
    if (rawEvent === null || typeof rawEvent !== 'object') continue
    const ev = rawEvent as {
      readonly type?: unknown
      readonly time?: unknown
      readonly data?: Record<string, unknown>
    }
    const evTime = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : null

    if (ev.type === 'turn/start') {
      const explicitTurn = typeof ev.data?.turn === 'number' && Number.isFinite(ev.data.turn)
        ? Math.max(1, Math.trunc(ev.data.turn))
        : currentTurn + 1
      currentTurn = explicitTurn
      const acc = getOrCreateTurn(currentTurn)
      if (acc.startedAt === null && evTime !== null) acc.startedAt = evTime
      continue
    }

    if (ev.type === 'user/message') {
      const source = ev.data?.source as { readonly kind?: unknown } | undefined
      const kind = typeof source?.kind === 'string' ? source.kind : undefined
      if (kind !== 'tool' && kind !== 'runtime-context' && kind !== 'system') {
        if (currentTurn === 0) currentTurn = 1
        const acc = getOrCreateTurn(currentTurn)
        if (acc.startedAt === null && evTime !== null) acc.startedAt = evTime
        if (acc.promptPreview.length === 0) {
          acc.promptPreview = extractPromptPreview(ev.data?.content)
        }
      }
      continue
    }

    if (ev.type !== 'assistant/message') continue
    if (evTime === null) continue
    const evDateKey = localDateKeyForEpoch(evTime, tzOffset)
    if (evDateKey < startKey || evDateKey > endKey) continue

    const message = ev.data?.message as {
      readonly source?: { readonly provider?: unknown; readonly model?: unknown }
      readonly content?: unknown
    } | undefined
    const rawUsage = ev.data?.usage
    if (rawUsage === undefined || rawUsage === null || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
      continue
    }
    const usage = rawUsage as Partial<TokenUsage>
    const provider = typeof message?.source?.provider === 'string' && message.source.provider.length > 0
      ? message.source.provider
      : 'unknown'
    const model = typeof message?.source?.model === 'string' && message.source.model.length > 0
      ? message.source.model
      : 'unknown'

    if (currentTurn === 0) currentTurn = 1
    const acc = getOrCreateTurn(currentTurn)
    if (acc.startedAt === null || evTime < acc.startedAt) acc.startedAt = evTime
    acc.steps += 1
    acc.toolCalls += countToolCalls(message?.content)

    const delta: Partial<MutableUsageBucket> = {
      requests: 1,
      inputTokens: finiteNonNeg(usage.inputTokens),
      outputTokens: finiteNonNeg(usage.outputTokens),
      cacheReadTokens: finiteNonNeg(usage.cacheReadTokens),
      cacheWriteTokens: finiteNonNeg(usage.cacheWriteTokens),
      reasoningTokens: finiteNonNeg(usage.reasoningTokens),
    }
    mergeUsageBucket(acc.bucket, delta)

    const key = modelPairKey(provider, model)
    let modelAcc = acc.models.get(key)
    if (modelAcc === undefined) {
      modelAcc = createEmptyUsageBucket()
      acc.models.set(key, modelAcc)
    }
    mergeUsageBucket(modelAcc, delta)
  }

  const allRows: UsageTurnDetailRow[] = [...turns.values()]
    .filter(acc => acc.bucket.requests > 0)
    .sort((a, b) => a.turn - b.turn)
    .map(acc => ({
      turn: acc.turn,
      startedAt: acc.startedAt,
      promptPreview: acc.promptPreview,
      steps: acc.steps,
      toolCalls: acc.toolCalls,
      ...finalizeUsageBucket(acc.bucket),
      models: sortModelRows(acc.models),
    }))

  const truncated = allRows.length > MAX_DETAIL_TURNS
  return {
    turns: truncated ? allRows.slice(allRows.length - MAX_DETAIL_TURNS) : allRows,
    truncated,
  }
}

/**
 * Re-export helper converting model map to sorted rows for session detail composition.
 * @param map - model bucket map keyed by `provider\0model`.
 * @returns sorted {@link DrilldownModelUsageRow} array.
 */
export function finalizeModelMap(map: ReadonlyMap<string, MutableUsageBucket>): DrilldownModelUsageRow[] {
  return sortModelRows(map)
}

/**
 * Re-export helper converting purpose map to sorted rows for session detail composition.
 * @param map - purpose bucket map keyed by purpose name.
 * @returns sorted {@link DrilldownPurposeUsageRow} array.
 */
export function finalizePurposeMap(map: ReadonlyMap<string, MutableUsageBucket>): DrilldownPurposeUsageRow[] {
  return sortPurposeRows(map)
}
