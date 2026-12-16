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
    const failoverRecord = observed.find(event => String(event.type) === 'plugin:model-routing/failover')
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
})
