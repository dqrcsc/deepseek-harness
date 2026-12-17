import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type ImageBlock,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as retry from '../src/index.ts'
import ModelRoutingService from '../src/failover.ts'

type RouteHandler = (options: GenerateOptions) => StreamChunk[]

class MultiRouteAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private readonly handlers = new Map<string, RouteHandler>()
  private readonly modalities = new Map<string, readonly ('text' | 'image')[]>()

  setRoute(
    provider: string,
    model: string,
    handler: RouteHandler,
    inputModalities: readonly ('text' | 'image')[] = ['text'],
  ): void {
    const key = `${provider}/${model}`
    this.handlers.set(key, handler)
    this.modalities.set(key, inputModalities)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const key = `${provider}/${model}`
    return {
      provider,
      id: model,
      name: model,
      inputModalities: [...(this.modalities.get(key) ?? ['text'])],
    }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const handler = this.handlers.get(`${options.provider}/${options.model}`)
    if (handler === undefined) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'unconfigured mock route', code: 'SERVER_ERROR' } },
      }
      return
    }
    yield* handler(options)
  }
}

function okChunks(text: string, inputTokens = 120, outputTokens = 45, cacheReadTokens = 30): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function errorChunks(code: string, message = 'provider error'): StreamChunk[] {
  return [
    { type: 'finish', reason: { kind: 'error', failure: { message, code } } },
  ]
}

async function mountFailoverHarness(adapter: MultiRouteAdapter, storageDir?: string): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(retry)
  await ctx.plugin(ModelRoutingService, storageDir === undefined ? {} : { storageDir })
  await ctx.plugin(AgentLoop)
  ctx.llm.registerAdapter(['primary', 'backup-text', 'backup-vision', 'planner'], adapter)
  return ctx
}

describe('ModelRoutingService failover, Plan Mode routing, and usage rollup (WP1)', () => {
  it('switches to fallback route on QUOTA failure, logs request/header change and ignorable failover record, and aggregates usage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-model-routing-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => errorChunks('QUOTA', 'quota exceeded'))
    adapter.setRoute('backup-text', 'm-backup', () => okChunks('recovered from backup', 200, 60, 40))

    const ctx = await mountFailoverHarness(adapter, dir)
    await ctx.modelRouting.updateSettings({
      failoverEnabled: true,
      failoverChain: [{ provider: 'backup-text', model: 'm-backup' }],
      triggerCodes: ['QUOTA', 'RATE_LIMIT', 'SERVER_ERROR'],
      cooldownMs: 60_000,
      autoRestoreAfterPlan: true,
    })

    const observed: SessionEvent[] = []
    ctx.on('session/event', (_session, event) => { observed.push(event) })

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-quota'), { provider: 'primary', model: 'm-primary' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summarize Q1' }] }))
    await agent.whenIdle()

    // Two LLM calls: failed primary, then succeeded backup.
    expect(adapter.requests.map(r => `${r.provider}/${r.model}`)).toEqual([
      'primary/m-primary',
      'backup-text/m-backup',
    ])

    // agent-loop logged a request/header change with startsSeries: true for the fallback attempt.
    const headers = observed.filter((event): event is SessionEvent<'request/header'> => event.type === 'request/header')
    expect(headers).toHaveLength(2)
    expect(headers[1]?.data.reason).toBe('change')
    expect(headers[1]?.data.startsSeries).toBe(true)
    expect(headers[1]?.data.header.config.provider).toBe('backup-text')
    expect(headers[1]?.data.header.config.model).toBe('m-backup')

    // Ignorable plugin failover audit event recorded.
    const failoverRecord = observed.find(event => (event.type as string) === 'plugin:model-routing/failover')
    expect(failoverRecord).toMatchObject({
      type: 'plugin:model-routing/failover',
      ignorable: true,
      data: {
        fromProvider: 'primary',
        fromModel: 'm-primary',
        toProvider: 'backup-text',
        toModel: 'm-backup',
        failureCode: 'QUOTA',
      },
    })

    // Final assistant/message attributes actual fallback provider/model.
    const assistantEvent = observed.find((event): event is SessionEvent<'assistant/message'> => event.type === 'assistant/message')
    expect(assistantEvent?.data.message.source).toMatchObject({ provider: 'backup-text', model: 'm-backup' })

    // Primary is now in cooldown and reset clears it.
    expect(ctx.modelRouting.getActiveCooldowns()).toHaveLength(1)
    expect(ctx.modelRouting.resetCooldowns()).toBe(1)
    expect(ctx.modelRouting.getActiveCooldowns()).toHaveLength(0)

    // Usage summary counts both primary failover and backup token consumption.
    const summary = await ctx.modelRouting.getUsageSummary(7)
    expect(summary.totals.requests).toBe(1)
    expect(summary.totals.inputTokens).toBe(200)
    expect(summary.totals.outputTokens).toBe(60)
    expect(summary.totals.cacheReadTokens).toBe(40)
    expect(summary.totals.failovers).toBe(1)
  })

  it('skips text-only fallback routes when the session contains images', async () => {
    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => errorChunks('SERVER_ERROR'), ['text', 'image'])
    adapter.setRoute('backup-text', 'm-text-only', () => okChunks('wrong text-only route'), ['text'])
    adapter.setRoute('backup-vision', 'm-vision', () => okChunks('vision route ok'), ['text', 'image'])

    const ctx = await mountFailoverHarness(adapter)
    await ctx.modelRouting.updateSettings({
      failoverEnabled: true,
      failoverChain: [
        { provider: 'backup-text', model: 'm-text-only' },
        { provider: 'backup-vision', model: 'm-vision' },
      ],
      triggerCodes: ['SERVER_ERROR'],
      cooldownMs: 60_000,
      autoRestoreAfterPlan: true,
    })

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-vision'), { provider: 'primary', model: 'm-primary' })
    const imageBlock: ImageBlock = {
      type: 'image',
      attachment: {
        attachmentId: brandString<ImageBlock['attachment']['attachmentId']>('att-chart'),
        mediaType: 'image/png',
        bytes: 1024,
        width: 800,
        height: 600,
      },
    }
    agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'inspect chart' },
        imageBlock,
      ],
    }))
    await agent.whenIdle()

    expect(adapter.requests.map(r => `${r.provider}/${r.model}`)).toEqual([
      'primary/m-primary',
      'backup-vision/m-vision',
    ])
  })

  it('switches to planModeRoute on Plan Mode enter and restores on exit unless user manually overrode', async () => {
    const adapter = new MultiRouteAdapter()
    const ctx = await mountFailoverHarness(adapter)
    await ctx.modelRouting.updateSettings({
      failoverEnabled: false,
      failoverChain: [],
      triggerCodes: ['QUOTA'],
      cooldownMs: 60_000,
      planModeRoute: { provider: 'planner', model: 'm-reasoner' },
      autoRestoreAfterPlan: true,
    })

    // Case 1: Enter Plan Mode -> auto switch -> Exit Plan Mode -> auto restore.
    const agent1 = await ctx.agentLoop.create(brandString<SessionId>('plan-route-1'), { provider: 'primary', model: 'm-primary' })
    ctx.modelRouting.applyPlanModeTransition(agent1, true)
    expect(agent1.model.current()).toMatchObject({ provider: 'planner', model: 'm-reasoner' })
    ctx.modelRouting.applyPlanModeTransition(agent1, false)
    expect(agent1.model.current()).toMatchObject({ provider: 'primary', model: 'm-primary' })

    // Case 2: Manual user switch during Plan Mode prevents automatic overwrite on exit.
    const agent2 = await ctx.agentLoop.create(brandString<SessionId>('plan-route-2'), { provider: 'primary', model: 'm-primary' })
    ctx.modelRouting.applyPlanModeTransition(agent2, true)
    expect(agent2.model.current()).toMatchObject({ provider: 'planner', model: 'm-reasoner' })
    agent2.model.select({ provider: 'backup-text', model: 'm-manual' })
    ctx.modelRouting.applyPlanModeTransition(agent2, false)
    expect(agent2.model.current()).toMatchObject({ provider: 'backup-text', model: 'm-manual' })
  })

  it('preserves prior persisted usage across restart even when a model call runs before querying', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-merge-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const now = Date.now()
    const yesterdayHour = new Date(now - 24 * 60 * 60 * 1000).toISOString().slice(0, 13)
    await writeFile(join(dir, 'usage-rollup.json'), JSON.stringify({
      version: 2,
      ledgerStartedAt: now - 48 * 60 * 60 * 1000,
      backfillCompleted: true,
      backfilledSessionIds: [],
      hours: {
        [yesterdayHour]: {
          'primary\u0000m-primary\u0000conversation': {
            requests: 3,
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 4_000,
            cacheWriteTokens: 0,
            reasoningTokens: 200,
            failovers: 0,
          },
        },
      },
    }), 'utf8')

    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => okChunks('fresh turn', 150, 50, 300))

    const ctx = await mountFailoverHarness(adapter, dir)
    // Run an immediate live LLM call without calling getUsageSummary/getSettings first.
    for await (const chunk of ctx.llm.stream({
      provider: 'primary',
      model: 'm-primary',
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
    })) {
      void chunk
    }

    const report = await ctx.modelRouting.getDailyUsageReport({ days: 7, tzOffset: 0 })
    expect(report.totals.requests).toBe(4)
    expect(report.totals.inputTokens).toBe(1_150)
    expect(report.totals.cacheReadTokens).toBe(4_300)
    expect(report.totals.outputTokens).toBe(550)
    expect(report.totals.totalInputTokens).toBe(5_450)
    expect(report.totals.totalTokens).toBe(6_000)

    await ctx.fiber.dispose()
    const persisted = JSON.parse(await readFile(join(dir, 'usage-rollup.json'), 'utf8')) as {
      readonly version: number
      readonly hours: Record<string, Record<string, { readonly requests: number }>>
    }
    expect(persisted.version).toBe(2)
    expect(persisted.hours[yesterdayHour]?.['primary\u0000m-primary\u0000conversation']?.requests).toBe(3)
  })

  it('deduplicates multi-chunk stream usage, skips zero-token error placeholders, and splits auxiliary purposes', async () => {
    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => [
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 400 } },
      { type: 'text-delta', index: 0, text: 'hello' },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 80, cacheReadTokens: 400, reasoningTokens: 30 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    adapter.setRoute('backup-text', 'm-aux', () => [
      { type: 'usage', usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    adapter.setRoute('planner', 'm-broken', () => [
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER_ERROR' } } },
    ])

    const ctx = await mountFailoverHarness(adapter)
    const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] })

    for await (const chunk of ctx.llm.stream({ provider: 'primary', model: 'm-primary', messages: [msg] })) {
      void chunk
    }
    for await (const chunk of ctx.llm.stream({ provider: 'backup-text', model: 'm-aux', purpose: 'memory-extract', messages: [msg] })) {
      void chunk
    }
    for await (const chunk of ctx.llm.stream({ provider: 'planner', model: 'm-broken', messages: [msg] })) {
      void chunk
    }

    const all = await ctx.modelRouting.getDailyUsageReport({ days: 7, scope: 'all' })
    expect(all.totals.requests).toBe(2)
    expect(all.totals.inputTokens).toBe(140)
    expect(all.totals.cacheReadTokens).toBe(400)
    expect(all.totals.outputTokens).toBe(100)
    expect(all.totals.reasoningTokens).toBe(30)
    expect(all.totals.totalTokens).toBe(640)
    expect(all.byPurpose.map(row => `${row.purpose}:${row.group}:${String(row.totalTokens)}`)).toEqual([
      'conversation:conversation:580',
      'memory-extract:auxiliary:60',
    ])

    const auxOnly = await ctx.modelRouting.getDailyUsageReport({ days: 7, scope: 'auxiliary' })
    expect(auxOnly.totals.requests).toBe(1)
    expect(auxOnly.totals.totalTokens).toBe(60)
    expect(auxOnly.byModel).toHaveLength(1)
    expect(auxOnly.byModel[0]?.model).toBe('m-aux')
  })

  it('buckets UTC hours into local calendar days by tzOffset and calculates streak and 7d comparison accurately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-tz-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    // 2026-12-11T17:00Z is 2026-12-12 01:00 in Beijing (tzOffset = -480) and 2026-12-11 12:00 in New York (tzOffset = 300).
    await writeFile(join(dir, 'usage-rollup.json'), JSON.stringify({
      version: 2,
      ledgerStartedAt: Date.parse('2026-12-01T00:00:00Z'),
      backfillCompleted: true,
      backfilledSessionIds: [],
      hours: {
        '2026-12-10T08': {
          'primary\u0000m-primary\u0000conversation': {
            requests: 1, inputTokens: 700, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        '2026-12-11T08': {
          'primary\u0000m-primary\u0000conversation': {
            requests: 1, inputTokens: 700, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        '2026-12-11T17': {
          'primary\u0000m-primary\u0000conversation': {
            requests: 2, inputTokens: 200, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
      },
    }), 'utf8')

    const ctx = await mountFailoverHarness(new MultiRouteAdapter(), dir)
    const now = Date.parse('2026-12-12T02:00:00Z')

    const beijing = await ctx.modelRouting.getDailyUsageReport({ days: 7, tzOffset: -480, now })
    expect(beijing.todayKey).toBe('2026-12-12')
    expect(beijing.today.totalTokens).toBe(400)
    // Prior 7 days total = 1400 -> avg = 200 -> (400 - 200) / 200 = +1.0 (+100%)
    expect(beijing.today.trailing7dAvgTokens).toBe(200)
    expect(beijing.today.vs7dAvgRatio).toBeCloseTo(1, 5)
    expect(beijing.activity.currentStreakDays).toBe(3)

    const newYork = await ctx.modelRouting.getDailyUsageReport({ days: 7, tzOffset: 300, now })
    expect(newYork.todayKey).toBe('2026-12-11')
    expect(newYork.today.totalTokens).toBe(1_100)
    expect(newYork.activity.currentStreakDays).toBe(2)
  })

  it('migrates v1 rollup files and backfills pre-upgrade sessions once while skipping fork-inherited prefixes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-backfill-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    // Legacy v1 file starting on 2026-12-11; backfill must only pick events strictly before 2026-12-11T00:00:00Z.
    await writeFile(join(dir, 'usage-rollup.json'), JSON.stringify({
      version: 1,
      days: {
        '2026-12-11': {
          'primary\u0000m-primary': {
            requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 250, cacheWriteTokens: 0, failovers: 0,
          },
        },
      },
    }), 'utf8')

    const ctx = await mountFailoverHarness(new MultiRouteAdapter(), dir)
    let openCalls = 0
    const rootEvents = [
      {
        type: 'assistant/message',
        seq: 0,
        time: Date.parse('2026-12-10T05:00:00Z'),
        data: {
          message: { source: { provider: 'primary', model: 'm-primary' } },
          usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 300 },
        },
      },
      // At/after v1 cutoff -> must not be double-counted on top of migrated v1 data.
      {
        type: 'assistant/message',
        seq: 1,
        time: Date.parse('2026-12-11T05:00:00Z'),
        data: {
          message: { source: { provider: 'primary', model: 'm-primary' } },
          usage: { inputTokens: 999, outputTokens: 999 },
        },
      },
    ]
    const forkedEvents = [
      // Inherited prefix (seq 0..1) duplicates rootEvents -> must be skipped via inheritedEventCount: 2.
      ...rootEvents,
      {
        type: 'assistant/message',
        seq: 2,
        time: Date.parse('2026-12-10T06:00:00Z'),
        data: {
          message: { source: { provider: 'backup-text', model: 'm-fork' } },
          usage: { inputTokens: 50, outputTokens: 25, cacheReadTokens: 25 },
        },
      },
    ]

    ;(ctx.reflect as { provide(name: string, value: unknown): () => void }).provide('sessionPersistence', {
      list: async () => [
        { header: { id: 'sess-root' } },
        { header: { id: 'sess-fork' } },
      ],
      open: async (id: string) => {
        openCalls += 1
        const inheritedEventCount = id === 'sess-fork' ? 2 : 0
        const source = id === 'sess-fork' ? forkedEvents : rootEvents
        return {
          inheritedEventCount,
          read: async (offset = 0) => ({ events: source.slice(offset) }),
          close: async () => {},
        }
      },
    })

    const now = Date.parse('2026-12-12T02:00:00Z')
    const first = await ctx.modelRouting.getDailyUsageReport({ days: 7, tzOffset: 0, now })
    expect(first.backfillStatus).toBe('completed')
    // v1 migrated (400) + root seq 0 (600) + fork seq 2 (100) = 1100 total tokens, 3 requests.
    expect(first.totals.requests).toBe(3)
    expect(first.totals.totalTokens).toBe(1_100)
    expect(first.byModel.map(row => `${row.model}:${String(row.totalTokens)}`)).toEqual([
      'm-primary:1000',
      'm-fork:100',
    ])

    // Second query must be idempotent and never re-open sessions.
    const second = await ctx.modelRouting.getDailyUsageReport({ days: 7, tzOffset: 0, now })
    expect(second.totals.totalTokens).toBe(1_100)
    expect(openCalls).toBe(2)
  })

  it('persists session-attributed usage in usage-sessions.json across restart without losing earlier hours', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-sessions-persist-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const now = Date.now()
    const yesterdayHour = new Date(now - 24 * 60 * 60 * 1000).toISOString().slice(0, 13)
    await writeFile(join(dir, 'usage-sessions.json'), JSON.stringify({
      version: 1,
      ledgerStartedAt: now - 48 * 60 * 60 * 1000,
      backfillCompleted: true,
      backfilledSessionIds: [],
      sessionLastActive: { 'sess-prev': now - 24 * 60 * 60 * 1000 },
      hours: {
        [yesterdayHour]: {
          'sess-prev\u0000primary\u0000m-primary\u0000conversation': {
            requests: 2,
            inputTokens: 600,
            outputTokens: 200,
            cacheReadTokens: 1_200,
            cacheWriteTokens: 0,
            reasoningTokens: 100,
            failovers: 0,
          },
        },
      },
    }), 'utf8')

    const adapter = new MultiRouteAdapter()
    adapter.setRoute('primary', 'm-primary', () => okChunks('fresh session turn', 300, 100, 100))

    const ctx = await mountFailoverHarness(adapter, dir)
    const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    for await (const chunk of ctx.llm.stream({
      provider: 'primary',
      model: 'm-primary',
      sessionId: brandString<SessionId>('sess-live'),
      messages: [msg],
    })) {
      void chunk
    }

    const breakdown = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, groupBy: 'session' })
    expect(breakdown.totalCount).toBe(2)
    expect(breakdown.filteredTotals.totalTokens).toBe(2_500)
    expect(breakdown.items.map(item => `${item.id}:${String(item.totalTokens)}`)).toEqual([
      'sess-prev:2000',
      'sess-live:500',
    ])

    await ctx.fiber.dispose()
    const persisted = JSON.parse(await readFile(join(dir, 'usage-sessions.json'), 'utf8')) as {
      readonly version: number
      readonly hours: Record<string, Record<string, { readonly requests: number }>>
    }
    expect(persisted.version).toBe(1)
    expect(persisted.hours[yesterdayHour]?.['sess-prev\u0000primary\u0000m-primary\u0000conversation']?.requests).toBe(2)
  })

  it('groups main sessions with subagents/sidechats and scheduled tasks, supports search/facets/pagination/date lock, and splits session view', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-breakdown-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const now = Date.parse('2026-12-12T10:00:00Z')
    await writeFile(join(dir, 'usage-sessions.json'), JSON.stringify({
      version: 1,
      ledgerStartedAt: Date.parse('2026-12-01T00:00:00Z'),
      backfillCompleted: true,
      backfilledSessionIds: [],
      sessionLastActive: {
        'sess-main': Date.parse('2026-12-12T08:30:00Z'),
        'sess-sub': Date.parse('2026-12-12T08:35:00Z'),
        'sess-side': Date.parse('2026-12-12T08:40:00Z'),
        'sess-sched-1': Date.parse('2026-12-11T09:00:00Z'),
        'sess-sched-2': Date.parse('2026-12-12T09:00:00Z'),
        'sess-sched-sub': Date.parse('2026-12-12T09:05:00Z'),
        'sess-creator': Date.parse('2026-12-11T07:00:00Z'),
        '__unattributed__': Date.parse('2026-12-12T06:00:00Z'),
      },
      hours: {
        '2026-12-12T08': {
          'sess-main\u0000primary\u0000m-main\u0000conversation': {
            requests: 4,
            inputTokens: 1_000,
            outputTokens: 500,
            cacheReadTokens: 2_500,
            cacheWriteTokens: 0,
            reasoningTokens: 200,
            failovers: 1,
          },
          'sess-main\u0000backup-text\u0000m-aux\u0000memory-extract': {
            requests: 1, inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
          'sess-sub\u0000primary\u0000m-main\u0000conversation': {
            requests: 3,
            inputTokens: 400,
            outputTokens: 300,
            cacheReadTokens: 1_000,
            cacheWriteTokens: 0,
            reasoningTokens: 50,
            failovers: 0,
          },
          'sess-side\u0000primary\u0000m-main\u0000conversation': {
            requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 150, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        '2026-12-11T09': {
          'sess-sched-1\u0000planner\u0000m-cron\u0000conversation': {
            requests: 2, inputTokens: 600, outputTokens: 200, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        '2026-12-12T09': {
          'sess-sched-2\u0000planner\u0000m-cron\u0000conversation': {
            requests: 2, inputTokens: 900, outputTokens: 300, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
          'sess-sched-sub\u0000planner\u0000m-cron\u0000conversation': {
            requests: 1, inputTokens: 300, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        '2026-12-11T07': {
          'sess-creator\u0000primary\u0000m-main\u0000conversation': {
            requests: 1, inputTokens: 250, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        '2026-12-12T06': {
          '__unattributed__\u0000backup-text\u0000m-aux\u0000session-title': {
            requests: 1, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
      },
    }), 'utf8')

    const ctx = await mountFailoverHarness(new MultiRouteAdapter(), dir)
    const provider = ctx.reflect as { provide(name: string, value: unknown): () => void }
    provider.provide('sessionPersistence', {
      list: async () => [
        { header: { id: 'sess-main', cwd: '/repo/alpha', createdAt: Date.parse('2026-12-12T08:00:00Z') } },
        { header: { id: 'sess-sub', origin: 'subagent', parentSession: 'sess-main', cwd: '/repo/alpha' } },
        { header: { id: 'sess-side', origin: 'side', parentSession: 'sess-main', cwd: '/repo/alpha' } },
        { header: { id: 'sess-sched-1', cwd: '/repo/beta' } },
        { header: { id: 'sess-sched-2', cwd: '/repo/beta' } },
        { header: { id: 'sess-sched-sub', origin: 'subagent', parentSession: 'sess-sched-2', cwd: '/repo/beta' } },
        { header: { id: 'sess-creator', cwd: '/repo/beta' } },
      ],
    })
    provider.provide('sessionProjectionCache', {
      checkpointRowsForHeader: (header: { readonly id: string }) => {
        const titles: Record<string, string> = {
          'sess-main': 'Refactor usage analytics',
          'sess-sub': 'Inspect API routes',
          'sess-side': 'Quick SQL check',
          'sess-sched-1': 'Morning digest run #1',
          'sess-sched-2': 'Morning digest run #2',
          'sess-sched-sub': 'Fetch feed helper',
          'sess-creator': 'Configure cron reminders',
        }
        return { title: { val: { title: titles[header.id] } } }
      },
    })
    provider.provide('workspaceRegistry', {
      list: () => [
        { id: 'ws-alpha', title: 'Alpha Core', path: '/repo/alpha', sessionIds: ['sess-main', 'sess-sub', 'sess-side'] },
        { id: 'ws-beta', title: 'Beta Ops', path: '/repo/beta', sessionIds: ['sess-sched-1', 'sess-sched-2', 'sess-sched-sub', 'sess-creator'] },
      ],
    })
    provider.provide('schedule', {
      list: async () => ({
        items: [
          {
            id: 'sched-digest',
            title: 'Daily Briefing Digest',
            status: 'active',
            target: { kind: 'new' },
            lastDelivery: { targetSessionId: 'sess-sched-2' },
            // involvedSessionIds includes sess-creator, which must NOT be misclassified under the schedule.
            involvedSessionIds: ['sess-creator', 'sess-sched-1', 'sess-sched-2'],
          },
        ],
      }),
      history: async () => ({
        records: [
          { targetSessionId: 'sess-sched-1' },
          { targetSessionId: 'sess-sched-2' },
        ],
      }),
    })

    // 1. Default task view rolls up main + subagent + sidechat (6300 tokens) and schedule + 2 runs + subagent (3500 tokens).
    const taskView = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now })
    expect(taskView.groupBy).toBe('task')
    expect(taskView.totalCount).toBe(4)
    expect(taskView.matchedCount).toBe(4)
    expect(taskView.items.map(item => `${item.id}:${item.groupKind}:${String(item.totalTokens)}`)).toEqual([
      'session:sess-main:session:6300',
      'schedule:sched-digest:schedule:3500',
      'session:sess-creator:session:300',
      '__unattributed__:unattributed:100',
    ])

    const mainTask = taskView.items[0]
    expect(mainTask?.title).toBe('Refactor usage analytics')
    expect(mainTask?.sessionCount).toBe(3)
    expect(mainTask?.subagentCount).toBe(1)
    expect(mainTask?.sidechatCount).toBe(1)
    expect(mainTask?.primarySessionId).toBe('sess-main')
    expect(mainTask?.primarySessionOpenable).toBe(true)
    expect(mainTask?.failovers).toBe(1)

    const schedTask = taskView.items[1]
    expect(schedTask?.title).toBe('Daily Briefing Digest')
    expect(schedTask?.scheduleStatus).toBe('active')
    expect(schedTask?.sessionCount).toBe(3)
    expect(schedTask?.subagentCount).toBe(1)
    expect(schedTask?.sessions.map(s => s.sessionId)).toEqual(['sess-sched-2', 'sess-sched-1', 'sess-sched-sub'])

    // 2. Search matches child session titles, schedule titles, workspaces, and models.
    const bySubagentQuery = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now, q: 'Inspect API' })
    expect(bySubagentQuery.matchedCount).toBe(1)
    expect(bySubagentQuery.items[0]?.id).toBe('session:sess-main')
    expect(bySubagentQuery.filteredTotals.totalTokens).toBe(6_300)

    const byWorkspaceAndModel = await ctx.modelRouting.getUsageBreakdown({
      days: 7,
      tzOffset: 0,
      now,
      workspaceId: 'ws-beta',
      model: 'planner/m-cron',
    })
    expect(byWorkspaceAndModel.matchedCount).toBe(1)
    expect(byWorkspaceAndModel.items[0]?.id).toBe('schedule:sched-digest')

    // 3. Kind='subagent' in task mode matches tasks containing subagents; single-day date lock narrows tokens to 2026-12-11.
    const withSubagents = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now, kind: 'subagent' })
    expect(withSubagents.items.map(item => item.id)).toEqual(['session:sess-main', 'schedule:sched-digest'])

    const day11 = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now, date: '2026-12-11' })
    expect(day11.date).toBe('2026-12-11')
    expect(day11.items.map(item => `${item.id}:${String(item.totalTokens)}`)).toEqual([
      'schedule:sched-digest:1000',
      'session:sess-creator:300',
    ])

    // 4. Pagination & sort by lastActiveAt.
    const page2 = await ctx.modelRouting.getUsageBreakdown({
      days: 7,
      tzOffset: 0,
      now,
      sort: 'lastActiveAt',
      limit: 2,
      offset: 2,
    })
    expect(page2.matchedCount).toBe(4)
    expect(page2.items.map(item => item.id)).toEqual(['__unattributed__', 'session:sess-creator'])

    // 5. Session view lists all 8 sessions individually.
    const sessionView = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now, groupBy: 'session' })
    expect(sessionView.totalCount).toBe(8)
    expect(sessionView.items.find(item => item.id === 'sess-sub')?.groupKind).toBe('subagent')
    expect(sessionView.items.find(item => item.id === 'sess-side')?.groupKind).toBe('side')
    expect(sessionView.items.find(item => item.id === 'sess-creator')?.groupKind).toBe('session')
  })

  it('backfills session ledger idempotently while skipping fork-inherited prefixes and cutoff overlap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-session-backfill-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const cutoff = Date.parse('2026-12-11T00:00:00Z')
    await writeFile(join(dir, 'usage-sessions.json'), JSON.stringify({
      version: 1,
      ledgerStartedAt: cutoff,
      backfillCompleted: false,
      backfilledSessionIds: [],
      sessionLastActive: {},
      hours: {
        '2026-12-11T05': {
          'sess-root\u0000primary\u0000m-primary\u0000conversation': {
            requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
      },
    }), 'utf8')

    const ctx = await mountFailoverHarness(new MultiRouteAdapter(), dir)
    let openCalls = 0
    const rootEvents = [
      {
        type: 'assistant/message',
        seq: 0,
        time: Date.parse('2026-12-10T04:00:00Z'),
        data: {
          message: { source: { provider: 'primary', model: 'm-primary' } },
          usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 300 },
        },
      },
      // At/after ledgerStartedAt -> must not duplicate live ledger entry.
      {
        type: 'assistant/message',
        seq: 1,
        time: Date.parse('2026-12-11T05:00:00Z'),
        data: {
          message: { source: { provider: 'primary', model: 'm-primary' } },
          usage: { inputTokens: 999, outputTokens: 999 },
        },
      },
    ]
    const forkEvents = [
      ...rootEvents,
      {
        type: 'assistant/message',
        seq: 2,
        time: Date.parse('2026-12-10T06:00:00Z'),
        data: {
          message: { source: { provider: 'backup-text', model: 'm-fork' } },
          usage: { inputTokens: 70, outputTokens: 30 },
        },
      },
    ]

    ;(ctx.reflect as { provide(name: string, value: unknown): () => void }).provide('sessionPersistence', {
      list: async () => [
        { header: { id: 'sess-root' } },
        { header: { id: 'sess-fork', origin: 'rewind', parentSession: 'sess-root' } },
      ],
      open: async (id: string) => {
        openCalls += 1
        const isFork = id === 'sess-fork'
        const events = isFork ? forkEvents : rootEvents
        return {
          inheritedEventCount: isFork ? 2 : 0,
          read: async (offset = 0) => ({ events: events.slice(offset) }),
          close: async () => {},
        }
      },
    })

    const now = Date.parse('2026-12-12T02:00:00Z')
    const first = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now, groupBy: 'session' })
    expect(first.backfillStatus).toBe('completed')
    // sess-root: 150 (live) + 600 (seq 0) = 750; sess-fork: 100 (seq 2 only).
    expect(first.items.map(item => `${item.id}:${String(item.totalTokens)}`)).toEqual([
      'sess-root:750',
      'sess-fork:100',
    ])

    const second = await ctx.modelRouting.getUsageBreakdown({ days: 7, tzOffset: 0, now, groupBy: 'session' })
    expect(second.filteredTotals.totalTokens).toBe(850)
    expect(openCalls).toBe(2)
  })

  it('extracts lazy per-turn session details, handles deleted sessions gracefully, and serves breakdown HTTP endpoints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-usage-detail-http-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })

    const now = Date.now()
    const recentTs = now - 60 * 60 * 1000
    const recentHour = new Date(recentTs).toISOString().slice(0, 13)
    const earlierTs = now - 2 * 60 * 60 * 1000
    const earlierHour = new Date(earlierTs).toISOString().slice(0, 13)
    await writeFile(join(dir, 'usage-sessions.json'), JSON.stringify({
      version: 1,
      ledgerStartedAt: now - 48 * 60 * 60 * 1000,
      backfillCompleted: true,
      backfilledSessionIds: [],
      sessionLastActive: {
        'sess-detail': recentTs,
        'sess-purged': earlierTs,
      },
      hours: {
        [recentHour]: {
          'sess-detail\u0000primary\u0000m-main\u0000conversation': {
            requests: 2, inputTokens: 300, outputTokens: 150, cacheReadTokens: 600, cacheWriteTokens: 0, reasoningTokens: 40, failovers: 0,
          },
          'sess-detail\u0000backup-text\u0000m-aux\u0000session-title': {
            requests: 1, inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
        [earlierHour]: {
          'sess-purged\u0000primary\u0000m-main\u0000conversation': {
            requests: 1, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, failovers: 0,
          },
        },
      },
    }), 'utf8')

    const routes = new Map<string, (request: Request) => Promise<Response> | Response>()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const provider = ctx.reflect as { provide(name: string, value: unknown): () => void }
    provider.provide('connection', {
      fetch: {
        register: (entry: { readonly path: string; readonly fetch: (req: Request) => Promise<Response> | Response }) => {
          routes.set(entry.path, entry.fetch)
          return () => { routes.delete(entry.path) }
        },
      },
    })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(retry)
    await ctx.plugin(ModelRoutingService, { storageDir: dir })

    provider.provide('sessionPersistence', {
      list: async () => [{ header: { id: 'sess-detail' } }],
      open: async (id: string) => {
        if (id === 'sess-purged') throw new Error('ENOENT')
        return {
          inheritedEventCount: 0,
          read: async () => ({
            events: [
              {
                type: 'turn/start',
                time: recentTs,
                data: { turn: 1 },
              },
              {
                type: 'user/message',
                time: recentTs + 1_000,
                data: createUserMessage({
                  source: { kind: 'user' },
                  content: [{ type: 'text', text: 'Summarize the Q4 release checklist' }],
                }),
              },
              {
                type: 'assistant/message',
                time: recentTs + 10_000,
                data: {
                  turn: 1,
                  message: {
                    source: { provider: 'primary', model: 'm-main' },
                    content: [
                      { type: 'tool-call', id: 'tc-1', name: 'read_file' },
                      { type: 'tool-call', id: 'tc-2', name: 'grep' },
                    ],
                  },
                  usage: { inputTokens: 120, outputTokens: 60, cacheReadTokens: 200, reasoningTokens: 20 },
                },
              },
              {
                type: 'assistant/message',
                time: recentTs + 25_000,
                data: {
                  turn: 1,
                  message: {
                    source: { provider: 'primary', model: 'm-main' },
                    content: [{ type: 'text', text: 'Here is the summary.' }],
                  },
                  usage: { inputTokens: 180, outputTokens: 90, cacheReadTokens: 400, reasoningTokens: 20 },
                },
              },
            ],
          }),
          close: async () => {},
        }
      },
    })

    const detail = await ctx.modelRouting.getSessionUsageDetail({ sessionId: 'sess-detail', days: 7, tzOffset: 0, now })
    expect(detail.available).toBe(true)
    expect(detail.openable).toBe(true)
    expect(detail.turns).toHaveLength(1)
    expect(detail.turns[0]).toMatchObject({
      turn: 1,
      promptPreview: 'Summarize the Q4 release checklist',
      steps: 2,
      toolCalls: 2,
      inputTokens: 300,
      outputTokens: 150,
      cacheReadTokens: 600,
      totalTokens: 1_050,
    })
    expect(detail.byPurpose.map(row => `${row.purpose}:${String(row.totalTokens)}`)).toEqual([
      'conversation:1050',
      'session-title:60',
    ])

    // Purged session degrades cleanly while preserving ledger totals.
    const purged = await ctx.modelRouting.getSessionUsageDetail({ sessionId: 'sess-purged', days: 7, tzOffset: 0, now })
    expect(purged.available).toBe(false)
    expect(purged.openable).toBe(false)
    expect(purged.turns).toEqual([])
    expect(purged.totals.totalTokens).toBe(150)

    // HTTP endpoints return breakdown JSON and reject missing sessionId with 400.
    const breakdownRoute = routes.get('/api/models.usageBreakdown')
    const detailRoute = routes.get('/api/models.usageSessionDetail')
    expect(breakdownRoute).toBeDefined()
    expect(detailRoute).toBeDefined()

    const badRes = await detailRoute!(new Request('http://127.0.0.1/api/models.usageSessionDetail'))
    expect(badRes.status).toBe(400)

    const okBreakdownRes = await breakdownRoute!(new Request('http://127.0.0.1/api/models.usageBreakdown?days=30&groupBy=session&tzOffset=0'))
    expect(okBreakdownRes.status).toBe(200)
    const okBreakdownBody = await okBreakdownRes.json() as { readonly groupBy: string; readonly totalCount: number }
    expect(okBreakdownBody.groupBy).toBe('session')
    expect(okBreakdownBody.totalCount).toBe(2)

    const okDetailRes = await detailRoute!(new Request('http://127.0.0.1/api/models.usageSessionDetail?sessionId=sess-detail&days=30&tzOffset=0'))
    expect(okDetailRes.status).toBe(200)
    const okDetailBody = await okDetailRes.json() as {
      readonly sessionId: string
      readonly available: boolean
      readonly turns: readonly unknown[]
    }
    expect(okDetailBody.sessionId).toBe('sess-detail')
    expect(okDetailBody.available).toBe(true)
    expect(okDetailBody.turns).toHaveLength(1)
  })
})
