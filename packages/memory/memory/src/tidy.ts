/**
 * On-demand human-reviewed Memory Tidy engine (Stage 1 deterministic lexical/dedup/conflict/stale
 * clustering + Stage 2 optional `ctx.auxiliaryModel` consolidation) and authenticated HTTP routes.
 *
 * Tidy NEVER mutates or deletes memories automatically: `analyzeMemoryTidy` only returns
 * reviewable proposals, and `applyMemoryTidyDecisions` applies solely the user-confirmed actions.
 *
 * @module @deepseek-ai/dsh-memory/tidy
 */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { containsSensitiveSecret, deduplicationKey, sameMemoryScope } from './domain.ts'
import { tokenizeForRelevance } from './selector.ts'
import type { MemoryId, MemoryRecord, MemoryScope, MemoryUpdatePatch } from './types.ts'

/** Authenticated POST route running on-demand Memory Tidy analysis. */
export const MEMORY_TIDY_ANALYZE_PATH = '/api/memory.tidyAnalyze'

/** Authenticated POST route applying user-confirmed Memory Tidy decisions. */
export const MEMORY_TIDY_APPLY_PATH = '/api/memory.tidyApply'

/** Kind of human-reviewable cleanup proposal produced by Memory Tidy. */
export type MemoryTidyProposalKind = 'merge' | 'conflict' | 'archive'

/** One reviewable proposal presented in the Memory Tidy modal. */
export interface MemoryTidyProposal {
  readonly id: string
  readonly kind: MemoryTidyProposalKind
  readonly scope: MemoryScope
  readonly sourceIds: readonly MemoryId[]
  readonly sourceItems: readonly MemoryRecord[]
  /** Proposed consolidated text for `'merge'` proposals. */
  readonly mergedContent?: string
  /** Concise human-readable reason for flagging this group. */
  readonly reason: string
}

/** Result returned by {@link analyzeMemoryTidy}. */
export interface MemoryTidyAnalysis {
  readonly analyzedCount: number
  readonly usedAuxiliaryModel: boolean
  readonly proposals: readonly MemoryTidyProposal[]
}

/** One user-confirmed decision submitted to {@link applyMemoryTidyDecisions}. */
export type MemoryTidyDecision =
  | {
    readonly kind: 'merge'
    readonly keepId: MemoryId
    readonly dropIds: readonly MemoryId[]
    readonly mergedContent: string
  }
  | {
    readonly kind: 'conflict'
    readonly keepId: MemoryId
    readonly dropId: MemoryId
    readonly updatedContent?: string
  }
  | {
    readonly kind: 'archive'
    readonly id: MemoryId
    readonly mode: 'pause' | 'delete'
  }

/** Summary counts returned after applying confirmed Tidy decisions. */
export interface MemoryTidyApplyResult {
  readonly merged: number
  readonly resolvedConflicts: number
  readonly archived: number
  readonly skipped: number
}

/** Options controlling deterministic thresholds for {@link analyzeMemoryTidyDeterministic}. */
export interface MemoryTidyAnalyzeOptions {
  /** Minimum lexical Jaccard overlap (`0..1`) within one scope to group duplicates; defaults to `0.55`. */
  readonly mergeThreshold?: number
  /** Minimum lexical Jaccard overlap (`0..1`) within one scope+category to test opposing cues; defaults to `0.32`. */
  readonly conflictThreshold?: number
  /** Age in days after which an unpinned active memory is suggested for review; defaults to `60`. */
  readonly staleDays?: number
  /** Override current timestamp (ms) for deterministic testing. */
  readonly nowMs?: number
}

const DEFAULT_MERGE_THRESHOLD = 0.55
const DEFAULT_CONFLICT_THRESHOLD = 0.32
const DEFAULT_STALE_DAYS = 60
const DAY_MS = 24 * 60 * 60 * 1_000
const AUX_TIMEOUT_MS = 18_000

const NEGATIVE_POLARITY_RE = /(?:不要|禁止|避免|切忌|不要用|别用|仅保留|精简|简短|never|avoid|do not|don't|concise|brief|short)/iu
const POSITIVE_POLARITY_RE = /(?:必须|总是|始终|务必|偏好|详细|完整|详尽|always|must|prefer|detailed|comprehensive|verbose)/iu

function jaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  for (const token of left) {
    if (right.has(token)) intersection += 1
  }
  if (intersection === 0) return 0
  return intersection / (left.size + right.size - intersection)
}

function hasOpposingPolarity(a: string, b: string): boolean {
  const aNeg = NEGATIVE_POLARITY_RE.test(a)
  const aPos = POSITIVE_POLARITY_RE.test(a)
  const bNeg = NEGATIVE_POLARITY_RE.test(b)
  const bPos = POSITIVE_POLARITY_RE.test(b)
  return (aNeg && !aPos && bPos && !bNeg) || (bNeg && !bPos && aPos && !aNeg)
}

function pickCanonicalMergeText(items: readonly MemoryRecord[]): string {
  const sorted = [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (b.content.length !== a.content.length) return b.content.length - a.content.length
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  return sorted[0]?.content ?? ''
}

/**
 * Deterministic Stage 1 Memory Tidy analyzer: finds same-scope near-duplicates,
 * opposing-polarity preference/constraint conflicts, and old unpinned stale entries.
 * @param records - memory records to inspect (only `'active'` entries participate).
 * @param options - similarity and staleness thresholds.
 * @returns deterministic list of proposals ready for optional auxiliary-model refinement or user review.
 */
export function analyzeMemoryTidyDeterministic(
  records: readonly MemoryRecord[],
  options: MemoryTidyAnalyzeOptions = {},
): readonly MemoryTidyProposal[] {
  const active = records.filter(record => record.status === 'active')
  const mergeThreshold = options.mergeThreshold ?? DEFAULT_MERGE_THRESHOLD
  const conflictThreshold = options.conflictThreshold ?? DEFAULT_CONFLICT_THRESHOLD
  const staleDays = options.staleDays ?? DEFAULT_STALE_DAYS
  const nowMs = options.nowMs ?? Date.now()

  const tokensById = new Map<MemoryId, ReadonlySet<string>>()
  const dedupById = new Map<MemoryId, string>()
  for (const item of active) {
    tokensById.set(item.id, tokenizeForRelevance(item.content))
    dedupById.set(item.id, deduplicationKey(item.content))
  }

  const proposals: MemoryTidyProposal[] = []
  const consumedForMerge = new Set<MemoryId>()

  // 1. Duplicate / near-duplicate clustering within the same scope.
  for (let i = 0; i < active.length; i += 1) {
    const seed = active[i]
    if (seed === undefined || consumedForMerge.has(seed.id)) continue
    const cluster: MemoryRecord[] = [seed]
    const seedTokens = tokensById.get(seed.id) ?? new Set<string>()
    const seedKey = dedupById.get(seed.id) ?? ''
    for (let j = i + 1; j < active.length; j += 1) {
      const candidate = active[j]
      if (candidate === undefined || consumedForMerge.has(candidate.id)) continue
      if (!sameMemoryScope(seed.scope, candidate.scope)) continue
      const candKey = dedupById.get(candidate.id) ?? ''
      const candTokens = tokensById.get(candidate.id) ?? new Set<string>()
      const overlap = jaccard(seedTokens, candTokens)
      if ((seedKey !== '' && seedKey === candKey) || overlap >= mergeThreshold) {
        if (!hasOpposingPolarity(seed.content, candidate.content)) {
          cluster.push(candidate)
        }
      }
    }
    if (cluster.length >= 2) {
      for (const member of cluster) consumedForMerge.add(member.id)
      proposals.push({
        id: `tidy-merge-${String(proposals.length + 1)}`,
        kind: 'merge',
        scope: seed.scope,
        sourceIds: cluster.map(item => item.id),
        sourceItems: cluster,
        mergedContent: pickCanonicalMergeText(cluster),
        reason: 'duplicate-overlap',
      })
    }
  }

  // 2. Potential conflicting preferences/constraints within same scope & category.
  const conflictClaimed = new Set<MemoryId>()
  for (let i = 0; i < active.length; i += 1) {
    const left = active[i]
    if (left === undefined || consumedForMerge.has(left.id) || conflictClaimed.has(left.id)) continue
    if (left.category !== 'preference' && left.category !== 'constraint' && left.category !== 'workflow') continue
    const leftTokens = tokensById.get(left.id) ?? new Set<string>()
    for (let j = i + 1; j < active.length; j += 1) {
      const right = active[j]
      if (right === undefined || consumedForMerge.has(right.id) || conflictClaimed.has(right.id)) continue
      if (left.category !== right.category || !sameMemoryScope(left.scope, right.scope)) continue
      const rightTokens = tokensById.get(right.id) ?? new Set<string>()
      if (jaccard(leftTokens, rightTokens) >= conflictThreshold && hasOpposingPolarity(left.content, right.content)) {
        conflictClaimed.add(left.id)
        conflictClaimed.add(right.id)
        proposals.push({
          id: `tidy-conflict-${String(proposals.length + 1)}`,
          kind: 'conflict',
          scope: left.scope,
          sourceIds: [left.id, right.id],
          sourceItems: [left, right],
          reason: 'opposing-polarity',
        })
        break
      }
    }
  }

  // 3. Stale unpinned entries older than staleDays.
  const staleCutoffMs = nowMs - staleDays * DAY_MS
  for (const item of active) {
    if (item.pinned || consumedForMerge.has(item.id) || conflictClaimed.has(item.id)) continue
    const updatedMs = Date.parse(item.updatedAt)
    if (Number.isFinite(updatedMs) && updatedMs < staleCutoffMs) {
      proposals.push({
        id: `tidy-archive-${String(proposals.length + 1)}`,
        kind: 'archive',
        scope: item.scope,
        sourceIds: [item.id],
        sourceItems: [item],
        reason: 'stale-entry',
      })
    }
  }

  return proposals
}

async function refineMergeProposalWithAuxiliary(
  ctx: Context,
  proposal: MemoryTidyProposal,
): Promise<{ readonly mergedContent: string; readonly usedModel: boolean }> {
  const fallback = proposal.mergedContent ?? pickCanonicalMergeText(proposal.sourceItems)
  const llm = ctx.get('llm')
  const aux = ctx.get('auxiliaryModel')
  const route = aux?.resolveRoute('memoryExtraction')
  if (llm === undefined || route === undefined) return { mergedContent: fallback, usedModel: false }

  const bullets = proposal.sourceItems.map((item, idx) => `${String(idx + 1)}. ${item.content}`).join('\n')
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, AUX_TIMEOUT_MS)
  try {
    const request: GenerateOptions = {
      provider: route.provider,
      model: route.model,
      maxTokens: 256,
      system: 'Merge redundant user memory statements into ONE concise, faithful sentence in the same language. Preserve all concrete constraints and numbers. Output ONLY the single merged sentence without quotes or markdown.',
      messages: [createUserMessage({ content: [{ type: 'text', text: bullets }], source: { kind: 'user' } })],
      signal: controller.signal,
    }
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(request)) {
      assembler.push(chunk)
    }
    const text = assembler.blocks()
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map(block => block.text)
      .join('')
      .trim()
    if (text.length >= 4 && text.length <= 512 && !containsSensitiveSecret(text)) {
      return { mergedContent: text, usedModel: true }
    }
    return { mergedContent: fallback, usedModel: false }
  } catch (error: unknown) {
    // Auxiliary model errors degrade cleanly to deterministic canonical merge text.
    void error
    return { mergedContent: fallback, usedModel: false }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Run full two-stage Memory Tidy analysis (deterministic pre-clustering + optional auxiliary model refinement).
 * @param ctx - Host context carrying optional `llm` and `auxiliaryModel`.
 * @param records - memory records to inspect.
 * @param options - clustering and staleness thresholds.
 * @returns structured proposals for user review.
 */
export async function analyzeMemoryTidy(
  ctx: Context,
  records: readonly MemoryRecord[],
  options: MemoryTidyAnalyzeOptions = {},
): Promise<MemoryTidyAnalysis> {
  const base = analyzeMemoryTidyDeterministic(records, options)
  let usedAuxiliaryModel = false
  const refined: MemoryTidyProposal[] = []
  let auxCalls = 0
  for (const proposal of base) {
    if (proposal.kind === 'merge' && auxCalls < 5) {
      auxCalls += 1
      const result = await refineMergeProposalWithAuxiliary(ctx, proposal)
      if (result.usedModel) usedAuxiliaryModel = true
      refined.push({ ...proposal, mergedContent: result.mergedContent })
    } else {
      refined.push(proposal)
    }
  }
  return {
    analyzedCount: records.filter(item => item.status === 'active').length,
    usedAuxiliaryModel,
    proposals: refined,
  }
}

/** Minimal mutator face consumed by {@link applyMemoryTidyDecisions}. */
export interface MemoryTidyMutator {
  update(request: { readonly id: MemoryId; readonly patch: MemoryUpdatePatch }): Promise<unknown>
  delete(request: { readonly id: MemoryId }): Promise<{ readonly deleted: boolean }>
}

/**
 * Apply only user-confirmed Tidy decisions using existing atomic memory update/delete primitives.
 * @param mutator - owning {@link MemoryService} instance.
 * @param decisions - confirmed decisions from the Memory Tidy modal.
 * @returns counts of applied and skipped operations.
 */
export async function applyMemoryTidyDecisions(
  mutator: MemoryTidyMutator,
  decisions: readonly MemoryTidyDecision[],
): Promise<MemoryTidyApplyResult> {
  let merged = 0
  let resolvedConflicts = 0
  let archived = 0
  let skipped = 0

  for (const decision of decisions) {
    try {
      switch (decision.kind) {
        case 'merge': {
          const content = decision.mergedContent.trim()
          if (content === '' || containsSensitiveSecret(content)) {
            skipped += 1
            continue
          }
          await mutator.update({ id: decision.keepId, patch: { content } })
          for (const dropId of decision.dropIds) {
            if (dropId !== decision.keepId) {
              await mutator.delete({ id: dropId })
            }
          }
          merged += 1
          break
        }
        case 'conflict': {
          if (decision.updatedContent !== undefined && decision.updatedContent.trim() !== '') {
            const content = decision.updatedContent.trim()
            if (containsSensitiveSecret(content)) {
              skipped += 1
              continue
            }
            await mutator.update({ id: decision.keepId, patch: { content } })
          }
          if (decision.dropId !== decision.keepId) {
            await mutator.delete({ id: decision.dropId })
          }
          resolvedConflicts += 1
          break
        }
        case 'archive': {
          if (decision.mode === 'delete') {
            await mutator.delete({ id: decision.id })
          } else {
            await mutator.update({ id: decision.id, patch: { status: 'paused' } })
          }
          archived += 1
          break
        }
      }
    } catch (error: unknown) {
      // Individual item conflicts or missing ids are counted as skipped rather than aborting the batch.
      void error
      skipped += 1
    }
  }

  return { merged, resolvedConflicts, archived, skipped }
}

interface ConnectionFetchLike {
  readonly fetch: {
    register(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response>
    }): () => void
  }
}

function jsonNoStore(payload: unknown, status = 200): Response {
  return Response.json(payload, { status, headers: { 'cache-control': 'no-store' } })
}

/**
 * Mount authenticated Memory Tidy routes when `ctx.connection` is composed.
 * @param ctx - Host context owning `memory` and optional `connection`.
 * @param memory - authoritative memory service providing catalog, update, and delete.
 */
export function registerMemoryTidyRoutes(
  ctx: Context,
  memory: MemoryTidyMutator & { catalog(request: Record<string, never>): Promise<{ readonly items: readonly MemoryRecord[] }> },
): void {
  ctx.inject(['connection'], (scope: Context) => {
    const connection = scope.get('connection') as ConnectionFetchLike | undefined
    if (connection === undefined) return
    scope.effect(() => connection.fetch.register({
      path: MEMORY_TIDY_ANALYZE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let staleDays: number | undefined
        try {
          const body = (await request.json()) as { readonly staleDays?: unknown }
          if (typeof body.staleDays === 'number' && Number.isFinite(body.staleDays) && body.staleDays >= 1) {
            staleDays = Math.floor(body.staleDays)
          }
        } catch (error: unknown) {
          // Empty POST body uses default Tidy thresholds.
          void error
        }
        const catalog = await memory.catalog({})
        const analysis = await analyzeMemoryTidy(ctx, catalog.items, {
          ...(staleDays === undefined ? {} : { staleDays }),
        })
        return jsonNoStore(analysis)
      },
    }), 'memory: tidy analyze route')

    scope.effect(() => connection.fetch.register({
      path: MEMORY_TIDY_APPLY_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body: unknown
        try {
          body = await request.json()
        } catch (error: unknown) {
          void error
          return jsonNoStore({ error: 'Invalid JSON request body.' }, 400)
        }
        const raw = typeof body === 'object' && body !== null
          ? (body as { readonly decisions?: unknown }).decisions
          : undefined
        if (!Array.isArray(raw)) {
          return jsonNoStore({ error: 'Expected decisions array.' }, 400)
        }
        const result = await applyMemoryTidyDecisions(memory, raw as readonly MemoryTidyDecision[])
        return jsonNoStore(result)
      },
    }), 'memory: tidy apply route')
  })
}
